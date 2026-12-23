//! Lettura nativa di archivi MBTiles (SQLite) per mappe offline personalizzate
//! (ortofoto da drone, IGM, CTR georeferenziate) su iOS, Android e desktop.

use std::path::{Path, PathBuf};

use rusqlite::Connection;
use serde::Serialize;
use tauri::ipc::{Request, Response};
use tauri::{AppHandle, Manager, Runtime};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MbTilesMeta {
    pub id: String,
    pub name: String,
    pub min_zoom: u8,
    pub max_zoom: u8,
    pub bounds: [f64; 4],
    pub bytes: u64,
    pub created: u64,
}

fn mbtiles_dir<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    let base = app
        .path()
        .app_data_dir()
        .unwrap_or_else(|_| std::env::temp_dir().join("retrofield"));
    let dir = base.join("mbtiles");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

fn safe_id(id: &str) -> Result<&str, String> {
    if !id.is_empty()
        && id.len() <= 120
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
    {
        Ok(id)
    } else {
        Err("invalid mbtiles id".into())
    }
}

fn read_meta(path: &Path, id: String) -> Result<MbTilesMeta, String> {
    let conn = Connection::open(path).map_err(|e| format!("cannot open MBTiles: {e}"))?;
    // SQLite apre qualsiasi file: che sia una mappa si vede solo leggendola.
    conn.prepare("SELECT zoom_level, tile_column, tile_row, tile_data FROM tiles LIMIT 1")
        .map_err(|_| "this file is not an MBTiles map, or it is damaged")?;
    let get_val = |key: &str| -> Option<String> {
        conn.query_row("SELECT value FROM metadata WHERE name = ?1", [key], |r| {
            r.get(0)
        })
        .ok()
    };
    let name = get_val("name").filter(|s| !s.is_empty()).unwrap_or_else(|| id.clone());
    let min_zoom = get_val("minzoom")
        .and_then(|s| s.parse::<u8>().ok())
        .unwrap_or(0);
    let max_zoom = get_val("maxzoom")
        .and_then(|s| s.parse::<u8>().ok())
        .unwrap_or(18);
    let bounds = get_val("bounds")
        .and_then(|s| {
            let v: Vec<f64> = s.split(',').filter_map(|p| p.trim().parse().ok()).collect();
            if v.len() == 4 {
                Some([v[0], v[1], v[2], v[3]])
            } else {
                None
            }
        })
        .unwrap_or([-180.0, -85.0, 180.0, 85.0]);
    let fs_meta = std::fs::metadata(path).map_err(|e| e.to_string())?;
    let created = fs_meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_millis() as u64);
    Ok(MbTilesMeta {
        id,
        name,
        min_zoom,
        max_zoom,
        bounds,
        bytes: fs_meta.len(),
        created,
    })
}

#[tauri::command]
pub async fn mbtiles_import<R: Runtime>(
    app: AppHandle<R>,
    request: Request<'_>,
) -> Result<MbTilesMeta, String> {
    let name = request
        .headers()
        .get("x-name")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("offline_map");
    let name = percent_encoding::percent_decode_str(name)
        .decode_utf8_lossy()
        .into_owned();
    let bytes = tauri_plugin_device::request_bytes(&request).map_err(|e| e.to_string())?;
    let dir = mbtiles_dir(&app)?;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis());
    let slug: String = name
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
        .take(32)
        .collect();
    let id = format!("mb_{slug}_{now}");
    let path = dir.join(format!("{id}.mbtiles"));
    tokio::task::spawn_blocking(move || {
        std::fs::write(&path, &bytes).map_err(|e| e.to_string())?;
        match read_meta(&path, id) {
            Ok(meta) => Ok(meta),
            Err(e) => {
                let _ = std::fs::remove_file(&path);
                Err(e)
            }
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn mbtiles_list<R: Runtime>(app: AppHandle<R>) -> Result<Vec<MbTilesMeta>, String> {
    let dir = mbtiles_dir(&app)?;
    tokio::task::spawn_blocking(move || {
        let mut out = Vec::new();
        for entry in std::fs::read_dir(&dir).map_err(|e| e.to_string())? {
            let entry = entry.map_err(|e| e.to_string())?;
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("mbtiles") {
                continue;
            }
            if let Some(stem) = path.file_stem().and_then(|s| s.to_str()) {
                if let Ok(meta) = read_meta(&path, stem.to_string()) {
                    out.push(meta);
                }
            }
        }
        Ok(out)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn mbtiles_tile<R: Runtime>(
    app: AppHandle<R>,
    id: String,
    z: i64,
    x: i64,
    y: i64,
) -> Result<Response, String> {
    let id = safe_id(&id)?.to_string();
    let dir = mbtiles_dir(&app)?;
    let path = dir.join(format!("{id}.mbtiles"));
    tokio::task::spawn_blocking(move || {
        if !path.is_file() {
            return Ok(Response::new(Vec::new()));
        }
        let conn = Connection::open(&path).map_err(|e| e.to_string())?;
        // MBTiles usa la convenzione TMS (y invertita rispetto a XYZ).
        let tms_y = (1i64 << z) - 1 - y;
        let data: Option<Vec<u8>> = conn
            .query_row(
                "SELECT tile_data FROM tiles WHERE zoom_level = ?1 AND tile_column = ?2 AND tile_row = ?3",
                [z, x, tms_y],
                |r| r.get(0),
            )
            .ok();
        Ok(Response::new(data.unwrap_or_default()))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn mbtiles_delete<R: Runtime>(app: AppHandle<R>, id: String) -> Result<(), String> {
    let id = safe_id(&id)?;
    let path = mbtiles_dir(&app)?.join(format!("{id}.mbtiles"));
    if path.is_file() {
        std::fs::remove_file(path).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_real_maps_are_accepted() {
        let path =
            std::env::temp_dir().join(format!("retrofield-mb-{}.mbtiles", std::process::id()));
        std::fs::write(&path, [1, 2, 3]).unwrap();
        assert!(read_meta(&path, "a".into()).is_err());
        std::fs::remove_file(&path).unwrap();
        Connection::open(&path)
            .unwrap()
            .execute_batch(
                "CREATE TABLE metadata (name TEXT, value TEXT);
                 INSERT INTO metadata VALUES ('name', 'Roio'), ('maxzoom', '20');
                 CREATE TABLE tiles (zoom_level INT, tile_column INT, tile_row INT, tile_data BLOB);",
            )
            .unwrap();
        let meta = read_meta(&path, "b".into()).unwrap();
        std::fs::remove_file(&path).unwrap();
        assert_eq!((meta.name.as_str(), meta.max_zoom), ("Roio", 20));
    }
}
