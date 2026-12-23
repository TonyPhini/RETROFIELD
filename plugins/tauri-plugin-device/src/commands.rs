use tauri::{command, AppHandle, Runtime};

use crate::models::*;
use crate::DeviceExt;
use crate::Result;

/// Cartella dei file esportati: sull'iPhone «Exports» nei Documenti dell'app, visibile
/// nell'app File (Sul mio iPhone → RETROFIELD) anche se la condivisione non va a buon fine.
fn exports_dir() -> std::path::PathBuf {
    #[cfg(target_os = "ios")]
    let base =
        std::path::PathBuf::from(std::env::var("HOME").unwrap_or_default()).join("Documents");
    // Android: la cartella dei dati dell'app (la temporanea di sistema non è scrivibile).
    #[cfg(target_os = "android")]
    let base = crate::DATA_DIR
        .get()
        .cloned()
        .unwrap_or_else(|| std::env::temp_dir().join("retrofield"));
    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    let base = std::env::temp_dir().join("retrofield");
    base.join("Exports")
}

/// Cartella dei registri dell'app, non visibile all'utente (a differenza di Exports).
pub(crate) fn log_dir() -> std::path::PathBuf {
    #[cfg(target_os = "ios")]
    let dir = std::path::PathBuf::from(std::env::var("HOME").unwrap_or_default())
        .join("Library/Logs");
    #[cfg(target_os = "android")]
    let dir = crate::DATA_DIR
        .get()
        .cloned()
        .unwrap_or_else(|| std::env::temp_dir().join("retrofield"))
        .join("logs");
    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    let dir = std::env::temp_dir().join("retrofield").join("logs");
    dir
}

/// Il file in cui il codice Rust scrive i suoi panic (vedi `install_panic_log`).
pub(crate) fn panic_log_path() -> std::path::PathBuf {
    log_dir().join("rust-panic.log")
}

/// Panic del codice Rust (sincronizzazione, GNSS, export): oltre al comportamento normale,
/// il messaggio e il punto del codice vanno in un file, letto dall'app all'avvio successivo.
pub(crate) fn install_panic_log() {
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let at = info
            .location()
            .map(|l| format!(" at {}:{}", l.file(), l.line()))
            .unwrap_or_default();
        let msg = info
            .payload()
            .downcast_ref::<&str>()
            .map(|s| s.to_string())
            .or_else(|| info.payload().downcast_ref::<String>().cloned())
            .unwrap_or_else(|| "panic".into());
        let secs = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.as_secs());
        let path = panic_log_path();
        let _ = std::fs::create_dir_all(log_dir());
        if let Ok(mut f) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
        {
            use std::io::Write;
            let _ = writeln!(f, "[unix {secs}] Rust panic{at}: {msg}");
        }
        previous(info);
    }));
}

/// Gli errori gravi del codice nativo dall'ultima lettura (panic di Rust, eccezioni e segnali di
/// Swift, eccezioni non gestite di Kotlin). Il file si svuota dopo la lettura.
#[command]
pub(crate) async fn native_log<R: Runtime>(app: AppHandle<R>) -> Result<String> {
    let mut out = String::new();
    let path = panic_log_path();
    if let Ok(text) = std::fs::read_to_string(&path) {
        out.push_str(&text);
        let _ = std::fs::remove_file(&path);
    }
    if let Some(text) = app.device().native_log()?.text {
        out.push_str(&text);
    }
    let tail: Vec<&str> = out.lines().rev().take(200).collect();
    Ok(tail.into_iter().rev().collect::<Vec<_>>().join("\n"))
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Some(v) = std::str::from_utf8(&b[i + 1..i + 3])
                .ok()
                .and_then(|h| u8::from_str_radix(h, 16).ok())
            {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Nome di file sicuro: niente cartelle, niente caratteri strani, non vuoto.
fn safe_file_name(name: &str) -> String {
    let n: String = name
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || " ._-()".contains(c) {
                c
            } else {
                '_'
            }
        })
        .collect();
    let n = n.trim().trim_start_matches('.').to_string();
    if n.is_empty() {
        "export".into()
    } else {
        n
    }
}

/// Un pezzo di un file, su Android (vedi bytes.rs).
#[command]
pub(crate) async fn bytes_part(id: String, offset: usize, data_b64: String) -> Result<()> {
    crate::bytes::add(id, offset, &data_b64)
}

/// Salva un file esportato dall'app: byte nel corpo della richiesta, nome nell'intestazione
/// `x-name` (codificato come in un URL). Restituisce il percorso, da passare a `share`.
#[command]
pub(crate) async fn save_export(request: tauri::ipc::Request<'_>) -> Result<String> {
    let name = request
        .headers()
        .get("x-name")
        .and_then(|v| v.to_str().ok())
        .map(percent_decode)
        .ok_or_else(|| crate::Error::BadRequest("missing file name".into()))?;
    let bytes = crate::request_bytes(&request)?;
    let dir = exports_dir();
    std::fs::create_dir_all(&dir)?;
    let path = dir.join(safe_file_name(&name));
    let tmp = dir.join(format!(".{}.tmp", safe_file_name(&name)));
    std::fs::write(&tmp, bytes)?;
    std::fs::rename(&tmp, &path)?;
    Ok(path.to_string_lossy().into_owned())
}

