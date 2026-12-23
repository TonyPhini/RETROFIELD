//! Archivio su disco dei progetti e delle loro versioni.
//!
//! ```text
//! <dati>/projects/<nome>/meta.json      cronologia delle versioni
//! <dati>/projects/<nome>/v0001.rgis     una copia completa per versione
//! <dati>/projects/<nome>/files/...      foto e allegati (non versionati: nomi unici)
//! ```

use std::path::{Component, Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{bail, Context, Result};
use rgis_core::{diff, merge_with, Applied, Conflict, Project, Receipt, UsedIds};
use serde::{Deserialize, Serialize};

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
    /// L'invio che ha creato la versione (assente nelle versioni fatte fino alla 0.3.4).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sync: Option<Receipt>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Meta {
    pub versions: Vec<VersionInfo>,
    #[serde(default, skip_serializing_if = "UsedIds::is_empty")]
    pub used_ids: UsedIds,
}

impl Meta {
    pub fn latest(&self) -> u32 {
        self.versions.last().map_or(0, |v| v.version)
    }
}

#[derive(Debug, Serialize)]
pub struct ProjectSummary {
    pub name: String,
    pub title: String,
    pub version: u32,
    pub updated: u64,
}

#[derive(Debug, Serialize)]
pub struct FileEntry {
    pub path: String,
    pub size: u64,
}

#[derive(Debug, Serialize)]
pub struct SyncResult {
    pub version: u32,
    pub project: Project,
    pub conflicts: Vec<Conflict>,
    pub renumbered: Vec<rgis_core::merge::Renumbered>,
    pub renumbered_layers: Vec<rgis_core::merge::RenumberedLayer>,
    /// Falso se le modifiche locali erano vuote: nessuna versione nuova.
    pub created_version: bool,
    /// Lo stesso ricevuto con l'invio: dice all'app che questo server dà le ricevute e accetta
    /// una base ricostruita.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sync_id: Option<String>,
}

/// Quello che accompagna un invio, dalle app dopo la 0.3.4.
#[derive(Default)]
pub struct Sent<'a> {
    /// Un identificativo diverso per ogni invio.
    pub id: Option<&'a str>,
    /// La base, se il telefono l'ha ricostruita; altrimenti è la versione conservata qui.
    pub base: Option<&'a Project>,
}

pub struct Store {
    root: PathBuf,
}

/// Nomi di progetto: lettere, cifre, `-`, `_`, `.` e spazi; niente percorsi.
pub fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 100
        && !name.starts_with('.')
        && name
            .chars()
            .all(|c| c.is_alphanumeric() || matches!(c, '-' | '_' | '.' | ' '))
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

impl Store {
    pub fn open(root: impl Into<PathBuf>) -> Result<Self> {
        let root = root.into();
        std::fs::create_dir_all(root.join("projects"))?;
        Ok(Store { root })
    }

    fn dir(&self, name: &str) -> Result<PathBuf> {
        if !valid_name(name) {
            bail!("invalid project name: {name:?}");
        }
        Ok(self.root.join("projects").join(name))
    }

    fn version_path(dir: &Path, version: u32) -> PathBuf {
        dir.join(format!("v{version:04}.rgis"))
    }

    pub fn meta(&self, name: &str) -> Result<Meta> {
        let path = self.dir(name)?.join("meta.json");
        let text = std::fs::read_to_string(&path)
            .with_context(|| format!("project {name:?} not found"))?;
        Ok(serde_json::from_str(&text)?)
    }

    pub fn exists(&self, name: &str) -> bool {
        self.dir(name).is_ok_and(|d| d.join("meta.json").exists())
    }

    pub fn list(&self) -> Result<Vec<ProjectSummary>> {
        let mut out = Vec::new();
        for entry in std::fs::read_dir(self.root.join("projects"))? {
            let name = entry?.file_name().to_string_lossy().into_owned();
            let Ok(meta) = self.meta(&name) else { continue };
            let Some(last) = meta.versions.last() else {
                continue;
            };
            let title = self
                .version(&name, last.version)
                .map(|p| p.name)
                .unwrap_or_else(|_| name.clone());
            out.push(ProjectSummary {
                name,
                title,
                version: last.version,
                updated: last.time,
            });
        }
        out.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(out)
    }

