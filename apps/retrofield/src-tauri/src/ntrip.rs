//! Client NTRIP sul telefono: prende le correzioni RTCM da un caster (rete regionale, base
//! propria) e le passa al ricevitore collegato (`gnss.rs`, BLE o TCP). Il telefono ha la
//! connessione dati, il ricevitore no: è il caso del ponte BLE e dei controller in rete.
//!
//! Eventi verso l'interfaccia: `ntrip-status` (NtripStatus), circa una volta al secondo.
//! La parte senza rete (richieste, risposte, tabella, RTCM) è in retrofield_gnss::ntrip.

use std::time::{Duration, Instant};

use retrofield_gnss::ntrip::{self, Caster, Dechunker, Mount, Reply, Retry, RtcmCounter, Silence};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, State};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::Mutex;

use crate::gnss::{self, GnssState};

#[derive(Default)]
pub struct Ntrip {
    task: Mutex<Option<tauri::async_runtime::JoinHandle<()>>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CasterArgs {
    host: String,
    port: u16,
    #[serde(default)]
    mountpoint: String,
    #[serde(default)]
    user: String,
    #[serde(default)]
    password: String,
    #[serde(default)]
    v2: bool,
    /// Posizione approssimata (GPS del telefono) per la GGA finché il ricevitore non ne dà una.
    lat: Option<f64>,
    lon: Option<f64>,
}

impl CasterArgs {
    fn caster(&self) -> Caster {
        Caster {
            host: self.host.trim().to_string(),
            port: self.port,
            mountpoint: self.mountpoint.trim().to_string(),
            user: self.user.trim().to_string(),
            password: self.password.clone(),
            v2: self.v2,
        }
    }
}

#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct NtripStatus {
    /// connecting, streaming, retrying, error, stopped
    state: String,
    message: String,
    bytes: u64,
    frames: u64,
    bad_crc: u64,
    /// «1005×2, 1077×30…»
    types: String,
    station: Option<u16>,
    /// Distanza dalla stazione di riferimento (km), dal 1005/1006 e dalla posizione attuale.
    baseline_km: Option<f64>,
    /// Secondi dall'ultimo dato ricevuto.
    silent_s: f64,
    /// Correzioni che non è stato possibile passare al ricevitore (nessun collegamento).
    forward_errors: u64,
}

const TIMEOUT: Duration = Duration::from_secs(10);

async fn open(c: &Caster, gga: Option<&str>) -> Result<(TcpStream, Reply, Vec<u8>), String> {
    let mut s = tokio::time::timeout(TIMEOUT, TcpStream::connect((c.host.as_str(), c.port)))
        .await
        .map_err(|_| format!("{}:{} does not answer", c.host, c.port))?
        .map_err(|e| format!("could not reach {}:{}: {e}", c.host, c.port))?;
    s.set_nodelay(true).ok();
    s.write_all(&ntrip::request(c, gga))
        .await
        .map_err(|e| e.to_string())?;
    let mut buf = Vec::new();
    let mut chunk = [0u8; 2048];
    loop {
        if let Some((reply, head)) = ntrip::parse_reply(&buf) {
            return Ok((s, reply, buf.split_off(head)));
        }
        if buf.len() > 16 * 1024 {
            return Err("the caster sent an unreadable answer".into());
        }
        let n = tokio::time::timeout(TIMEOUT, s.read(&mut chunk))
            .await
            .map_err(|_| "the caster did not answer".to_string())?
            .map_err(|e| e.to_string())?;
        if n == 0 {
            return Err("the caster closed the connection".into());
        }
        buf.extend_from_slice(&chunk[..n]);
    }
}

