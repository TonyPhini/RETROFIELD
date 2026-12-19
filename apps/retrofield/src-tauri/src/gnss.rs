//! Ricevitore GNSS esterno: NMEA in ingresso, correzioni RTCM in uscita, con due collegamenti.
//! - **BLE** (Nordic UART Service): il ponte ESP32 (hardware/esp32-bridge) o un ricevitore
//!   che espone lo stesso servizio;
//! - **TCP in rete** (Wi-Fi): un controller da campo (es. Raspberry Pi), un ricevitore con server TCP, un
//!   ser2net o `str2str` di RTKLIB; anche il ricevitore simulato `retrofield gnss-sim`.
//!
//! Le righe NMEA vanno a retrofield-gnss, le posizioni all'interfaccia come eventi:
//! - `gnss-fix`: una posizione completa (retrofield_gnss::Fix), una per epoca;
//! - `gnss-status`: righe di stato del ponte («#STATUS,…», «#DEVICE,…») e messaggi del
//!   collegamento («#DISCONNECTED»).
//!
//! Le correzioni (dal client NTRIP, `ntrip.rs`) passano da `send_corrections`.

use std::sync::Arc;
use std::time::Duration;

use btleplug::api::{Central, Manager as _, Peripheral as _, ScanFilter, WriteType};
use btleplug::platform::{Adapter, Manager, Peripheral};
use futures::StreamExt;
use retrofield_gnss::{Fix, Receiver};
use serde::Serialize;
use tauri::{AppHandle, Emitter, State};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::tcp::OwnedWriteHalf;
use tokio::net::TcpStream;
use tokio::sync::Mutex;
use uuid::Uuid;

/// Nordic UART Service, come nel programma del ponte.
const SERVICE: Uuid = Uuid::from_u128(0x6e400001_b5a3_f393_e0a9_e50e24dcca9e);
const RX: Uuid = Uuid::from_u128(0x6e400002_b5a3_f393_e0a9_e50e24dcca9e);
const TX: Uuid = Uuid::from_u128(0x6e400003_b5a3_f393_e0a9_e50e24dcca9e);
const CMD: Uuid = Uuid::from_u128(0x6e400004_b5a3_f393_e0a9_e50e24dcca9e);

#[derive(Default)]
pub struct Gnss {
    adapter: Mutex<Option<Adapter>>,
    found: Mutex<Vec<Peripheral>>,
    connected: Mutex<Option<Peripheral>>,
    /// Collegamento in rete: si scrive qui (correzioni), si legge in un compito a parte.
    tcp: Mutex<Option<OwnedWriteHalf>>,
    tcp_reader: Mutex<Option<tauri::async_runtime::JoinHandle<()>>>,
    /// Ultima posizione del ricevitore: serve al client NTRIP (GGA per le reti VRS).
    pub last_fix: std::sync::Mutex<Option<Fix>>,
    /// Decodificatore NMEA persistente per righe provenienti da Bluetooth classico SPP su Android.
    spp_receiver: std::sync::Mutex<Option<Receiver>>,
}

pub type GnssState = Arc<Gnss>;

#[derive(Serialize)]
pub struct Device {
    index: usize,
    name: String,
    rssi: Option<i16>,
}

fn text<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

/// Ricompone le righe da pezzi di byte qualsiasi e le smista: stato del ponte o NMEA.
struct Lines {
    receiver: Receiver,
    buffer: Vec<u8>,
}

impl Lines {
    fn new() -> Self {
        Self {
            receiver: Receiver::new(),
            buffer: Vec::new(),
        }
    }

    fn push(&mut self, data: &[u8], app: &AppHandle, state: &Gnss) {
        self.buffer.extend_from_slice(data);
        while let Some(pos) = self.buffer.iter().position(|&b| b == b'\n') {
            let raw: Vec<u8> = self.buffer.drain(..=pos).collect();
            let line = String::from_utf8_lossy(&raw);
            let line = line.trim();
            if line.starts_with('#') {
                app.emit("gnss-status", line.to_string()).ok();
                continue;
            }
            // Un ricevitore può mescolare NMEA e messaggi binari (UBX, RTCM): si tiene la parte
            // dall'ultimo «$».
            let Some(start) = line.rfind('$') else {
                continue;
            };
            let nmea_line = &line[start..];
            app.emit("gnss-nmea", nmea_line.to_string()).ok();
            if let Some(fix) = self.receiver.feed(nmea_line) {
                *state.last_fix.lock().unwrap() = Some(fix.clone());
                app.emit("gnss-fix", fix).ok();
                let sky = self.receiver.skyplot();
                if !sky.is_empty() {
                    app.emit("gnss-sky", sky).ok();
                }
            }
        }
        // Una riga senza fine oltre 4 kB è rumore (o binario): si butta.
        if self.buffer.len() > 4096 {
            self.buffer.clear();
        }
    }
}

