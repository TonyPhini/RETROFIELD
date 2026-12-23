//! Cartella WebDAV: Nextcloud, ownCloud, e qualsiasi server WebDAV.
//!
//! Per Nextcloud l'indirizzo è `https://<server>/remote.php/dav/files/<utente>/<cartella>`
//! e come password conviene una *password per applicazione* (Impostazioni → Sicurezza),
//! non quella dell'account.

use percent_encoding::percent_decode_str;
use reqwest::{header, Method, StatusCode};
use url::Url;

use crate::{
    check_path,
    folder::{Folder, Seen},
    Error, Result,
};

pub struct WebDav {
    client: reqwest::Client,
    base: Url,
    user: String,
    password: String,
}

impl WebDav {
    pub fn new(base: &str, user: impl Into<String>, password: impl Into<String>) -> Result<Self> {
        let base = Url::parse(base).map_err(|_| Error::InvalidPath(base.to_string()))?;
        Ok(WebDav {
            client: crate::http_client(),
            base,
            user: user.into(),
            password: password.into(),
        })
    }

    fn url(&self, path: &str, collection: bool) -> Url {
        let mut url = self.base.clone();
        if let Ok(mut segments) = url.path_segments_mut() {
            segments.pop_if_empty();
            for s in path.split('/').filter(|s| !s.is_empty()) {
                segments.push(s);
            }
            if collection {
                segments.push("");
            }
        }
        url
    }

    fn request(&self, method: Method, url: Url) -> reqwest::RequestBuilder {
        self.client
            .request(method, url)
            .basic_auth(&self.user, Some(&self.password))
    }

    fn status_error(method: &Method, url: &Url, status: StatusCode) -> Error {
        Error::from_status(method, url, status.as_u16())
    }

    /// Scrive il file, creando le cartelle che mancano. Falso se il server rifiuta la condizione
    /// (412: il file esiste già, o non è più quello di prima).
    async fn write(
        &self,
        path: &str,
        data: Vec<u8>,
        condition: Option<(header::HeaderName, &str)>,
    ) -> Result<bool> {
        check_path(path)?;
        let url = self.url(path, false);
        let send = |data: Vec<u8>| {
            let mut req = self.request(Method::PUT, url.clone()).body(data);
            if let Some((name, value)) = &condition {
                req = req.header(name, *value);
            }
            req.send()
        };
        let mut status = send(data.clone()).await?.status();
        // 409 (o 404 su alcuni server): manca la cartella che contiene il file.
        if status == StatusCode::CONFLICT || status == StatusCode::NOT_FOUND {
            self.make_parents(path).await?;
            status = send(data).await?.status();
        }
        match status {
            StatusCode::PRECONDITION_FAILED if condition.is_some() => Ok(false),
            s if s.is_success() => Ok(true),
            s => Err(Self::status_error(&Method::PUT, &url, s)),
        }
    }

    /// Crea le cartelle che contengono `path`, dalla più esterna: prima la cartella
    /// indicata nell'indirizzo (alla prima pubblicazione può non esistere), poi le altre.
    async fn make_parents(&self, path: &str) -> Result<()> {
        let parts: Vec<&str> = path.split('/').collect();
        let mkcol = Method::from_bytes(b"MKCOL").expect("metodo valido");
        for i in 0..parts.len() {
            let url = self.url(&parts[..i].join("/"), true);
            let status = self
                .request(mkcol.clone(), url.clone())
                .send()
                .await?
                .status();
            // 405: esiste già.
            if !(status.is_success() || status == StatusCode::METHOD_NOT_ALLOWED) {
                return Err(Self::status_error(&mkcol, &url, status));
            }
        }
        Ok(())
    }
}

impl Folder for WebDav {
    async fn get(&self, path: &str) -> Result<Option<Vec<u8>>> {
        Ok(self.look(path).await?.map(|seen| seen.data))
    }

    async fn look(&self, path: &str) -> Result<Option<Seen>> {
        check_path(path)?;
        let url = self.url(path, false);
        let res = self.request(Method::GET, url.clone()).send().await?;
        match res.status() {
            StatusCode::NOT_FOUND => Ok(None),
            s if s.is_success() => {
                // Un ETag debole («W/…») non vale per If-Match.
                let tag = res
                    .headers()
                    .get(header::ETAG)
                    .and_then(|v| v.to_str().ok())
                    .filter(|v| !v.starts_with("W/"))
                    .map(String::from);
                let data = res.bytes().await?.to_vec();
                Ok(Some(Seen { data, tag }))
            }
            s => Err(Self::status_error(&Method::GET, &url, s)),
        }
    }