/// Foglio di condivisione nativo (iOS / Android) per file salvati in Exports.
#[command]
pub(crate) async fn share<R: Runtime>(app: AppHandle<R>, paths: Vec<String>) -> Result<Shared> {
    let dir = exports_dir();
    for p in &paths {
        let path = std::path::Path::new(p);
        if path.parent() != Some(dir.as_path()) || !path.is_file() || p.contains("..") {
            return Err(crate::Error::BadPath(p.clone()));
        }
    }
    app.device().share(ShareRequest { paths })
}

/// Screenshot della schermata dell'app in `Exports/<nome>.png` (segnalazione dei problemi).
#[command]
pub(crate) async fn screenshot<R: Runtime>(app: AppHandle<R>, name: String) -> Result<String> {
    let dir = exports_dir();
    std::fs::create_dir_all(&dir)?;
    let path = dir.join(format!("{}.png", safe_file_name(&name)));
    app.device()
        .screenshot(ScreenshotRequest {
            path: path.to_string_lossy().into_owned(),
        })
        .map(|s| s.path)
}

/// Mail con la segnalazione già compilata e gli allegati (file in Exports); se Mail non è
/// configurata sul telefono risponde «unavailable» e l'app usa il foglio di condivisione.
#[command]
pub(crate) async fn mail<R: Runtime>(
    app: AppHandle<R>,
    to: Vec<String>,
    subject: String,
    body: String,
    paths: Vec<String>,
) -> Result<Mailed> {
    let dir = exports_dir();
    for p in &paths {
        let path = std::path::Path::new(p);
        if path.parent() != Some(dir.as_path()) || !path.is_file() || p.contains("..") {
            return Err(crate::Error::BadPath(p.clone()));
        }
    }
    app.device().mail(MailRequest {
        to,
        subject,
        body,
        paths,
    })
}

/// Vibrazione al tocco (nessun effetto dove il telefono non la ha).
#[command]
pub(crate) async fn haptic<R: Runtime>(app: AppHandle<R>, kind: String) -> Result<()> {
    app.device().haptic(HapticRequest { kind })
}

/// Tasti del volume: con `enabled` il telefono non cambia il volume e manda l'evento «volume».
#[command]
pub(crate) async fn volume_keys<R: Runtime>(app: AppHandle<R>, enabled: bool) -> Result<()> {
    app.device().volume_keys(VolumeKeysRequest { enabled })
}

/// Ricevitori GNSS certificati Apple: su iOS le loro posizioni arrivano con l'evento
/// «accessory-position». Altrove non fa niente.
#[command]
pub(crate) async fn accessory_watch<R: Runtime>(app: AppHandle<R>) -> Result<()> {
    app.device().accessory_watch()
}

fn check_key(key: &str) -> Result<()> {
    if key.is_empty() || key.len() > 200 {
        return Err(crate::Error::BadRequest("bad secret key".into()));
    }
    Ok(())
}

/// Legge una credenziale salvata in modo sicuro (null se non c'è).
#[command]
pub(crate) async fn secret_get<R: Runtime>(
    app: AppHandle<R>,
    key: String,
) -> Result<Option<String>> {
    check_key(&key)?;
    app.device()
        .secret_get(SecretRequest { key, value: None })
        .map(|s| s.value)
}

#[command]
pub(crate) async fn secret_set<R: Runtime>(
    app: AppHandle<R>,
    key: String,
    value: String,
) -> Result<()> {
    check_key(&key)?;
    app.device().secret_set(SecretRequest {
        key,
        value: Some(value),
    })
}

#[command]
pub(crate) async fn secret_delete<R: Runtime>(app: AppHandle<R>, key: String) -> Result<()> {
    check_key(&key)?;
    app.device()
        .secret_delete(SecretRequest { key, value: None })
}

/// Chiede, dove serve, il permesso di parlare con la rete locale: ricevitore Wi-Fi, server in
/// ufficio. Da Android 17 senza permesso i collegamenti cadono senza una spiegazione.
#[command]
pub(crate) async fn local_network<R: Runtime>(app: AppHandle<R>) -> Result<bool> {
    app.device().local_network().map(|a| a.allowed)
}

/// Elenca i dispositivi Bluetooth classici (SPP) già accoppiati su Android.
#[command]
pub(crate) async fn spp_list<R: Runtime>(app: AppHandle<R>) -> Result<Vec<SppDevice>> {
    app.device().spp_list().map(|l| l.devices)
}

/// Connette un ricevitore GNSS via Bluetooth classico SPP (RFCOMM) su Android; invia evento «spp-nmea».
#[command]
pub(crate) async fn spp_connect<R: Runtime>(app: AppHandle<R>, address: String) -> Result<()> {
    app.device().spp_connect(SppConnectRequest { address })
}

/// Invia dati (es. RTCM) in Base64 al socket Bluetooth SPP connesso.
#[command]
pub(crate) async fn spp_write<R: Runtime>(app: AppHandle<R>, data_b64: String) -> Result<()> {
    app.device().spp_write(SppWriteRequest { data_b64 })
}

/// Chiude la connessione Bluetooth SPP attiva.
#[command]
pub(crate) async fn spp_disconnect<R: Runtime>(app: AppHandle<R>) -> Result<()> {
    app.device().spp_disconnect()
}