    pub fn version(&self, name: &str, version: u32) -> Result<Project> {
        let path = Self::version_path(&self.dir(name)?, version);
        Project::load(&path).with_context(|| format!("versione {version} di {name:?}"))
    }

    pub fn latest(&self, name: &str) -> Result<(u32, Project)> {
        let v = self.meta(name)?.latest();
        Ok((v, self.version(name, v)?))
    }

    fn write_version(
        &self,
        name: &str,
        meta: &mut Meta,
        project: &Project,
        info: VersionInfo,
    ) -> Result<()> {
        let dir = self.dir(name)?;
        std::fs::create_dir_all(&dir)?;
        project.save(Self::version_path(&dir, info.version))?;
        meta.versions.push(info);
        meta.used_ids.note(project);
        let tmp = dir.join("meta.json.tmp");
        std::fs::write(&tmp, serde_json::to_vec_pretty(meta)?)?;
        std::fs::rename(tmp, dir.join("meta.json"))?;
        Ok(())
    }

    /// Carica un progetto nuovo (versione 1).
    pub fn create(&self, name: &str, project: &Project, author: &str) -> Result<u32> {
        project.validate()?;
        if self.exists(name) {
            bail!("project {name:?} already exists");
        }
        let total: usize = project
            .maps
            .iter()
            .flat_map(|m| &m.layers)
            .map(|l| l.dataset.features.len())
            .sum();
        let mut meta = Meta::default();
        self.write_version(
            name,
            &mut meta,
            project,
            VersionInfo {
                version: 1,
                author: author.into(),
                time: now(),
                added: total,
                updated: 0,
                deleted: 0,
                settings_changed: true,
                sync: None,
            },
        )?;
        Ok(1)
    }

    /// La ricevuta dell'invio `id`, se è arrivato: la risposta può essersi persa per strada.
    pub fn applied(&self, name: &str, id: &str) -> Result<Option<Applied>> {
        Ok(self.meta(name)?.versions.into_iter().find_map(|v| {
            let receipt = v.sync.filter(|r| r.id == id)?;
            Some(Applied {
                version: v.version,
                receipt,
            })
        }))
    }

    /// Sincronizzazione: `local` è stato modificato partendo dalla versione `base`.
    /// Le modifiche vengono fuse sull'ultima versione e, se ce ne sono, salvate come
    /// versione nuova. Il chiamante deve serializzare le chiamate per lo stesso progetto.
    pub fn sync(
        &self,
        name: &str,
        base_version: u32,
        local: &Project,
        author: &str,
        sent: Sent<'_>,
    ) -> Result<SyncResult> {
        local.validate()?;
        let mut meta = self.meta(name)?;
        let latest_version = meta.latest();
        if base_version == 0 || base_version > latest_version {
            bail!("base version {base_version} not found (latest: {latest_version})");
        }
        let base = match sent.base {
            Some(base) => base.clone(),
            None => self.version(name, base_version)?,
        };
        let sync_id = sent.id.map(String::from);
        let latest = self.version(name, latest_version)?;

        let local_changes = diff(&base, local);
        if local_changes.is_empty() {
            return Ok(SyncResult {
                version: latest_version,
                project: latest,
                conflicts: vec![],
                renumbered: vec![],
                renumbered_layers: vec![],
                created_version: false,
                sync_id,
            });
        }

        meta.used_ids.note(&base);
        meta.used_ids.note(&latest);
        let outcome = merge_with(&base, local, &latest, &meta.used_ids);
        let applied = diff(&latest, &outcome.project);
        if applied.is_empty() {
            // Le modifiche locali c'erano già tutte (o hanno perso tutti i conflitti).
            return Ok(SyncResult {
                version: latest_version,
                project: latest,
                conflicts: outcome.conflicts,
                renumbered: outcome.renumbered,
                renumbered_layers: outcome.renumbered_layers,
                created_version: false,
                sync_id,
            });
        }
        let (added, updated, deleted) = applied.count();
        let version = latest_version + 1;
        self.write_version(
            name,
            &mut meta,
            &outcome.project,
            VersionInfo {
                version,
                author: author.into(),
                time: now(),
                added,
                updated,
                deleted,
                settings_changed: applied.settings_changed,
                sync: sent.id.map(|id| outcome.receipt(id)),
            },
        )?;
        Ok(SyncResult {
            version,
            project: outcome.project,
            conflicts: outcome.conflicts,
            renumbered: outcome.renumbered,
            renumbered_layers: outcome.renumbered_layers,
            created_version: true,
            sync_id,
        })
    }