    async fn put(&self, path: &str, data: Vec<u8>) -> Result<()> {
        self.write(path, data, None).await.map(|_| ())
    }

    async fn create(&self, path: &str, data: Vec<u8>) -> Result<bool> {
        // Alcuni server ignorano la condizione: si controlla anche prima.
        if self.get(path).await?.is_some() {
            return Ok(false);
        }
        self.write(path, data, Some((header::IF_NONE_MATCH, "*")))
            .await
    }

    async fn replace(&self, path: &str, seen: &Seen, data: Vec<u8>) -> Result<bool> {
        if let Some(tag) = &seen.tag {
            if self
                .write(path, data.clone(), Some((header::IF_MATCH, tag)))
                .await?
            {
                return Ok(true);
            }
            // Rifiutato: se il file è ancora quello visto, è l'etichetta che questo server (o un
            // proxy davanti) non riconosce, e si scrive senza condizione.
        }
        if self.get(path).await?.as_deref() != Some(&seen.data[..]) {
            return Ok(false);
        }
        self.write(path, data, None).await
    }

    async fn delete(&self, path: &str) -> Result<()> {
        check_path(path)?;
        let url = self.url(path, false);
        let status = self
            .request(Method::DELETE, url.clone())
            .send()
            .await?
            .status();
        if status.is_success() || status == StatusCode::NOT_FOUND {
            Ok(())
        } else {
            Err(Self::status_error(&Method::DELETE, &url, status))
        }
    }

    async fn list(&self, dir: &str) -> Result<Vec<String>> {
        if !dir.is_empty() {
            check_path(dir)?;
        }
        let url = self.url(dir, true);
        let propfind = Method::from_bytes(b"PROPFIND").expect("metodo valido");
        let res = self
            .request(propfind.clone(), url.clone())
            .header("Depth", "1")
            .header("Content-Type", "application/xml")
            .body(r#"<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>"#)
            .send()
            .await?;
        match res.status() {
            StatusCode::NOT_FOUND => return Ok(vec![]),
            s if !s.is_success() => return Err(Self::status_error(&propfind, &url, s)),
            _ => {}
        }
        let body = res.text().await?;
        let own_path = url.path().trim_end_matches('/').to_string();
        let mut names: Vec<String> = hrefs(&body)
            .into_iter()
            .filter_map(|href| {
                // L'href può essere assoluto (http://…/a/b) o solo il percorso (/a/b).
                let path = Url::parse(&href)
                    .map(|u| u.path().to_string())
                    .unwrap_or(href);
                let path = path.trim_end_matches('/');
                if path == own_path {
                    return None;
                }
                let last = path.rsplit('/').next()?;
                let name = percent_decode_str(last).decode_utf8_lossy().into_owned();
                (!name.is_empty() && !name.starts_with('.')).then_some(name)
            })
            .collect();
        names.sort();
        names.dedup();
        Ok(names)
    }
}

/// Il testo di tutti gli elementi `href` di una risposta PROPFIND, con qualunque
/// prefisso di namespace (`d:href`, `D:href`, `href`).
fn hrefs(xml: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut rest = xml;
    while let Some(start) = rest.find('<') {
        rest = &rest[start + 1..];
        let Some(end) = rest.find('>') else { break };
        let tag = &rest[..end];
        rest = &rest[end + 1..];
        let name = tag.split_whitespace().next().unwrap_or("");
        if !name.starts_with('/') && (name == "href" || name.ends_with(":href")) {
            if let Some(close) = rest.find('<') {
                out.push(rest[..close].trim().replace("&amp;", "&"));
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::hrefs;

    #[test]
    fn parses_hrefs_with_any_prefix() {
        let xml = r#"<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:"><d:response><d:href>/dav/RETROFIELD/</d:href></d:response>
<D:response><D:href>/dav/RETROFIELD/Strisciate%20storiche/</D:href></D:response>
<response><href>http://x/dav/RETROFIELD/a&amp;b.rgis</href></response></d:multistatus>"#;
        assert_eq!(
            hrefs(xml),
            vec![
                "/dav/RETROFIELD/",
                "/dav/RETROFIELD/Strisciate%20storiche/",
                "http://x/dav/RETROFIELD/a&b.rgis"
            ]
        );
    }
}
