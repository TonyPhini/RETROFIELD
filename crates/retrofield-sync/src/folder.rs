//! La cartella: poche operazioni su file indicati con percorsi relativi (`a/b/c.rgis`).

use std::collections::BTreeMap;
use std::future::Future;
use std::path::PathBuf;
use std::sync::Mutex;

use crate::{check_path, gdrive::GoogleDrive, webdav::WebDav, Result};

pub trait Folder: Send + Sync {
    /// Contenuto del file, `None` se non esiste.
    fn get(&self, path: &str) -> impl Future<Output = Result<Option<Vec<u8>>>> + Send;
    /// Scrive (o sovrascrive) il file, creando le cartelle che mancano.
    fn put(&self, path: &str, data: Vec<u8>) -> impl Future<Output = Result<()>> + Send;
    /// Cancella il file; nessun errore se non esiste.
    fn delete(&self, path: &str) -> impl Future<Output = Result<()>> + Send;
    /// Nomi dei file e delle cartelle contenuti in `dir` (`""` = la cartella principale).
    fn list(&self, dir: &str) -> impl Future<Output = Result<Vec<String>>> + Send;

    /// Come `get`, con l'etichetta del contenuto se la cartella ne ha una (ETag di WebDAV):
    /// serve a `replace`.
    fn look(&self, path: &str) -> impl Future<Output = Result<Option<Seen>>> + Send {
        async move { Ok(self.get(path).await?.map(|data| Seen { data, tag: None })) }
    }

    /// Crea il file; falso, senza toccarlo, se esiste già. Dove la cartella non sa farlo in un
    /// colpo solo (Google Drive) resta un istante fra il controllo e la scrittura.
    fn create(&self, path: &str, data: Vec<u8>) -> impl Future<Output = Result<bool>> + Send {
        async move {
            if self.get(path).await?.is_some() {
                return Ok(false);
            }
            self.put(path, data).await?;
            Ok(true)
        }
    }

    /// Sovrascrive il file solo se è ancora quello visto con `look`; falso, senza toccarlo, se
    /// nel frattempo è cambiato. Lo stesso istante di `create` dove non c'è un'etichetta.
    fn replace(
        &self,
        path: &str,
        seen: &Seen,
        data: Vec<u8>,
    ) -> impl Future<Output = Result<bool>> + Send {
        async move {
            if self.get(path).await?.as_deref() != Some(&seen.data[..]) {
                return Ok(false);
            }
            self.put(path, data).await?;
            Ok(true)
        }
    }
}

/// Un file letto con [`Folder::look`].
#[derive(Debug, Clone)]
pub struct Seen {
    pub data: Vec<u8>,
    pub tag: Option<String>,
}

/// La stessa cartella usata da più parti (per esempio due `Remote` nei test).
impl<T: Folder> Folder for std::sync::Arc<T> {
    async fn get(&self, path: &str) -> Result<Option<Vec<u8>>> {
        (**self).get(path).await
    }

    async fn put(&self, path: &str, data: Vec<u8>) -> Result<()> {
        (**self).put(path, data).await
    }

    async fn delete(&self, path: &str) -> Result<()> {
        (**self).delete(path).await
    }

    async fn list(&self, dir: &str) -> Result<Vec<String>> {
        (**self).list(dir).await
    }

    async fn look(&self, path: &str) -> Result<Option<Seen>> {
        (**self).look(path).await
    }

    async fn create(&self, path: &str, data: Vec<u8>) -> Result<bool> {
        (**self).create(path, data).await
    }

    async fn replace(&self, path: &str, seen: &Seen, data: Vec<u8>) -> Result<bool> {
        (**self).replace(path, seen, data).await
    }
}

/// Una cartella sul disco. Va bene anche una cartella tenuta in sync dal programma
/// desktop di Google Drive, iCloud Drive, Dropbox o Nextcloud.
pub struct LocalFolder {
    root: PathBuf,
}

impl LocalFolder {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        LocalFolder { root: root.into() }
    }

    fn full(&self, path: &str) -> Result<PathBuf> {
        check_path(path)?;
        Ok(self.root.join(path))
    }
}

fn not_found(e: &std::io::Error) -> bool {
    e.kind() == std::io::ErrorKind::NotFound
}

impl Folder for LocalFolder {
    async fn get(&self, path: &str) -> Result<Option<Vec<u8>>> {
        match tokio::fs::read(self.full(path)?).await {
            Ok(data) => Ok(Some(data)),
            Err(e) if not_found(&e) => Ok(None),
            Err(e) => Err(e.into()),
        }
    }

    async fn put(&self, path: &str, data: Vec<u8>) -> Result<()> {
        let full = self.full(path)?;
        if let Some(parent) = full.parent() {
            tokio::fs::create_dir_all(parent).await?;
        }
        // Scrittura su file temporaneo e rinomina: chi legge non vede mai un file a metà.
        let mut tmp = full.clone().into_os_string();
        tmp.push(format!(".tmp{}", std::process::id()));
        tokio::fs::write(&tmp, data).await?;
        tokio::fs::rename(&tmp, &full).await?;
        Ok(())
    }

    async fn create(&self, path: &str, data: Vec<u8>) -> Result<bool> {
        let full = self.full(path)?;
        if let Some(parent) = full.parent() {
            tokio::fs::create_dir_all(parent).await?;
        }
        let mut options = tokio::fs::OpenOptions::new();
        let mut file = match options.write(true).create_new(true).open(&full).await {
            Ok(file) => file,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => return Ok(false),
            Err(e) => return Err(e.into()),
        };
        use tokio::io::AsyncWriteExt;
        file.write_all(&data).await?;
        file.sync_all().await?;
        Ok(true)
    }