/// La tabella delle sorgenti del caster: i mountpoint tra cui scegliere.
#[tauri::command]
pub async fn ntrip_sourcetable(args: CasterArgs) -> Result<Vec<Mount>, String> {
    let mut c = args.caster();
    c.mountpoint.clear();
    let (mut s, reply, mut body) = open(&c, None).await?;
    let chunked = match reply {
        Reply::Sourcetable { chunked } | Reply::Stream { chunked } => chunked,
        e @ Reply::Error { .. } => return Err(e.message()),
    };
    let mut chunk = [0u8; 8192];
    let started = Instant::now();
    while body.len() < 4 * 1024 * 1024 && started.elapsed() < Duration::from_secs(20) {
        if !chunked && body.windows(14).any(|w| w == b"ENDSOURCETABLE") {
            break;
        }
        match tokio::time::timeout(TIMEOUT, s.read(&mut chunk)).await {
            Ok(Ok(n)) if n > 0 => body.extend_from_slice(&chunk[..n]),
            _ => break,
        }
    }
    let body = if chunked {
        Dechunker::default().push(&body)
    } else {
        body
    };
    Ok(ntrip::parse_sourcetable(&String::from_utf8_lossy(&body)))
}

/// La GGA da mandare: dal ricevitore se c'è, altrimenti dalla posizione del telefono.
fn current_gga(gnss: &gnss::Gnss, fallback: Option<(f64, f64)>) -> Option<String> {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs_f64() % 86400.0)
        .unwrap_or(0.0);
    if let Some(f) = gnss
        .last_fix
        .lock()
        .unwrap()
        .as_ref()
        .filter(|f| f.lat.is_finite())
    {
        let h = f.h_msl.or(f.h_ell).unwrap_or(0.0);
        return Some(ntrip::gga(f.lat, f.lon, h, f.time, f.satellites.max(4)));
    }
    fallback.map(|(lat, lon)| ntrip::gga(lat, lon, 0.0, now, 8))
}

/// Distanza in km tra la posizione attuale e la stazione (ECEF).
fn baseline_km(gnss: &gnss::Gnss, station: [f64; 3]) -> Option<f64> {
    let f = gnss.last_fix.lock().unwrap().clone()?;
    let (a, e2) = (6_378_137.0_f64, 6.694_379_990_14e-3_f64);
    let (lat, lon) = (f.lat.to_radians(), f.lon.to_radians());
    let h = f.h_ell.unwrap_or(0.0);
    let n = a / (1.0 - e2 * lat.sin().powi(2)).sqrt();
    let p = [
        (n + h) * lat.cos() * lon.cos(),
        (n + h) * lat.cos() * lon.sin(),
        (n * (1.0 - e2) + h) * lat.sin(),
    ];
    let d =
        ((p[0] - station[0]).powi(2) + (p[1] - station[1]).powi(2) + (p[2] - station[2]).powi(2))
            .sqrt();
    Some(d / 1000.0)
}

/// Il flusso è fermo: si dice perché e fra quanto si riprova, e si aspetta.
async fn pause(st: &mut NtripStatus, why: &str, seconds: u64, emit: &impl Fn(&NtripStatus)) {
    st.state = "retrying".into();
    st.message = format!("{why} · next try in {seconds} s");
    emit(st);
    tokio::time::sleep(Duration::from_secs(seconds)).await;
}