async fn adapter(state: &Gnss) -> Result<Adapter, String> {
    // Android: btleplug vuole la JVM inizializzata (droidplug); finché non c'è, il ricevitore
    // si collega in rete (TCP). I ricevitori Bluetooth classici (SPP) arriveranno con un
    // modulo Kotlin: su Android si collegano senza il ponte ESP32.
    #[cfg(target_os = "android")]
    {
        let _ = state;
        return Err("Bluetooth receivers are not available on Android yet: connect the receiver over the network (TCP)".into());
    }
    #[allow(unreachable_code)]
    let mut slot = state.adapter.lock().await;
    if let Some(a) = slot.as_ref() {
        return Ok(a.clone());
    }
    let manager = Manager::new().await.map_err(text)?;
    let a = manager
        .adapters()
        .await
        .map_err(text)?
        .into_iter()
        .next()
        .ok_or("Bluetooth is not available on this device")?;
    *slot = Some(a.clone());
    Ok(a)
}

/// Chiude il collegamento in corso, BLE o TCP.
async fn close_links(state: &Gnss) {
    if let Some(p) = state.connected.lock().await.take() {
        p.disconnect().await.ok();
    }
    if let Some(mut w) = state.tcp.lock().await.take() {
        w.shutdown().await.ok();
    }
    if let Some(h) = state.tcp_reader.lock().await.take() {
        h.abort();
    }
}

/// Cerca i ponti GNSS vicini per qualche secondo.
#[tauri::command]
pub async fn gnss_scan(state: State<'_, GnssState>, seconds: u64) -> Result<Vec<Device>, String> {
    let adapter = adapter(&state).await?;
    adapter
        .start_scan(ScanFilter {
            services: vec![SERVICE],
        })
        .await
        .map_err(|e| {
            format!("Bluetooth scan failed: {e} (is Bluetooth on and allowed for RETROFIELD?)")
        })?;
    tokio::time::sleep(Duration::from_secs(seconds.clamp(1, 15))).await;
    adapter.stop_scan().await.ok();
    let mut found = Vec::new();
    let mut out = Vec::new();
    for p in adapter.peripherals().await.map_err(text)? {
        let props = p.properties().await.ok().flatten();
        let name = props
            .as_ref()
            .and_then(|p| p.local_name.clone())
            .unwrap_or_default();
        let advertises = props
            .as_ref()
            .is_some_and(|p| p.services.contains(&SERVICE));
        if advertises || name.contains("RETROFIELD") {
            out.push(Device {
                index: found.len(),
                name,
                rssi: props.and_then(|p| p.rssi),
            });
            found.push(p);
        }
    }
    *state.found.lock().await = found;
    Ok(out)
}

/// Si collega al ponte scelto dall'elenco di `gnss_scan` e comincia a mandare le posizioni.
#[tauri::command]
pub async fn gnss_connect(
    app: AppHandle,
    state: State<'_, GnssState>,
    index: usize,
) -> Result<(), String> {
    let peripheral = state
        .found
        .lock()
        .await
        .get(index)
        .cloned()
        .ok_or("bridge not found: search again")?;
    close_links(&state).await;
    peripheral
        .connect()
        .await
        .map_err(|e| format!("could not connect to the bridge: {e}"))?;
    peripheral.discover_services().await.map_err(text)?;
    let tx = peripheral
        .characteristics()
        .into_iter()
        .find(|c| c.uuid == TX)
        .ok_or("this device does not offer the Nordic UART service")?;
    peripheral.subscribe(&tx).await.map_err(text)?;
    let mut notifications = peripheral.notifications().await.map_err(text)?;
    *state.connected.lock().await = Some(peripheral.clone());

    let state = state.inner().clone();
    tauri::async_runtime::spawn(async move {
        let mut lines = Lines::new();
        while let Some(n) = notifications.next().await {
            if n.uuid == TX {
                lines.push(&n.value, &app, &state);
            }
        }
        app.emit("gnss-status", "#DISCONNECTED").ok();
    });
    Ok(())
}