    async fn delete(&self, path: &str) -> Result<()> {
        match tokio::fs::remove_file(self.full(path)?).await {
            Err(e) if !not_found(&e) => Err(e.into()),
            _ => Ok(()),
        }
    }

    async fn list(&self, dir: &str) -> Result<Vec<String>> {
        let full = if dir.is_empty() {
            self.root.clone()
        } else {
            self.full(dir)?
        };
        let mut entries = match tokio::fs::read_dir(full).await {
            Ok(e) => e,
            Err(e) if not_found(&e) => return Ok(vec![]),
            Err(e) => return Err(e.into()),
        };
        let mut names = Vec::new();
        while let Some(entry) = entries.next_entry().await? {
            let name = entry.file_name().to_string_lossy().into_owned();
            if !name.starts_with('.') && !name.contains(".tmp") {
                names.push(name);
            }
        }
        names.sort();
        Ok(names)
    }
}

/// Cartella in memoria, per le prove.
#[derive(Default)]
pub struct MemoryFolder {
    files: Mutex<BTreeMap<String, Vec<u8>>>,
}

impl Folder for MemoryFolder {
    async fn get(&self, path: &str) -> Result<Option<Vec<u8>>> {
        check_path(path)?;
        Ok(self.files.lock().unwrap().get(path).cloned())
    }

    async fn put(&self, path: &str, data: Vec<u8>) -> Result<()> {
        check_path(path)?;
        self.files.lock().unwrap().insert(path.to_string(), data);
        Ok(())
    }

    async fn create(&self, path: &str, data: Vec<u8>) -> Result<bool> {
        check_path(path)?;
        let mut files = self.files.lock().unwrap();
        if files.contains_key(path) {
            return Ok(false);
        }
        files.insert(path.to_string(), data);
        Ok(true)
    }

    async fn replace(&self, path: &str, seen: &Seen, data: Vec<u8>) -> Result<bool> {
        check_path(path)?;
        let mut files = self.files.lock().unwrap();
        if files.get(path) != Some(&seen.data) {
            return Ok(false);
        }
        files.insert(path.to_string(), data);
        Ok(true)
    }

    async fn delete(&self, path: &str) -> Result<()> {
        check_path(path)?;
        self.files.lock().unwrap().remove(path);
        Ok(())
    }

    async fn list(&self, dir: &str) -> Result<Vec<String>> {
        let prefix = if dir.is_empty() {
            String::new()
        } else {
            format!("{dir}/")
        };
        let mut names: Vec<String> = self
            .files
            .lock()
            .unwrap()
            .keys()
            .filter_map(|k| k.strip_prefix(&prefix))
            .map(|rest| rest.split('/').next().unwrap_or(rest).to_string())
            .collect();
        names.dedup();
        Ok(names)
    }
}

/// Una delle cartelle supportate, scelta a run time (per esempio da un indirizzo
/// `dir:`, `webdav:` o `gdrive:` nella CLI o nelle impostazioni dell'app).
pub enum AnyFolder {
    Local(LocalFolder),
    WebDav(WebDav),
    GoogleDrive(GoogleDrive),
}

impl Folder for AnyFolder {
    async fn get(&self, path: &str) -> Result<Option<Vec<u8>>> {
        match self {
            AnyFolder::Local(f) => f.get(path).await,
            AnyFolder::WebDav(f) => f.get(path).await,
            AnyFolder::GoogleDrive(f) => f.get(path).await,
        }
    }

    async fn put(&self, path: &str, data: Vec<u8>) -> Result<()> {
        match self {
            AnyFolder::Local(f) => f.put(path, data).await,
            AnyFolder::WebDav(f) => f.put(path, data).await,
            AnyFolder::GoogleDrive(f) => f.put(path, data).await,
        }
    }

    async fn delete(&self, path: &str) -> Result<()> {
        match self {
            AnyFolder::Local(f) => f.delete(path).await,
            AnyFolder::WebDav(f) => f.delete(path).await,
            AnyFolder::GoogleDrive(f) => f.delete(path).await,
        }
    }

    async fn list(&self, dir: &str) -> Result<Vec<String>> {
        match self {
            AnyFolder::Local(f) => f.list(dir).await,
            AnyFolder::WebDav(f) => f.list(dir).await,
            AnyFolder::GoogleDrive(f) => f.list(dir).await,
        }
    }

    async fn look(&self, path: &str) -> Result<Option<Seen>> {
        match self {
            AnyFolder::Local(f) => f.look(path).await,
            AnyFolder::WebDav(f) => f.look(path).await,
            AnyFolder::GoogleDrive(f) => f.look(path).await,
        }
    }

    async fn create(&self, path: &str, data: Vec<u8>) -> Result<bool> {
        match self {
            AnyFolder::Local(f) => f.create(path, data).await,
            AnyFolder::WebDav(f) => f.create(path, data).await,
            AnyFolder::GoogleDrive(f) => f.create(path, data).await,
        }
    }

    async fn replace(&self, path: &str, seen: &Seen, data: Vec<u8>) -> Result<bool> {
        match self {
            AnyFolder::Local(f) => f.replace(path, seen, data).await,
            AnyFolder::WebDav(f) => f.replace(path, seen, data).await,
            AnyFolder::GoogleDrive(f) => f.replace(path, seen, data).await,
        }
    }
}