    /// Percorso di un allegato; rifiuta `..`, percorsi assoluti e nomi nascosti.
    pub fn file_path(&self, name: &str, rel: &str) -> Result<PathBuf> {
        let rel_path = Path::new(rel);
        let ok = !rel.is_empty()
            && rel_path.components().all(|c| match c {
                Component::Normal(s) => !s.to_string_lossy().starts_with('.'),
                _ => false,
            });
        if !ok {
            bail!("invalid file path: {rel:?}");
        }
        Ok(self.dir(name)?.join("files").join(rel_path))
    }

    /// Elenca tutti i file allegati (foto, report, ecc.) salvati per un progetto.
    pub fn list_files(&self, name: &str) -> Result<Vec<FileEntry>> {
        let base = self.dir(name)?.join("files");
        if !base.exists() {
            return Ok(vec![]);
        }
        let mut out = Vec::new();
        fn walk(root: &Path, dir: &Path, out: &mut Vec<FileEntry>) -> Result<()> {
            for entry in std::fs::read_dir(dir)? {
                let entry = entry?;
                let path = entry.path();
                let meta = entry.metadata()?;
                if meta.is_dir() {
                    walk(root, &path, out)?;
                } else if meta.is_file() {
                    if let Ok(rel) = path.strip_prefix(root) {
                        out.push(FileEntry {
                            path: rel.to_string_lossy().replace('\\', "/"),
                            size: meta.len(),
                        });
                    }
                }
            }
            Ok(())
        }
        walk(&base, &base, &mut out)?;
        out.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(out)
    }

