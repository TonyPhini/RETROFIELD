//! Il protocollo di sincronizzazione su una cartella condivisa.
//!
//! ```text
//! <cartella>/<progetto>/project.json          cronologia delle versioni (come il server)
//! <cartella>/<progetto>/versions/v0001.rgis   una copia completa per versione, mai modificata
//! <cartella>/<progetto>/files/...             foto e allegati (nomi unici, mai sovrascritti)
//! <cartella>/<progetto>/<dispositivo>.lock   chi sta scrivendo una versione nuova
//! ```
//!
//! Sincronizzare = partire dalla versione `base` scaricata, prendere il lucchetto,
//! fondere le modifiche locali sull'ultima versione, scrivere `vNNNN.rgis` e poi
//! `project.json`, lasciare il lucchetto. Chi legge segue solo `project.json`, quindi
//! una versione a metà (dispositivo spento durante la scrittura) non viene mai vista.
//!
//! Su Google Drive e su alcuni server WebDAV non c'è un modo atomico di creare un file, quindi
//! il lucchetto non può essere un file solo: chi ha la rete lenta sovrascriverebbe quello di un
//! altro dopo che l'altro l'ha già controllato. Ogni dispositivo scrive invece un biglietto
//! **suo** e *poi* guarda se ce ne sono altri: di due che arrivano insieme almeno uno vede
//! l'altro, per quanto lenta sia la rete, e si ritira. Chi lavora a lungo rinnova il biglietto.
//!
//! Resta il caso di un dispositivo creduto spento (biglietto scaduto, orologio sbagliato) che
//! riprende a scrivere. Per questo una versione non ne sovrascrive mai un'altra e `project.json`
//! si scrive solo se è ancora quello letto (`Folder::replace`); altrimenti si rifonde.

use std::time::Duration;

use rgis_core::merge::{Renumbered, RenumberedLayer};
use rgis_core::{diff, merge_with, Applied, Conflict, Project, Receipt, UsedIds};
use serde::{Deserialize, Serialize};

use crate::{
    folder::{Folder, Seen},
    now, Error, Result,
};

const META: &str = "project.json";
/// I biglietti stanno accanto a `project.json` e non in una cartella loro: su Google Drive due
/// dispositivi potrebbero crearne due con lo stesso nome e non vedersi. Così si vede anche
/// `retrofield.lock`, il lucchetto delle versioni fino alla 0.3.4.
const LOCK: &str = ".lock";
/// Un lucchetto più vecchio di così è di un dispositivo che si è interrotto: si ignora.
const LOCK_TTL_SECS: u64 = 120;
/// Quante volte si riprova se un altro dispositivo sta scrivendo, prima di dirlo all'utente.
const LOCK_ATTEMPTS: u32 = 5;
/// Quante volte si rifonde se `project.json` cambia mentre si scrive.
const WRITE_ATTEMPTS: u32 = 4;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct VersionInfo {
    pub version: u32,
    pub author: String,
    /// Secondi dal 1/1/1970 (UTC).
    pub time: u64,
    pub added: usize,
    pub updated: usize,
    pub deleted: usize,
    pub settings_changed: bool,
    /// L'invio che ha creato la versione (assente nelle versioni fatte fino alla 0.3.4).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sync: Option<Receipt>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Meta {
    pub format: u32,
    /// Il nome del progetto come lo mostra RustGIS.
    pub title: String,
    pub versions: Vec<VersionInfo>,
    #[serde(default, skip_serializing_if = "UsedIds::is_empty")]
    pub used_ids: UsedIds,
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
    pub renumbered_layers: Vec<RenumberedLayer>,
    /// Falso se non c'era niente da caricare: si è solo scaricata l'ultima versione.
    pub created_version: bool,
}

/// Che cosa si invia: `local` è stato modificato partendo da `base`.
pub struct Upload<'a> {
    pub base_version: u32,
    pub base: &'a Project,
    /// Vero se `base` è la versione `base_version` così com'è; falso se il telefono l'ha
    /// ricostruita dopo una sincronizzazione fatta mentre si continuava a misurare.
    pub base_is_version: bool,
    pub local: &'a Project,
    /// Un identificativo diverso per ogni invio: vedi [`Remote::applied`].
    pub id: Option<&'a str>,
}