/// Avvia il flusso delle correzioni (e lo riavvia da solo se cade).
#[tauri::command]
pub async fn ntrip_start(
    app: AppHandle,
    state: State<'_, Ntrip>,
    gnss: State<'_, GnssState>,
    args: CasterArgs,
) -> Result<(), String> {
    if let Some(old) = state.task.lock().await.take() {
        old.abort();
    }
    let caster = args.caster();
    if caster.mountpoint.is_empty() {
        return Err("choose a mountpoint".into());
    }
    let fallback = args.lat.zip(args.lon);
    let gnss = gnss.inner().clone();
    let task = tauri::async_runtime::spawn(async move {
        let mut st = NtripStatus::default();
        let mut counter = RtcmCounter::default();
        let mut retry = Retry::default();
        let emit = |st: &NtripStatus| {
            app.emit("ntrip-status", st.clone()).ok();
        };
        loop {
            st.state = "connecting".into();
            st.message = format!("{}:{}/{}", caster.host, caster.port, caster.mountpoint);
            emit(&st);
            let gga = current_gga(&gnss, fallback);
            let (mut s, reply, first) = match open(&caster, gga.as_deref()).await {
                Ok(x) => x,
                Err(e) => {
                    pause(&mut st, &e, retry.wait(false), &emit).await;
                    continue;
                }
            };
            let chunked = match reply {
                Reply::Stream { chunked } => chunked,
                e if e.refused() => {
                    st.state = "error".into();
                    st.message = e.message();
                    emit(&st);
                    return;
                }
                // Con la base spenta il caster risponde come a un nome sbagliato: si riprova.
                Reply::Sourcetable { .. } => {
                    let why = format!(
                        "mountpoint “{}” not offered now: base off, or wrong name",
                        caster.mountpoint
                    );
                    pause(&mut st, &why, retry.wait(true), &emit).await;
                    continue;
                }
                e => {
                    pause(&mut st, &e.message(), retry.wait(true), &emit).await;
                    continue;
                }
            };
            st.state = "streaming".into();
            st.message = format!("{}:{}/{}", caster.host, caster.port, caster.mountpoint);
            let mut dechunk = Dechunker::default();
            let started = Instant::now();
            let mut last_data = Instant::now();
            let mut silence = Silence::default();
            let mut last_gga = Instant::now();
            let mut last_emit = Instant::now() - Duration::from_secs(2);
            let mut pending = first;
            let mut buf = [0u8; 4096];
            loop {
                if !pending.is_empty() {
                    let data = if chunked {
                        dechunk.push(&pending)
                    } else {
                        std::mem::take(&mut pending)
                    };
                    pending.clear();
                    if !data.is_empty() {
                        silence.data(last_data.elapsed());
                        last_data = Instant::now();
                        // Un caster che accetta e chiude subito non conta come tornato.
                        if started.elapsed() > Duration::from_secs(10) {
                            retry.reset();
                        }
                        st.bytes += data.len() as u64;
                        counter.push(&data);
                        match gnss::send_corrections(&app, &gnss, &data).await {
                            Ok(()) => st.forward_errors = 0,
                            Err(_) => st.forward_errors += 1,
                        }
                    }
                }
                // Le reti VRS vogliono la posizione aggiornata ogni tanto.
                if last_gga.elapsed() > Duration::from_secs(10) {
                    last_gga = Instant::now();
                    if let Some(g) = current_gga(&gnss, fallback) {
                        if s.write_all(format!("{g}\r\n").as_bytes()).await.is_err() {
                            break;
                        }
                    }
                }
                if last_emit.elapsed() >= Duration::from_secs(1) {
                    last_emit = Instant::now();
                    st.frames = counter.frames;
                    st.bad_crc = counter.bad_crc;
                    st.types = counter.summary();
                    st.station = counter.station.map(|(id, _)| id);
                    st.baseline_km = counter.station.and_then(|(_, p)| baseline_km(&gnss, p));
                    st.silent_s = last_data.elapsed().as_secs_f64();
                    emit(&st);
                }
                if last_data.elapsed() > silence.patience() || dechunk.finished {
                    break;
                }
                match tokio::time::timeout(Duration::from_secs(1), s.read(&mut buf)).await {
                    Ok(Ok(0)) | Ok(Err(_)) => break,
                    Ok(Ok(n)) => pending.extend_from_slice(&buf[..n]),
                    Err(_) => {}
                }
            }
            let why = if last_data.elapsed() > silence.patience() {
                "the caster went silent"
            } else {
                "connection lost"
            };
            pause(&mut st, why, retry.wait(true), &emit).await;
        }
    });
    *state.task.lock().await = Some(task);
    Ok(())
}

#[tauri::command]
pub async fn ntrip_stop(app: AppHandle, state: State<'_, Ntrip>) -> Result<(), String> {
    if let Some(t) = state.task.lock().await.take() {
        t.abort();
    }
    app.emit(
        "ntrip-status",
        NtripStatus {
            state: "stopped".into(),
            ..Default::default()
        },
    )
    .ok();
    Ok(())
}
