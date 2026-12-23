//! L'app RETROFIELD: l'interfaccia web di `apps/retrofield` dentro Tauri, più i comandi
//! nativi che il browser non può offrire. Per ora: la sincronizzazione con una cartella
//! cloud (WebDAV/Nextcloud, Google Drive), che dal browser è bloccata dal CORS, e il
//! ricevitore GNSS esterno via Bluetooth (gnss.rs).

mod gnss;
mod mbtiles;
mod ntrip;

use retrofield_sync::{AnyFolder, GoogleDrive, LocalFolder, Remote, SyncResult, Upload, WebDav};
use rgis_core::{Applied, Project};
use serde::{Deserialize, Serialize};
use tauri::ipc::{InvokeBody, Request};

/// La cartella cloud come la descrivono le impostazioni dell'app.
#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum FolderConfig {
    Webdav {
        url: String,
        user: String,
        password: String,
    },
    Gdrive {
        token: String,
        folder_id: String,
    },
    /// Solo desktop: una cartella su disco (anche dentro Google Drive o iCloud per desktop).
    Dir {
        path: String,
    },
}

#[derive(Serialize)]
struct ProjectSummary {
    name: String,
    title: String,
    version: u32,
    updated: u64,
}

#[derive(Serialize)]
struct Latest {
    version: u32,
    project: Project,
}

/// Gli errori arrivano all'interfaccia come testo, già in italiano.
type CmdResult<T> = Result<T, String>;

fn text<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

fn remote(folder: FolderConfig, author: String) -> CmdResult<Remote<AnyFolder>> {
    let folder = match folder {
        FolderConfig::Webdav {
            url,
            user,
            password,
        } => AnyFolder::WebDav(WebDav::new(&url, user, password).map_err(text)?),
        FolderConfig::Gdrive { token, folder_id } => {
            AnyFolder::GoogleDrive(GoogleDrive::new(token, folder_id))
        }
        FolderConfig::Dir { path } => AnyFolder::Local(LocalFolder::new(path)),
    };
    Ok(Remote::new(folder, author))
}

#[tauri::command]
async fn cloud_list(folder: FolderConfig, author: String) -> CmdResult<Vec<ProjectSummary>> {
    let remote = remote(folder, author)?;
    Ok(remote
        .list()
        .await
        .map_err(text)?
        .into_iter()
        .map(|(name, meta)| ProjectSummary {
            name,
            version: meta.latest(),
            updated: meta.versions.last().map_or(0, |v| v.time),
            title: meta.title,
        })
        .collect())
}

#[tauri::command]
async fn cloud_latest(folder: FolderConfig, author: String, name: String) -> CmdResult<Latest> {
    let (version, project) = remote(folder, author)?.latest(&name).await.map_err(text)?;
    Ok(Latest { version, project })
}

#[tauri::command]
async fn cloud_publish(
    folder: FolderConfig,
    author: String,
    name: String,
    project: Project,
) -> CmdResult<u32> {
    remote(folder, author)?
        .publish(&name, &project)
        .await
        .map_err(text)
}

/// Lo stesso oggetto `Upload` dell'interfaccia (`src/api.ts`).
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CloudUpload {
    version: u32,
    base: Project,
    base_rebuilt: bool,
    project: Project,
    id: String,
}

#[tauri::command]
async fn cloud_sync(
    folder: FolderConfig,
    author: String,
    name: String,
    upload: CloudUpload,
) -> CmdResult<SyncResult> {
    let upload = Upload {
        base_version: upload.version,
        base: &upload.base,
        base_is_version: !upload.base_rebuilt,
        local: &upload.project,
        id: Some(&upload.id),
    };
    remote(folder, author)?
        .upload(&name, &upload)
        .await
        .map_err(text)
}

/// La ricevuta dell'invio `sync_id`, se è arrivato nella cartella.
#[tauri::command]
async fn cloud_applied(
    folder: FolderConfig,
    author: String,
    name: String,
    sync_id: String,
) -> CmdResult<Option<Applied>> {
    remote(folder, author)?
        .applied(&name, &sync_id)
        .await
        .map_err(text)
}

/// Le foto passano come byte grezzi (non come JSON): la cartella, l'autore, il
/// progetto e il percorso arrivano nelle intestazioni della richiesta, codificati
/// con `encodeURIComponent` perché le intestazioni accettano solo ASCII.
/// Un'intestazione della richiesta IPC, codificata dall'interfaccia con encodeURIComponent.
fn ipc_header(request: &Request<'_>, name: &str) -> CmdResult<String> {
    let raw = request
        .headers()
        .get(name)
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| format!("missing header {name}"))?;
    Ok(percent_encoding::percent_decode_str(raw)
        .decode_utf8_lossy()
        .into_owned())
}

#[tauri::command]
async fn cloud_put_file(request: Request<'_>) -> CmdResult<()> {
    let header = |name: &str| ipc_header(&request, name);
    let folder: FolderConfig = serde_json::from_str(&header("x-folder")?).map_err(text)?;
    let InvokeBody::Raw(data) = request.body() else {
        return Err("the photo must be sent as bytes".into());
    };
    remote(folder, header("x-author")?)?
        .put_file(&header("x-project")?, &header("x-path")?, data.clone())
        .await
        .map_err(text)
}