/// I progetti in una cartella condivisa, visti da un utente su un dispositivo.
pub struct Remote<F: Folder> {
    folder: F,
    author: String,
    /// Identifica questo dispositivo nel lucchetto (due dispositivi dello stesso utente
    /// non devono scambiarsi il lucchetto).
    owner: String,
    /// Il nome del suo biglietto.
    ticket: String,
    /// Attesa tra la scrittura del biglietto e la ricerca degli altri: le cartelle cloud possono
    /// metterci un momento a elencare un file appena scritto.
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
        let ticket = format!("{:x}{:x}", std::process::id(), nanos);
        let owner = format!("{author} ({ticket})");
        Remote {
            folder,
            author,
            owner,
            ticket,
            lock_settle: Duration::from_millis(1500),
        }
    }

    pub fn folder(&self) -> &F {
        &self.folder
    }

    pub async fn meta(&self, name: &str) -> Result<Meta> {
        Ok(self.look_meta(name).await?.0)
    }

    async fn look_meta(&self, name: &str) -> Result<(Meta, Seen)> {
        valid_name(name)?;
        let seen = self
            .folder
            .look(&format!("{name}/{META}"))
            .await?
            .ok_or_else(|| Error::NotFound(name.to_string()))?;
        Ok((serde_json::from_slice(&seen.data)?, seen))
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

    /// Scrive la copia completa della versione `from`, o della prima libera dopo: un numero può
    /// essere già preso da un dispositivo che si è interrotto prima di aggiornare la cronologia.
    async fn create_version(&self, name: &str, from: u32, project: &Project) -> Result<u32> {
        let data = project.to_json()?.into_bytes();
        for version in from..from + 100 {
            if self
                .folder
                .create(&version_path(name, version), data.clone())
                .await?
            {
                return Ok(version);
            }
        }
        Err(Error::Exists(version_path(name, from)))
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
        let version = self.create_version(name, 1, project).await?;
        let mut used_ids = UsedIds::default();
        used_ids.note(project);
        let meta = Meta {
            format: 1,
            title: project.name.clone(),
            used_ids,
            versions: vec![VersionInfo {
                version,
                author: self.author.clone(),
                time: now(),
                added: total,
                updated: 0,
                deleted: 0,
                settings_changed: true,
                sync: None,
            }],
        };
        let created = self
            .folder
            .create(&format!("{name}/{META}"), serde_json::to_vec_pretty(&meta)?)
            .await?;
        if !created {
            // Un altro dispositivo ha pubblicato lo stesso nome nello stesso momento.
            self.folder.delete(&version_path(name, version)).await?;
            return Err(Error::Exists(name.to_string()));
        }
        Ok(version)
    }

    fn ticket_path(&self, name: &str) -> String {
        format!("{name}/{}{LOCK}", self.ticket)
    }

    async fn write_ticket(&self, name: &str) -> Result<()> {
        let mine = Lock {
            owner: self.owner.clone(),
            since: now(),
        };
        self.folder
            .put(&self.ticket_path(name), serde_json::to_vec(&mine)?)
            .await
    }

    /// Un altro dispositivo che sta scrivendo adesso, se c'è.
    async fn other_ticket(&self, name: &str) -> Result<Option<Lock>> {
        for file in self.folder.list(name).await? {
            let path = format!("{name}/{file}");
            if !file.ends_with(LOCK) || path == self.ticket_path(name) {
                continue;
            }
            let Some(data) = self.folder.get(&path).await? else {
                continue;
            };
            let Ok(lock) = serde_json::from_slice::<Lock>(&data) else {
                // Scritto a metà: di qualcuno che sta arrivando o che si è interrotto. Si toglie,
                // così non blocca per sempre, e per questa volta vale come presente.
                self.folder.delete(&path).await?;
                return Ok(Some(Lock {
                    owner: "another device".into(),
                    since: now(),
                }));
            };
            if lock.since + LOCK_TTL_SECS > now() {
                return Ok(Some(lock));
            }
            // Chi l'ha lasciato si è interrotto.
            self.folder.delete(&path).await?;
        }
        Ok(None)
    }

    async fn acquire(&self, name: &str) -> Result<()> {
        for attempt in 1.. {
            self.write_ticket(name).await?;
            tokio::time::sleep(self.lock_settle).await;
            let other = self.other_ticket(name).await;
            if let Ok(None) = other {
                return Ok(());
            }
            // Ci si ritira prima di aspettare, altrimenti due che si vedono a vicenda restano
            // fermi tutti e due.
            self.release(name).await?;
            if let Some(lock) = other? {
                if attempt >= LOCK_ATTEMPTS {
                    return Err(Error::Locked {
                        owner: lock.owner,
                        since: lock.since,
                    });
                }
            }
            tokio::time::sleep(self.pause(attempt)).await;
        }
        unreachable!("si esce dal ciclo con un risultato")
    }

    /// Attesa prima di riprovare, diversa da un dispositivo all'altro: due che si sono ritirati
    /// insieme non si ripresentano insieme.
    fn pause(&self, attempt: u32) -> Duration {
        let seed = self
            .ticket
            .bytes()
            .fold(attempt, |h, b| h.wrapping_mul(31).wrapping_add(b.into()));
        self.lock_settle.mul_f64(1.0 + f64::from(seed % 100) / 50.0)
    }

    async fn release(&self, name: &str) -> Result<()> {
        self.folder.delete(&self.ticket_path(name)).await
    }

    /// Rinnova il biglietto finché dura il lavoro: su una rete lenta caricare un progetto grande
    /// può richiedere più di `LOCK_TTL_SECS`.
    async fn keep_ticket(&self, name: &str) {
        loop {
            tokio::time::sleep(Duration::from_secs(LOCK_TTL_SECS / 4)).await;
            // Se non riesce si riprova al giro dopo: ci sono tre occasioni prima della scadenza.
            let _ = self.write_ticket(name).await;
        }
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
        self.upload(
            name,
            &Upload {
                base_version,
                base,
                base_is_version: true,
                local,
                id: None,
            },
        )
        .await
    }

    /// La ricevuta dell'invio `id`, se è arrivato: la risposta può essersi persa per strada.
    pub async fn applied(&self, name: &str, id: &str) -> Result<Option<Applied>> {
        Ok(self.meta(name).await?.versions.into_iter().find_map(|v| {
            let receipt = v.sync.filter(|r| r.id == id)?;
            Some(Applied {
                version: v.version,
                receipt,
            })
        }))
    }

    pub async fn upload(&self, name: &str, sent: &Upload<'_>) -> Result<SyncResult> {
        sent.local.validate()?;
        let meta = self.meta(name).await?;
        if diff(sent.base, sent.local).is_empty() {
            // Niente da caricare: si scarica l'ultima versione, senza lucchetto.
            let latest = meta.latest();
            let project = if latest == sent.base_version && sent.base_is_version {
                sent.base.clone()
            } else {
                self.version(name, latest).await?
            };
            return Ok(SyncResult {
                version: latest,
                project,
                conflicts: vec![],
                renumbered: vec![],
                renumbered_layers: vec![],
                created_version: false,
            });
        }
        self.acquire(name).await?;
        let result = tokio::select! {
            result = self.upload_locked(name, sent) => result,
            _ = self.keep_ticket(name) => unreachable!("non finisce mai"),
        };
        let released = self.release(name).await;
        let result = result?;
        released?;
        Ok(result)
    }

    async fn upload_locked(&self, name: &str, sent: &Upload<'_>) -> Result<SyncResult> {
        for _ in 0..WRITE_ATTEMPTS {
            // Riletta dopo aver preso il lucchetto: qualcuno può aver scritto nel frattempo.
            let (mut meta, seen) = self.look_meta(name).await?;
            let latest_version = meta.latest();
            if sent.base_version == 0 || sent.base_version > latest_version {
                return Err(Error::MissingVersion(sent.base_version));
            }
            let latest = self.version(name, latest_version).await?;
            for project in [sent.base, &latest] {
                meta.used_ids.note(project);
            }
            let outcome = merge_with(sent.base, sent.local, &latest, &meta.used_ids);
            let applied = diff(&latest, &outcome.project);
            if applied.is_empty() {
                return Ok(SyncResult {
                    version: latest_version,
                    project: latest,
                    conflicts: outcome.conflicts,
                    renumbered: outcome.renumbered,
                    renumbered_layers: outcome.renumbered_layers,
                    created_version: false,
                });
            }
            let (added, updated, deleted) = applied.count();
            // Prima la versione, poi la cronologia che la rende visibile.
            let version = self
                .create_version(name, latest_version + 1, &outcome.project)
                .await?;
            let info = VersionInfo {
                version,
                author: self.author.clone(),
                time: now(),
                added,
                updated,
                deleted,
                settings_changed: applied.settings_changed,
                sync: sent.id.map(|id| outcome.receipt(id)),
            };
            meta.used_ids.note(&outcome.project);
            meta.versions.push(info.clone());
            let written = self
                .folder
                .replace(
                    &format!("{name}/{META}"),
                    &seen,
                    serde_json::to_vec_pretty(&meta)?,
                )
                .await;
            // Con la rete che va e viene la scrittura può essere riuscita anche se la risposta
            // dice di no, o non è arrivata: conta quello che c'è nella cronologia.
            let done = match written {
                Ok(true) => true,
                _ => match self.meta(name).await {
                    Ok(meta) => meta.versions.contains(&info),
                    Err(e) => return Err(written.err().unwrap_or(e)),
                },
            };
            if done {
                return Ok(SyncResult {
                    version,
                    project: outcome.project,
                    conflicts: outcome.conflicts,
                    renumbered: outcome.renumbered,
                    renumbered_layers: outcome.renumbered_layers,
                    created_version: true,
                });
            }
            // Un altro ha scritto una versione mentre si caricava questa: si riparte dalla sua.
            self.folder.delete(&version_path(name, version)).await?;
            written?;
        }
        Err(Error::Locked {
            owner: "another device".into(),
            since: now(),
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