/// Si collega a un ricevitore in rete (TCP): NMEA in arrivo, correzioni in partenza sullo
/// stesso collegamento.
#[tauri::command]
pub async fn gnss_connect_tcp(
    app: AppHandle,
    state: State<'_, GnssState>,
    host: String,
    port: u16,
) -> Result<(), String> {
    close_links(&state).await;
    let host = host.trim().to_string();
    let stream = tokio::time::timeout(
        Duration::from_secs(6),
        TcpStream::connect((host.as_str(), port)),
    )
    .await
    .map_err(|_| format!("{host}:{port} does not answer: same Wi-Fi network? receiver on?"))?
    .map_err(|e| format!("could not connect to {host}:{port}: {e}"))?;
    stream.set_nodelay(true).ok();
    let (mut reader, writer) = stream.into_split();
    *state.tcp.lock().await = Some(writer);

    let shared = state.inner().clone();
    let handle = tauri::async_runtime::spawn(async move {
        let mut lines = Lines::new();
        let mut buf = vec![0u8; 4096];
        loop {
            // Un ricevitore manda almeno una posizione al secondo: 15 s di silenzio vuol dire
            // collegamento perso (il Wi-Fi spesso non chiude la connessione).
            match tokio::time::timeout(Duration::from_secs(15), reader.read(&mut buf)).await {
                Ok(Ok(n)) if n > 0 => lines.push(&buf[..n], &app, &shared),
                _ => break,
            }
        }
        shared.tcp.lock().await.take();
        app.emit("gnss-status", "#DISCONNECTED").ok();
    });
    *state.tcp_reader.lock().await = Some(handle);
    Ok(())
}

async fn write(state: &Gnss, uuid: Uuid, data: &[u8], kind: WriteType) -> Result<(), String> {
    let guard = state.connected.lock().await;
    let p = guard.as_ref().ok_or("no GNSS bridge connected")?;
    let c = p
        .characteristics()
        .into_iter()
        .find(|c| c.uuid == uuid)
        .ok_or("bridge characteristic missing")?;
    p.write(&c, data, kind).await.map_err(text)
}

/// Un comando al ponte: «#SCAN», «#NAME …», «#PIN …», «#SOURCE bt|uart», «#STATUS».
#[tauri::command]
pub async fn gnss_command(state: State<'_, GnssState>, command: String) -> Result<(), String> {
    if let Some(w) = state.tcp.lock().await.as_mut() {
        return w
            .write_all(format!("{}\r\n", command.trim()).as_bytes())
            .await
            .map_err(text);
    }
    write(&state, CMD, command.as_bytes(), WriteType::WithResponse).await
}

/// Correzioni RTCM verso il ricevitore, dal collegamento attivo (TCP, BLE oppure Bluetooth SPP su Android).
pub async fn send_corrections(app: &AppHandle, state: &Gnss, data: &[u8]) -> Result<(), String> {
    if let Some(w) = state.tcp.lock().await.as_mut() {
        return w.write_all(data).await.map_err(text);
    }
    if state.connected.lock().await.is_some() {
        // BLE: pacchetti piccoli (l'MTU negoziato con iOS di solito supera i 180 byte).
        for chunk in data.chunks(180) {
            write(state, RX, chunk, WriteType::WithoutResponse).await?;
        }
        return Ok(());
    }
    #[cfg(target_os = "android")]
    {
        use tauri_plugin_device::{DeviceExt, SppWriteRequest};
        let data_b64 = retrofield_gnss::ntrip::base64(data);
        return app
            .device()
            .spp_write(SppWriteRequest { data_b64 })
            .map_err(text);
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        Err("no GNSS bridge connected".into())
    }
}

/// Alimenta il parser NMEA completo (GGA, GST, GSA, RMC) con righe ricevute da Bluetooth SPP Android.
#[tauri::command]
pub async fn gnss_feed_nmea(
    app: AppHandle,
    state: State<'_, GnssState>,
    line: String,
) -> Result<(), String> {
    let line = line.trim();
    let Some(start) = line.rfind('$') else {
        return Ok(());
    };
    let nmea_line = &line[start..];
    app.emit("gnss-nmea", nmea_line.to_string()).ok();
    let (fix, sky) = {
        let mut guard = state.spp_receiver.lock().unwrap();
        let rx = guard.get_or_insert_with(Receiver::new);
        let fix = rx.feed(nmea_line);
        let sky = if fix.is_some() { rx.skyplot() } else { Vec::new() };
        (fix, sky)
    };
    if let Some(fix) = fix {
        *state.last_fix.lock().unwrap() = Some(fix.clone());
        app.emit("gnss-fix", fix).ok();
        if !sky.is_empty() {
            app.emit("gnss-sky", sky).ok();
        }
    }
    Ok(())
}

/// Correzioni RTCM dall'interfaccia (per prove: di solito arrivano dal client NTRIP nativo).
#[tauri::command]
pub async fn gnss_send(
    app: AppHandle,
    state: State<'_, GnssState>,
    data: Vec<u8>,
) -> Result<(), String> {
    send_corrections(&app, &state, &data).await
}

#[tauri::command]
pub async fn gnss_disconnect(state: State<'_, GnssState>) -> Result<(), String> {
    close_links(&state).await;
    *state.last_fix.lock().unwrap() = None;
    *state.spp_receiver.lock().unwrap() = None;
    Ok(())
}
