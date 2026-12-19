//! Cartella di Google Drive, con le API REST v3.
//!
//! Serve un *access token* OAuth con accesso a Drive: lo ottiene l'app (accesso con
//! Google) o, per le prove, `gcloud auth print-access-token` / OAuth Playground.
//! Drive non ha percorsi ma id: i percorsi vengono risolti cartella per cartella
//! cercando i nomi, e gli id trovati restano in memoria.

use std::collections::HashMap;
use std::sync::Mutex;

use reqwest::{Method, StatusCode};
use serde::Deserialize;
use url::Url;

use crate::{check_path, folder::Folder, Error, Result};

const API: &str = "https://www.googleapis.com/drive/v3/files";
const UPLOAD: &str = "https://www.googleapis.com/upload/drive/v3/files";
const FOLDER_MIME: &str = "application/vnd.google-apps.folder";

pub struct GoogleDrive {
    client: reqwest::Client,
    token: String,
    /// Id della cartella di Drive che fa da radice (`root` = "Il mio Drive").
    root: String,
    /// percorso → id già risolti.
    ids: Mutex<HashMap<String, String>>,
}

#[derive(Deserialize)]
struct FileList {
    #[serde(default)]
    files: Vec<DriveFile>,
    #[serde(rename = "nextPageToken")]
    next_page_token: Option<String>,
}

#[derive(Deserialize)]
struct DriveFile {
    id: String,
    name: String,
}

/// Una stringa dentro una query di Drive (`name = '…'`).
fn quote(s: &str) -> String {
    format!("'{}'", s.replace('\\', "\\\\").replace('\'', "\\'"))
}

impl GoogleDrive {
    pub fn new(token: impl Into<String>, root_folder_id: impl Into<String>) -> Self {
        GoogleDrive {
            client: crate::http_client(),
            token: token.into(),
            root: root_folder_id.into(),
            ids: Mutex::new(HashMap::new()),
        }
    }

    async fn send(
        &self,
        method: Method,
        url: Url,
        body: Option<(String, Vec<u8>)>,
    ) -> Result<reqwest::Response> {
        let mut req = self
            .client
            .request(method.clone(), url.clone())
            .bearer_auth(&self.token);
        if let Some((content_type, data)) = body {
            req = req.header("Content-Type", content_type).body(data);
        }
        let res = req.send().await?;
        if res.status().is_success() || res.status() == StatusCode::NOT_FOUND {
            Ok(res)
        } else {
            Err(Error::from_status(&method, &url, res.status().as_u16()))
        }
    }

    /// Elementi di una cartella di Drive, eventualmente filtrati per nome.
    async fn children(&self, parent: &str, name: Option<&str>) -> Result<Vec<DriveFile>> {
        let mut q = format!("{} in parents and trashed = false", quote(parent));
        if let Some(name) = name {
            q.push_str(&format!(" and name = {}", quote(name)));
        }
        let mut out = Vec::new();
        let mut page: Option<String> = None;
        loop {
            let mut params = vec![
                ("q", q.clone()),
                ("fields", "nextPageToken,files(id,name)".to_string()),
                ("pageSize", "1000".to_string()),
                ("supportsAllDrives", "true".to_string()),
                ("includeItemsFromAllDrives", "true".to_string()),
            ];
            if let Some(token) = &page {
                params.push(("pageToken", token.clone()));
            }
            let url = Url::parse_with_params(API, &params).expect("URL valido");
            let list: FileList =
                serde_json::from_slice(&self.send(Method::GET, url, None).await?.bytes().await?)?;
            out.extend(list.files);
            match list.next_page_token {
                Some(token) => page = Some(token),
                None => return Ok(out),
            }
        }
    }

    async fn create_folder(&self, parent: &str, name: &str) -> Result<String> {
        let meta =
            serde_json::json!({ "name": name, "mimeType": FOLDER_MIME, "parents": [parent] });
        let url = Url::parse_with_params(API, &[("supportsAllDrives", "true"), ("fields", "id")])
            .expect("URL valido");
        let res = self
            .send(
                Method::POST,
                url,
                Some(("application/json".into(), meta.to_string().into_bytes())),
            )
            .await?;
        let file: serde_json::Value = serde_json::from_slice(&res.bytes().await?)?;
        file["id"]
            .as_str()
            .map(String::from)
            .ok_or_else(|| Error::InvalidPath(name.to_string()))
    }

