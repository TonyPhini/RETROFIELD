//! Il protocollo di sincronizzazione su una cartella condivisa.
//!
//! ```text
//! <cartella>/<progetto>/project.json          cronologia delle versioni (come il server)
//! <cartella>/<progetto>/versions/v0001.rgis   una copia completa per versione, mai modificata
//! <cartella>/<progetto>/files/...             foto e allegati (nomi unici, mai sovrascritti)
//! <cartella>/<progetto>/retrofield.lock        chi sta scrivendo una versione nuova
//! ```
//!
//! Sincronizzare = partire dalla versione `base` scaricata, prendere il lucchetto,
//! fondere le modifiche locali sull'ultima versione, scrivere `vNNNN.rgis` e poi
//! `project.json`, lasciare il lucchetto. Chi legge segue solo `project.json`, quindi
//! una versione a metà (dispositivo spento durante la scrittura) non viene mai vista.
//!
//! Il lucchetto è un file: su Google Drive e su molti server WebDAV non c'è un modo
//! atomico di crearlo, quindi dopo averlo scritto si aspetta un attimo e lo si rilegge.
//! Basta per squadre piccole; per molti rilevatori insieme serve `retrofield-server`.

use std::time::Duration;

use rgis_core::merge::Renumbered;
use rgis_core::{diff, merge, Conflict, Project};
use serde::{Deserialize, Serialize};

use crate::{folder::Folder, now, Error, Result};