#[tauri::command]
async fn cloud_get_file(
    folder: FolderConfig,
    author: String,
    name: String,
    path: String,
) -> CmdResult<tauri::ipc::Response> {
    let data = remote(folder, author)?
        .get_file(&name, &path)
        .await
        .map_err(text)?
        .ok_or_else(|| format!("file {path:?} not found"))?;
    Ok(tauri::ipc::Response::new(data))
}

/// Client HTTP condiviso, con limiti di tempo: in campo, con poca rete, una connessione può
/// restare appesa per minuti e la sincronizzazione non finirebbe mai (né si potrebbe riprovare).
/// Il limite totale è largo per le foto grandi su rete lenta.
fn http_client() -> &'static reqwest::Client {
    static CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .connect_timeout(std::time::Duration::from_secs(15))
            .read_timeout(std::time::Duration::from_secs(60))
            .timeout(std::time::Duration::from_secs(600))
            .build()
            .unwrap_or_default()
    })
}

/// Le chiamate al server RETROFIELD fatte dall'app. Dalla pagina dell'app (tauri://) WebKit
/// può bloccare le richieste HTTP in chiaro verso la rete locale: passano da qui.
/// Intestazioni: x-method, x-url, x-headers (JSON); corpo: i byte da inviare.
/// Risposta: i byte ricevuti (vuota = 204); un errore del server arriva come testo.
#[tauri::command]
async fn server_request(request: Request<'_>) -> CmdResult<tauri::ipc::Response> {
    let method =
        reqwest::Method::from_bytes(ipc_header(&request, "x-method")?.as_bytes()).map_err(text)?;
    let url = ipc_header(&request, "x-url")?;
    let headers: std::collections::BTreeMap<String, String> =
        serde_json::from_str(&ipc_header(&request, "x-headers")?).map_err(text)?;
    let mut req = http_client().request(method, &url);
    for (k, v) in headers {
        req = req.header(k, v);
    }
    if let InvokeBody::Raw(data) = request.body() {
        if !data.is_empty() {
            req = req.body(data.clone());
        }
    }
    let res = req.send().await.map_err(|e| {
        if e.is_timeout() {
            "The server is not answering (weak signal?). Your changes stay on this device: try again later.".to_string()
        } else {
            "Server unreachable: are you offline? Your changes stay on this device.".to_string()
        }
    })?;
    let status = res.status();
    let bytes = res.bytes().await.map_err(text)?;
    if !status.is_success() {
        return Err(serde_json::from_slice::<serde_json::Value>(&bytes)
            .ok()
            .and_then(|v| v["error"].as_str().map(String::from))
            .unwrap_or_else(|| format!("Errore {status}")));
    }
    Ok(tauri::ipc::Response::new(bytes.to_vec()))
}

/// GeoPackage del progetto (per QGIS): l'app manda le geometrie già nel sistema del progetto,
/// qui si scrive il file SQLite in una cartella temporanea e se ne restituiscono i byte.
#[tauri::command]
async fn export_gpkg(doc: retrofield_export::Doc) -> CmdResult<tauri::ipc::Response> {
    // Un nome diverso per ogni esportazione: due tocchi di seguito non scrivono sullo stesso file.
    static N: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let n = N.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    tauri::async_runtime::spawn_blocking(move || {
        let path = std::env::temp_dir().join(format!("retrofield-export-{}-{n}.gpkg", std::process::id()));
        let _ = std::fs::remove_file(&path);
        retrofield_export::write_gpkg(&path, &doc).map_err(text)?;
        let bytes = std::fs::read(&path).map_err(text)?;
        let _ = std::fs::remove_file(&path);
        Ok(tauri::ipc::Response::new(bytes))
    })
    .await
    .map_err(text)?
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_device::init())
        .manage(gnss::GnssState::default())
        .manage(ntrip::Ntrip::default())
        .setup(|app| {
            #[cfg(target_os = "ios")]
            ios::fill_screen(app);
            #[cfg(not(target_os = "ios"))]
            let _ = app;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            cloud_list,
            cloud_latest,
            cloud_publish,
            cloud_sync,
            cloud_applied,
            cloud_put_file,
            cloud_get_file,
            server_request,
            gnss::gnss_scan,
            gnss::gnss_connect,
            gnss::gnss_connect_tcp,
            gnss::gnss_command,
            gnss::gnss_send,
            gnss::gnss_feed_nmea,
            gnss::gnss_disconnect,
            ntrip::ntrip_sourcetable,
            ntrip::ntrip_start,
            ntrip::ntrip_stop,
            export_gpkg,
            mbtiles::mbtiles_import,
            mbtiles::mbtiles_list,
            mbtiles::mbtiles_tile,
            mbtiles::mbtiles_delete
        ])
        .run(tauri::generate_context!())
        .expect("avvio dell'app RETROFIELD");
}

#[cfg(target_os = "ios")]
mod ios {
    use objc2::msg_send;
    use objc2::runtime::AnyObject;
    use tauri::Manager;

    /// Senza questo iOS restringe la pagina all'area sicura e sotto resta una fascia nera:
    /// la pagina occupa tutto lo schermo e gestisce da sé i margini con env(safe-area-inset-*).
    pub fn fill_screen(app: &tauri::App) {
        for window in app.webview_windows().values() {
            let _ = window.with_webview(|webview| unsafe {
                let wk = &*(webview.inner() as *const AnyObject);
                let scroll: *mut AnyObject = msg_send![wk, scrollView];
                // UIScrollViewContentInsetAdjustmentNever
                let _: () = msg_send![&*scroll, setContentInsetAdjustmentBehavior: 2isize];
            });
        }
    }
}
