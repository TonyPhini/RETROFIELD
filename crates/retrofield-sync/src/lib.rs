//! Sincronizzazione dei progetti RustGIS tramite una **cartella cloud**, senza server:
//! una cartella sul disco (anche tenuta in sync da Google Drive, iCloud, Nextcloud per
//! desktop), una cartella WebDAV (Nextcloud, ownCloud, …) oppure una cartella di Google Drive
//! raggiunta con le sue API.
//!
//! Non essendoci un server che fa da arbitro, il merge lo fa il dispositivo (con
//! `rgis-core`, lo stesso del server) e un biglietto per dispositivo evita che due
//! scrivano la stessa versione nello stesso momento. Il protocollo è descritto in [`remote`].

pub mod folder;
pub mod gdrive;
pub mod remote;
pub mod webdav;

pub use folder::{AnyFolder, Folder, LocalFolder, MemoryFolder, Seen};
pub use gdrive::GoogleDrive;
pub use remote::{Lock, Meta, Remote, SyncResult, Upload, VersionInfo};
pub use webdav::WebDav;

/// Client HTTP con limiti di tempo (WebDAV, Google Drive): con poca rete una connessione può
/// restare appesa e la sincronizzazione non finirebbe mai. Il limite totale è largo per le foto
/// grandi su rete lenta.
pub(crate) fn http_client() -> reqwest::Client {
    reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(15))
        .read_timeout(std::time::Duration::from_secs(60))
        .timeout(std::time::Duration::from_secs(600))
        .build()
        .unwrap_or_default()
}

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("connection failed: {0}")]
    Http(#[from] reqwest::Error),
    #[error("{method} {url}: response {status}")]
    Status {
        method: String,
        url: String,
        status: u16,
    },
    #[error("read/write error: {0}")]
    Io(#[from] std::io::Error),
    #[error("invalid JSON file: {0}")]
    Json(#[from] serde_json::Error),
    #[error(transparent)]
    Core(#[from] rgis_core::Error),
    #[error("invalid path: {0:?}")]
    InvalidPath(String),
    #[error("project {0:?} not found in the folder")]
    NotFound(String),
    #[error("project {0:?} already exists in the folder")]
    Exists(String),
    #[error("version {0} not found")]
    MissingVersion(u32),
    #[error("access denied by {0}: check user and password (use an app password) or sign in to Google again")]
    Unauthorized(String),
    #[error("{} is syncing ({}): try again shortly", who(owner), ago(*since))]
    Locked { owner: String, since: u64 },
}

impl Error {
    /// Errore per una risposta HTTP non riuscita; 401/403 diventano [`Error::Unauthorized`].
    pub(crate) fn from_status(method: &reqwest::Method, url: &url::Url, status: u16) -> Error {
        if status == 401 || status == 403 {
            Error::Unauthorized(url.host_str().unwrap_or("the server").to_string())
        } else {
            Error::Status {
                method: method.to_string(),
                url: url.to_string(),
                status,
            }
        }
    }
}

/// Il nome dell'utente nel lucchetto, senza il codice del dispositivo: `marco (1a2b)` → `marco`.
fn who(owner: &str) -> &str {
    owner.rsplit_once(" (").map_or(owner, |(name, _)| name)
}

fn ago(since: u64) -> String {
    match now().saturating_sub(since) {
        0..=59 => "just now".into(),
        s => format!("for {} min", s / 60),
    }
}

pub type Result<T> = std::result::Result<T, Error>;

/// Controlla un percorso relativo alla cartella: segmenti separati da `/`, niente `..`,
/// niente segmenti vuoti o che iniziano con un punto.
pub(crate) fn check_path(path: &str) -> Result<()> {
    let ok = !path.is_empty()
        && path
            .split('/')
            .all(|s| !s.is_empty() && !s.starts_with('.') && !s.contains('\\'));
    if ok {
        Ok(())
    } else {
        Err(Error::InvalidPath(path.to_string()))
    }
}

pub(crate) fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}