const META: &str = "project.json";
const LOCK: &str = "retrofield.lock";
/// Un lucchetto più vecchio di così è di un dispositivo che si è interrotto: si ignora.
const LOCK_TTL_SECS: u64 = 120;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VersionInfo {
    pub version: u32,
    pub author: String,
    /// Secondi dal 1/1/1970 (UTC).
    pub time: u64,
    pub added: usize,
    pub updated: usize,
    pub deleted: usize,
    pub settings_changed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Meta {
    pub format: u32,
    /// Il nome del progetto come lo mostra RustGIS.
    pub title: String,
    pub versions: Vec<VersionInfo>,
}

impl Meta {
    pub fn latest(&self) -> u32 {
        self.versions.last().map_or(0, |v| v.version)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Lock {
    pub owner: String,
    pub since: u64,
}

#[derive(Debug, Serialize)]
pub struct SyncResult {
    pub version: u32,
    pub project: Project,
    pub conflicts: Vec<Conflict>,
    pub renumbered: Vec<Renumbered>,
    /// Falso se non c'era niente da caricare: si è solo scaricata l'ultima versione.
    pub created_version: bool,
}

/// I progetti in una cartella condivisa, visti da un utente su un dispositivo.
pub struct Remote<F: Folder> {
    folder: F,
    author: String,
    /// Identifica questo dispositivo nel lucchetto (due dispositivi dello stesso utente
    /// non devono scambiarsi il lucchetto).
    owner: String,
    /// Attesa tra la scrittura del lucchetto e la sua verifica.
    pub lock_settle: Duration,
}

fn valid_name(name: &str) -> Result<()> {
    crate::check_path(name)?;
    if name.contains('/') {
        return Err(Error::InvalidPath(name.to_string()));
    }
    Ok(())
}

fn version_path(name: &str, version: u32) -> String {
    format!("{name}/versions/v{version:04}.rgis")
}

impl<F: Folder> Remote<F> {
    pub fn new(folder: F, author: impl Into<String>) -> Self {
        let author = author.into();
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.subsec_nanos());
        let owner = format!("{author} ({:x}{:x})", std::process::id(), nanos);
        Remote {
            folder,
            author,
            owner,
            lock_settle: Duration::from_millis(1500),
        }
    }

    pub fn folder(&self) -> &F {
        &self.folder
    }

    pub async fn meta(&self, name: &str) -> Result<Meta> {
        valid_name(name)?;
        let data = self
            .folder
            .get(&format!("{name}/{META}"))
            .await?
            .ok_or_else(|| Error::NotFound(name.to_string()))?;
        Ok(serde_json::from_slice(&data)?)
    }

    /// I progetti nella cartella: le sottocartelle che contengono un `project.json`.
    pub async fn list(&self) -> Result<Vec<(String, Meta)>> {
        let mut out = Vec::new();
        for name in self.folder.list("").await? {
            if let Ok(meta) = self.meta(&name).await {
                out.push((name, meta));
            }
        }
        Ok(out)
    }

    pub async fn version(&self, name: &str, version: u32) -> Result<Project> {
        let data = self
            .folder
            .get(&version_path(name, version))
            .await?
            .ok_or(Error::MissingVersion(version))?;
        Ok(Project::from_json(
            std::str::from_utf8(&data).map_err(|_| Error::MissingVersion(version))?,
        )?)
    }

    pub async fn latest(&self, name: &str) -> Result<(u32, Project)> {
        let v = self.meta(name).await?.latest();
        Ok((v, self.version(name, v).await?))
    }

    async fn write_version(
        &self,
        name: &str,
        meta: &mut Meta,
        project: &Project,
        info: VersionInfo,
    ) -> Result<()> {
        // Prima la versione, poi la cronologia che la rende visibile.
        self.folder
            .put(
                &version_path(name, info.version),
                project.to_json()?.into_bytes(),
            )
            .await?;
        meta.versions.push(info);
        self.folder
            .put(&format!("{name}/{META}"), serde_json::to_vec_pretty(meta)?)
            .await
    }

    /// Carica un progetto nuovo nella cartella (versione 1).
    pub async fn publish(&self, name: &str, project: &Project) -> Result<u32> {
        valid_name(name)?;
        project.validate()?;
        if self.folder.get(&format!("{name}/{META}")).await?.is_some() {
            return Err(Error::Exists(name.to_string()));
        }
        let total = project
            .maps
            .iter()
            .flat_map(|m| &m.layers)
            .map(|l| l.dataset.features.len())
            .sum();
        let mut meta = Meta {
            format: 1,
            title: project.name.clone(),
            versions: vec![],
        };
        let info = VersionInfo {
            version: 1,
            author: self.author.clone(),
            time: now(),
            added: total,
            updated: 0,
            deleted: 0,
            settings_changed: true,
        };
        self.write_version(name, &mut meta, project, info).await?;
        Ok(1)
    }

    async fn read_lock(&self, name: &str) -> Result<Option<Lock>> {
        Ok(match self.folder.get(&format!("{name}/{LOCK}")).await? {
            // Un lucchetto illeggibile (scritto a metà) vale come assente.
            Some(data) => serde_json::from_slice(&data).ok(),
            None => None,
        })
    }

    async fn acquire(&self, name: &str) -> Result<()> {
        if let Some(lock) = self.read_lock(name).await? {
            if lock.owner != self.owner && lock.since + LOCK_TTL_SECS > now() {
                return Err(Error::Locked {
                    owner: lock.owner,
                    since: lock.since,
                });
            }
        }
        let mine = Lock {
            owner: self.owner.clone(),
            since: now(),
        };
        self.folder
            .put(&format!("{name}/{LOCK}"), serde_json::to_vec(&mine)?)
            .await?;
        // Se un altro dispositivo l'ha scritto nello stesso momento, uno dei due lo vede.
        tokio::time::sleep(self.lock_settle).await;
        match self.read_lock(name).await? {
            Some(lock) if lock.owner == self.owner => Ok(()),
            Some(lock) => Err(Error::Locked {
                owner: lock.owner,
                since: lock.since,
            }),
            None => Err(Error::Locked {
                owner: "another device".into(),
                since: now(),
            }),
        }
    }

    async fn release(&self, name: &str) -> Result<()> {
        if let Some(lock) = self.read_lock(name).await? {
            if lock.owner == self.owner {
                self.folder.delete(&format!("{name}/{LOCK}")).await?;
            }
        }
        Ok(())
    }

    /// Sincronizza: `local` è stato modificato partendo da `base`, che è la versione
    /// `base_version` della cartella. Restituisce la versione da tenere come nuova base.
    pub async fn sync(
        &self,
        name: &str,
        base_version: u32,
        base: &Project,
        local: &Project,
    ) -> Result<SyncResult> {
        local.validate()?;
        let meta = self.meta(name).await?;
        if diff(base, local).is_empty() {
            // Niente da caricare: si scarica l'ultima versione, senza lucchetto.
            let latest = meta.latest();
            let project = if latest == base_version {
                base.clone()
            } else {
                self.version(name, latest).await?
            };
            return Ok(SyncResult {
                version: latest,
                project,
                conflicts: vec![],
                renumbered: vec![],
                created_version: false,
            });
        }
        self.acquire(name).await?;
        let result = self.sync_locked(name, base_version, base, local).await;
        let released = self.release(name).await;
        let result = result?;
        released?;
        Ok(result)
    }

    async fn sync_locked(
        &self,
        name: &str,
        base_version: u32,
        base: &Project,
        local: &Project,
    ) -> Result<SyncResult> {
        // Riletta dopo aver preso il lucchetto: qualcuno può aver scritto nel frattempo.
        let mut meta = self.meta(name).await?;
        let latest_version = meta.latest();
        if base_version == 0 || base_version > latest_version {
            return Err(Error::MissingVersion(base_version));
        }
        let latest = self.version(name, latest_version).await?;
        let outcome = merge(base, local, &latest);
        let applied = diff(&latest, &outcome.project);
        if applied.is_empty() {
            return Ok(SyncResult {
                version: latest_version,
                project: latest,
                conflicts: outcome.conflicts,
                renumbered: outcome.renumbered,
                created_version: false,
            });
        }
        let (added, updated, deleted) = applied.count();
        let version = latest_version + 1;
        let info = VersionInfo {
            version,
            author: self.author.clone(),
            time: now(),
            added,
            updated,
            deleted,
            settings_changed: applied.settings_changed,
        };
        self.write_version(name, &mut meta, &outcome.project, info)
            .await?;
        Ok(SyncResult {
            version,
            project: outcome.project,
            conflicts: outcome.conflicts,
            renumbered: outcome.renumbered,
            created_version: true,
        })
    }

    /// Foto e allegati: nomi unici, quindi si caricano prima della sincronizzazione e
    /// senza lucchetto.
    pub async fn put_file(&self, name: &str, rel: &str, data: Vec<u8>) -> Result<()> {
        valid_name(name)?;
        crate::check_path(rel)?;
        self.folder.put(&format!("{name}/files/{rel}"), data).await
    }

    pub async fn get_file(&self, name: &str, rel: &str) -> Result<Option<Vec<u8>>> {
        valid_name(name)?;
        crate::check_path(rel)?;
        self.folder.get(&format!("{name}/files/{rel}")).await
    }
}