    /// Differenze strutturate tra due versioni dello stesso progetto (per la dashboard web).
    pub fn diff_versions(&self, name: &str, v1: u32, v2: u32) -> Result<serde_json::Value> {
        let a = self.version(name, v1)?;
        let b = self.version(name, v2)?;
        let cs = diff(&a, &b);
        let (added, updated, deleted) = cs.count();
        let changes: Vec<serde_json::Value> = cs
            .changes
            .iter()
            .map(|c| serde_json::json!(format!("{c:?}")))
            .collect();
        Ok(serde_json::json!({
            "from": v1,
            "to": v2,
            "added": added,
            "updated": updated,
            "deleted": deleted,
            "settings_changed": cs.settings_changed,
            "changes": changes,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rgis_core::merge::ConflictKind;
    use rgis_core::{AttrValue, Feature};
    use serde_json::json;
    use std::sync::atomic::{AtomicU32, Ordering};

    /// Un archivio nuovo in una cartella temporanea tutta sua.
    fn store() -> (Store, PathBuf) {
        static N: AtomicU32 = AtomicU32::new(0);
        let dir = std::env::temp_dir().join(format!(
            "retrofield-server-test-{}-{}",
            std::process::id(),
            N.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        (Store::open(&dir).unwrap(), dir)
    }

    /// Progetto minimo come i `.rgis` di RustGIS: un layer di punti con due elementi.
    fn project() -> Project {
        Project::from_json(
            &json!({
                "format": 1,
                "name": "Scavo prova",
                "maps": [{
                    "name": "Mappa",
                    "layers": [{
                        "id": 1,
                        "name": "Punti",
                        "visible": true,
                        "dataset": {
                            "name": "Punti",
                            "geometry_type": "Point",
                            "fields": [
                                {"name": "name", "ty": "Text", "alias": null},
                                {"name": "note", "ty": "Text", "alias": null}
                            ],
                            "features": [
                                {"id": 1, "geometry": {"Point": {"x": 13.41, "y": 42.07}}, "attrs": [{"Text": "P1"}, "Null"]},
                                {"id": 2, "geometry": {"Point": {"x": 13.42, "y": 42.08}}, "attrs": [{"Text": "P2"}, "Null"]}
                            ],
                            "source": null
                        }
                    }],
                    "next_layer_id": 2
                }]
            })
            .to_string(),
        )
        .unwrap()
    }

    fn add(p: &mut Project, id: u64, name: &str) {
        p.maps[0].layers[0].dataset.features.push(Feature {
            id,
            geometry: json!({"Point": {"x": 13.0, "y": 42.0}}),
            attrs: vec![AttrValue::text(name), AttrValue::NULL],
            extra: Default::default(),
        });
    }

    fn names(p: &Project) -> Vec<String> {
        p.maps[0].layers[0]
            .dataset
            .features
            .iter()
            .map(|f| {
                serde_json::to_value(&f.attrs[0]).unwrap()["Text"]
                    .as_str()
                    .unwrap_or("")
                    .to_string()
            })
            .collect()
    }

    #[test]
    fn create_list_and_reject_duplicates() {
        let (s, dir) = store();
        assert_eq!(s.create("scavo", &project(), "tony").unwrap(), 1);
        assert!(s.exists("scavo"));
        let list = s.list().unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(
            (list[0].title.as_str(), list[0].version),
            ("Scavo prova", 1)
        );
        assert!(
            s.create("scavo", &project(), "tony").is_err(),
            "same name twice"
        );
        assert_eq!(s.meta("scavo").unwrap().versions[0].author, "tony");
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn names_and_file_paths_cannot_escape_the_data_folder() {
        let (s, dir) = store();
        for bad in ["", "../x", "a/b", ".hidden", "x\\y"] {
            assert!(!valid_name(bad), "{bad:?} accepted as a project name");
        }
        assert!(valid_name("Scavo 2026_v.1"));
        s.create("scavo", &project(), "tony").unwrap();
        for bad in [
            "",
            "../meta.json",
            "/etc/passwd",
            "foto/../../x",
            ".git/config",
            "foto/.nascosto",
        ] {
            assert!(
                s.file_path("scavo", bad).is_err(),
                "{bad:?} accepted as a file path"
            );
        }
        let ok = s.file_path("scavo", "foto/1_123.jpg").unwrap();
        assert!(ok.starts_with(dir.join("projects").join("scavo").join("files")));
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn sync_without_changes_makes_no_version() {
        let (s, dir) = store();
        s.create("scavo", &project(), "tony").unwrap();
        let r = s
            .sync("scavo", 1, &project(), "tony", Sent::default())
            .unwrap();
        assert!(!r.created_version);
        assert_eq!(r.version, 1);
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn two_surveyors_adding_the_same_id_both_keep_their_point() {
        let (s, dir) = store();
        s.create("scavo", &project(), "tony").unwrap();
        // Tutti e due partono dalla versione 1 e aggiungono un punto con id 3.
        let mut a = project();
        add(&mut a, 3, "A3");
        let mut b = project();
        add(&mut b, 3, "B3");
        let ra = s.sync("scavo", 1, &a, "anna", Sent::default()).unwrap();
        assert_eq!((ra.version, ra.created_version), (2, true));
        let rb = s.sync("scavo", 1, &b, "bruno", Sent::default()).unwrap();
        assert_eq!(rb.version, 3);
        assert_eq!(rb.renumbered.len(), 1, "B's point renumbered");
        let mut got = names(&rb.project);
        got.sort();
        assert_eq!(got, ["A3", "B3", "P1", "P2"]);
        // Lo stesso invio ripetuto (risposta persa per strada) non duplica nulla.
        let again = s.sync("scavo", 1, &a, "anna", Sent::default()).unwrap();
        assert!(!again.created_version);
        assert_eq!(names(&s.latest("scavo").unwrap().1).len(), 4);
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn same_field_edited_twice_keeps_the_server_value_and_reports_it() {
        let (s, dir) = store();
        s.create("scavo", &project(), "tony").unwrap();
        let mut a = project();
        a.maps[0].layers[0].dataset.features[0].attrs[1] = AttrValue::text("muro");
        let mut b = project();
        b.maps[0].layers[0].dataset.features[0].attrs[1] = AttrValue::text("crollo");
        s.sync("scavo", 1, &a, "anna", Sent::default()).unwrap();
        let rb = s.sync("scavo", 1, &b, "bruno", Sent::default()).unwrap();
        assert_eq!(rb.conflicts.len(), 1);
        assert_eq!(rb.conflicts[0].kind, ConflictKind::BothEdited);
        let note = serde_json::to_value(&rb.project.maps[0].layers[0].dataset.features[0].attrs[1])
            .unwrap();
        assert_eq!(note["Text"], "muro", "the first value sent is kept");
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn unknown_base_version_is_refused() {
        let (s, dir) = store();
        s.create("scavo", &project(), "tony").unwrap();
        assert!(s
            .sync("scavo", 0, &project(), "tony", Sent::default())
            .is_err());
        assert!(s
            .sync("scavo", 9, &project(), "tony", Sent::default())
            .is_err());
        assert!(s
            .sync("missing", 1, &project(), "tony", Sent::default())
            .is_err());
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn list_files_and_diff_versions_work() {
        let (s, dir) = store();
        s.create("scavo", &project(), "tony").unwrap();
        let mut p2 = project();
        add(&mut p2, 3, "P3");
        let r = s.sync("scavo", 1, &p2, "tony", Sent::default()).unwrap();
        assert_eq!(r.version, 2);

        let diff_val = s.diff_versions("scavo", 1, 2).unwrap();
        assert_eq!(diff_val["from"], 1);
        assert_eq!(diff_val["to"], 2);
        assert_eq!(diff_val["added"], 1);
        assert_eq!(diff_val["updated"], 0);
        assert_eq!(diff_val["deleted"], 0);

        let fp = s.file_path("scavo", "foto/1_test.jpg").unwrap();
        std::fs::create_dir_all(fp.parent().unwrap()).unwrap();
        std::fs::write(&fp, b"jpegbytes").unwrap();
        let files = s.list_files("scavo").unwrap();
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].path, "foto/1_test.jpg");
        assert_eq!(files[0].size, 9);
        std::fs::remove_dir_all(dir).ok();
    }

    /// La risposta si perde, intanto un collega aggiunge un punto e il telefono riprova: con la
    /// ricevuta sa che cosa è già arrivato e con quale numero, e invia solo il resto.
    #[test]
    fn a_lost_answer_does_not_double_the_points() {
        let (s, dir) = store();
        let with_point = |p: &Project, id, name: &str| {
            let mut p = p.clone();
            add(&mut p, id, name);
            p
        };
        s.create("scavo", &project(), "tony").unwrap();
        let colleague = with_point(&project(), 3, "di Bruno");
        s.sync("scavo", 1, &colleague, "bruno", Sent::default())
            .unwrap();

        let mine = with_point(&project(), 3, "di Anna");
        let id = Sent {
            id: Some("a1"),
            base: None,
        };
        // Questa risposta non arriva mai al telefono.
        let lost = s.sync("scavo", 1, &mine, "anna", id).unwrap();
        s.sync(
            "scavo",
            lost.version,
            &with_point(&lost.project, 5, "ancora Bruno"),
            "bruno",
            Sent::default(),
        )
        .unwrap();

        let receipt = s.applied("scavo", "a1").unwrap().unwrap();
        assert_eq!(receipt.version, lost.version);
        let moved = &receipt.receipt.renumbered[0];
        assert_eq!((moved.old_id, moved.new_id), (3, 4));
        assert_eq!(s.applied("scavo", "mai arrivato").unwrap(), None);

        // Il telefono rimette a posto i numeri e invia il punto misurato dopo.
        let base = with_point(&project(), 4, "di Anna");
        let local = with_point(&base, 5, "nuovo di Anna");
        let sent = Sent {
            id: Some("a2"),
            base: Some(&base),
        };
        let r = s
            .sync("scavo", receipt.version, &local, "anna", sent)
            .unwrap();
        assert!(r.conflicts.is_empty(), "{:?}", r.conflicts);
        assert_eq!(r.sync_id.as_deref(), Some("a2"));
        assert_eq!(
            names(&r.project)[2..],
            ["di Bruno", "di Anna", "ancora Bruno", "nuovo di Anna"]
        );
        let _ = std::fs::remove_dir_all(dir);
    }
}