    /// Id del file o della cartella a `path`; con `create` crea le cartelle mancanti.
    async fn resolve(&self, path: &str, create: bool) -> Result<Option<String>> {
        if path.is_empty() {
            return Ok(Some(self.root.clone()));
        }
        if let Some(id) = self.ids.lock().unwrap().get(path) {
            return Ok(Some(id.clone()));
        }
        let mut parent = self.root.clone();
        let mut walked = String::new();
        for segment in path.split('/') {
            walked = if walked.is_empty() {
                segment.to_string()
            } else {
                format!("{walked}/{segment}")
            };
            let cached = self.ids.lock().unwrap().get(&walked).cloned();
            let id = match cached {
                Some(id) => id,
                None => match self
                    .children(&parent, Some(segment))
                    .await?
                    .into_iter()
                    .next()
                {
                    Some(f) => f.id,
                    None if create => self.create_folder(&parent, segment).await?,
                    None => return Ok(None),
                },
            };
            self.ids.lock().unwrap().insert(walked.clone(), id.clone());
            parent = id;
        }
        Ok(Some(parent))
    }
}

fn split(path: &str) -> (&str, &str) {
    path.rsplit_once('/').unwrap_or(("", path))
}

impl Folder for GoogleDrive {
    async fn get(&self, path: &str) -> Result<Option<Vec<u8>>> {
        check_path(path)?;
        let Some(id) = self.resolve(path, false).await? else {
            return Ok(None);
        };
        let url = Url::parse_with_params(
            &format!("{API}/{id}"),
            &[("alt", "media"), ("supportsAllDrives", "true")],
        )
        .expect("URL valido");
        let res = self.send(Method::GET, url, None).await?;
        if res.status() == StatusCode::NOT_FOUND {
            self.ids.lock().unwrap().remove(path);
            return Ok(None);
        }
        Ok(Some(res.bytes().await?.to_vec()))
    }

    async fn put(&self, path: &str, data: Vec<u8>) -> Result<()> {
        check_path(path)?;
        let (dir, name) = split(path);
        let parent = self.resolve(dir, true).await?.expect("creata se mancava");
        let cached = self.ids.lock().unwrap().get(path).cloned();
        let existing = match cached {
            Some(id) => Some(id),
            None => self
                .children(&parent, Some(name))
                .await?
                .into_iter()
                .next()
                .map(|f| f.id),
        };
        if let Some(id) = existing {
            // Aggiorna il contenuto del file esistente: l'id non cambia.
            let url = Url::parse_with_params(
                &format!("{UPLOAD}/{id}"),
                &[("uploadType", "media"), ("supportsAllDrives", "true")],
            )
            .expect("URL valido");
            self.send(
                Method::PATCH,
                url,
                Some(("application/octet-stream".into(), data)),
            )
            .await?;
            self.ids.lock().unwrap().insert(path.to_string(), id);
            return Ok(());
        }
        // File nuovo: caricamento multipart con metadati (nome, cartella) e contenuto.
        let boundary = "retrofield-boundary-7d2f";
        let meta = serde_json::json!({ "name": name, "parents": [parent] }).to_string();
        let mut body = format!(
            "--{boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n{meta}\r\n--{boundary}\r\nContent-Type: application/octet-stream\r\n\r\n"
        )
        .into_bytes();
        body.extend_from_slice(&data);
        body.extend_from_slice(format!("\r\n--{boundary}--").as_bytes());
        let url = Url::parse_with_params(
            UPLOAD,
            &[
                ("uploadType", "multipart"),
                ("supportsAllDrives", "true"),
                ("fields", "id"),
            ],
        )
        .expect("URL valido");
        let res = self
            .send(
                Method::POST,
                url,
                Some((format!("multipart/related; boundary={boundary}"), body)),
            )
            .await?;
        let file: serde_json::Value = serde_json::from_slice(&res.bytes().await?)?;
        if let Some(id) = file["id"].as_str() {
            self.ids
                .lock()
                .unwrap()
                .insert(path.to_string(), id.to_string());
        }
        Ok(())
    }

    async fn delete(&self, path: &str) -> Result<()> {
        check_path(path)?;
        let Some(id) = self.resolve(path, false).await? else {
            return Ok(());
        };
        let url = Url::parse_with_params(&format!("{API}/{id}"), &[("supportsAllDrives", "true")])
            .expect("URL valido");
        self.send(Method::DELETE, url, None).await?;
        self.ids.lock().unwrap().remove(path);
        Ok(())
    }

    async fn list(&self, dir: &str) -> Result<Vec<String>> {
        if !dir.is_empty() {
            check_path(dir)?;
        }
        let Some(id) = self.resolve(dir, false).await? else {
            return Ok(vec![]);
        };
        let mut names: Vec<String> = self
            .children(&id, None)
            .await?
            .into_iter()
            .map(|f| f.name)
            .collect();
        names.sort();
        names.dedup();
        Ok(names)
    }
}

#[cfg(test)]
mod tests {
    use super::quote;

    #[test]
    fn quotes_drive_query_strings() {
        assert_eq!(quote("Strisciate"), "'Strisciate'");
        assert_eq!(quote("l'Aquila"), r"'l\'Aquila'");
    }
}
