//! `retrofield cloud …`: sincronizzazione con una cartella cloud dal terminale.
//!
//! `clone` crea una cartella di lavoro con il progetto da aprire in RustGIS; `sync` la
//! sincronizza. È anche il modo di usare la cartella cloud da desktop, finché non c'è il
//! plugin per RustGIS.
//!
//! ```text
//! <lavoro>/<nome>.rgis              la copia da aprire e modificare in RustGIS
//! <lavoro>/foto/…                    foto nuove da caricare
//! <lavoro>/.retrofield/stato.json     cartella, progetto e versione di partenza
//! <lavoro>/.retrofield/base.rgis      la versione di partenza (serve al merge)
//! <lavoro>/.retrofield/conflitti.json i conflitti da rivedere
//! ```

use std::path::{Path, PathBuf};

use anyhow::{bail, Context, Result};
use rgis_core::Project;
use retrofield_sync::{AnyFolder, GoogleDrive, LocalFolder, Remote, WebDav};
use serde_json::{json, Value};

pub const USAGE: &str = "  retrofield cloud list <cartella>
  retrofield cloud publish <cartella> <progetto.rgis> <nome>
  retrofield cloud versions <cartella> <nome>
  retrofield cloud clone <cartella> <nome> <cartella di lavoro>
  retrofield cloud sync <cartella di lavoro>

<cartella>:
  /percorso/sul/disco             anche una cartella di Google Drive, iCloud o Nextcloud per desktop
  webdav:https://…/remote.php/dav/files/<utente>/RETROFIELD
                                  con RETROFIELD_WEBDAV_USER e RETROFIELD_WEBDAV_PASSWORD
  gdrive:<id della cartella>      con RETROFIELD_GDRIVE_TOKEN (access token OAuth)
Autore delle versioni: RETROFIELD_USER (altrimenti l'utente del Mac).";

fn env(name: &str) -> Result<String> {
    std::env::var(name).with_context(|| format!("manca la variabile d'ambiente {name}"))
}

fn open_folder(spec: &str) -> Result<AnyFolder> {
    Ok(if let Some(url) = spec.strip_prefix("webdav:") {
        AnyFolder::WebDav(WebDav::new(
            url,
            env("RETROFIELD_WEBDAV_USER")?,
            env("RETROFIELD_WEBDAV_PASSWORD")?,
        )?)
    } else if let Some(id) = spec.strip_prefix("gdrive:") {
        AnyFolder::GoogleDrive(GoogleDrive::new(env("RETROFIELD_GDRIVE_TOKEN")?, id))
    } else {
        AnyFolder::Local(LocalFolder::new(spec.strip_prefix("dir:").unwrap_or(spec)))
    })
}

fn remote(spec: &str) -> Result<Remote<AnyFolder>> {
    let author = std::env::var("RETROFIELD_USER")
        .or_else(|_| std::env::var("USER"))
        .unwrap_or_else(|_| "anonimo".into());
    Ok(Remote::new(open_folder(spec)?, author))
}

fn date(secs: u64) -> String {
    // Data UTC senza dipendenze: giorni dal 1970 → anno/mese/giorno (algoritmo civile).
    let days = (secs / 86_400) as i64;
    let (h, m) = ((secs % 86_400) / 3600, (secs % 3600) / 60);
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let mo = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(mo <= 2);
    format!("{d:02}/{mo:02}/{y} {h:02}:{m:02} UTC")
}

pub async fn run(args: &[&str]) -> Result<()> {
    match args {
        ["list", spec] => {
            for (name, meta) in remote(spec)?.list().await? {
                let last = meta.versions.last();
                println!(
                    "{name}  «{}»  versione {}{}",
                    meta.title,
                    meta.latest(),
                    last.map(|v| format!(" · {} · {}", v.author, date(v.time)))
                        .unwrap_or_default()
                );
            }
        }
        ["publish", spec, file, name] => {
            let project = Project::load(file).with_context(|| format!("apertura di {file}"))?;
            remote(spec)?.publish(name, &project).await?;
            println!("pubblicato «{}» come {name}, versione 1", project.name);
        }
        ["versions", spec, name] => {
            for v in remote(spec)?.meta(name).await?.versions {
                println!(
                    "v{}  {}  {}  +{} ~{} -{}{}",
                    v.version,
                    date(v.time),
                    v.author,
                    v.added,
                    v.updated,
                    v.deleted,
                    if v.settings_changed {
                        "  impostazioni"
                    } else {
                        ""
                    }
                );
            }
        }
        ["clone", spec, name, dir] => clone(spec, name, Path::new(dir)).await?,
        ["sync", dir] => sync(Path::new(dir)).await?,
        _ => bail!("uso:\n{USAGE}"),
    }
    Ok(())
}

struct Workdir {
    dir: PathBuf,
}

impl Workdir {
    fn meta(&self, file: &str) -> PathBuf {
        self.dir.join(".retrofield").join(file)
    }

    fn state(&self) -> Result<Value> {
        let text = std::fs::read_to_string(self.meta("stato.json")).with_context(|| {
            format!(
                "{} non è una cartella di lavoro di RETROFIELD",
                self.dir.display()
            )
        })?;
        Ok(serde_json::from_str(&text)?)
    }

    fn local_file(&self, name: &str) -> PathBuf {
        let safe: String = name
            .chars()
            .map(|c| {
                if c.is_alphanumeric() || " -_.".contains(c) {
                    c
                } else {
                    '_'
                }
            })
            .collect();
        self.dir.join(format!("{safe}.rgis"))
    }

    fn save(&self, spec: &str, name: &str, version: u32, project: &Project) -> Result<()> {
        std::fs::create_dir_all(self.meta(""))?;
        project.save(self.meta("base.rgis"))?;
        project.save(self.local_file(name))?;
        let state = json!({ "cartella": spec, "progetto": name, "versione": version });
        std::fs::write(self.meta("stato.json"), serde_json::to_vec_pretty(&state)?)?;
        Ok(())
    }
}

async fn clone(spec: &str, name: &str, dir: &Path) -> Result<()> {
    let work = Workdir {
        dir: dir.to_path_buf(),
    };
    if work.meta("stato.json").exists() {
        bail!(
            "{} contiene già un progetto: usa `retrofield cloud sync`",
            dir.display()
        );
    }
    let (version, project) = remote(spec)?.latest(name).await?;
    work.save(spec, name, version, &project)?;
    println!(
        "scaricato «{}», versione {version}: apri {} in RustGIS",
        project.name,
        work.local_file(name).display()
    );
    Ok(())
}

/// Foto nella cartella `foto/` non ancora caricate (l'elenco dei caricati è in `.retrofield`).
fn new_photos(work: &Workdir) -> Result<(Vec<String>, Vec<String>)> {
    let uploaded: Vec<String> = std::fs::read_to_string(work.meta("foto_caricate.json"))
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default();
    let mut new = Vec::new();
    let root = work.dir.join("foto");
    let mut stack = vec![root.clone()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let file_name = entry.file_name().to_string_lossy().into_owned();
            if file_name.starts_with('.') {
                continue;
            }
            if path.is_dir() {
                stack.push(path);
            } else if let Ok(rel) = path.strip_prefix(&work.dir) {
                let rel = rel.to_string_lossy().replace('\\', "/");
                if !uploaded.contains(&rel) {
                    new.push(rel);
                }
            }
        }
    }
    new.sort();
    Ok((uploaded, new))
}

async fn sync(dir: &Path) -> Result<()> {
    let work = Workdir {
        dir: dir.to_path_buf(),
    };
    let state = work.state()?;
    let (Some(spec), Some(name), Some(version)) = (
        state["cartella"].as_str(),
        state["progetto"].as_str(),
        state["versione"].as_u64(),
    ) else {
        bail!("stato.json incompleto in {}", work.meta("").display());
    };
    let remote = remote(spec)?;
    let base = Project::load(work.meta("base.rgis"))?;
    let local_path = work.local_file(name);
    let local = Project::load(&local_path)
        .with_context(|| format!("apertura di {}", local_path.display()))?;

    let (mut uploaded, photos) = new_photos(&work)?;
    for rel in &photos {
        remote
            .put_file(name, rel, std::fs::read(work.dir.join(rel))?)
            .await
            .with_context(|| format!("caricamento di {rel}"))?;
        uploaded.push(rel.clone());
        std::fs::write(
            work.meta("foto_caricate.json"),
            serde_json::to_vec_pretty(&uploaded)?,
        )?;
    }

    let result = remote.sync(name, version as u32, &base, &local).await?;
    work.save(spec, name, result.version, &result.project)?;

    if !photos.is_empty() {
        println!("{} foto caricate", photos.len());
    }
    for r in &result.renumbered {
        println!(
            "elemento {} del layer {} rinumerato in {}",
            r.old_id, r.layer, r.new_id
        );
    }
    if !result.conflicts.is_empty() {
        let path = work.meta("conflitti.json");
        let mut all: Vec<Value> = std::fs::read_to_string(&path)
            .ok()
            .and_then(|t| serde_json::from_str(&t).ok())
            .unwrap_or_default();
        for c in &result.conflicts {
            println!(
                "conflitto su {}: tuo {} · tenuto {}",
                c.path, c.ours, c.theirs
            );
            let mut v = serde_json::to_value(c)?;
            v["versione"] = json!(result.version);
            all.push(v);
        }
        std::fs::write(&path, serde_json::to_vec_pretty(&all)?)?;
        println!("conflitti salvati in {}", path.display());
    }
    println!(
        "{}: versione {} · {}",
        name,
        result.version,
        if result.created_version {
            "modifiche caricate"
        } else {
            "niente da caricare, aggiornato"
        }
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::date;

    #[test]
    fn formats_utc_dates() {
        assert_eq!(date(0), "01/01/1970 00:00 UTC");
        assert_eq!(date(1_792_656_350), "22/10/2026 08:05 UTC");
    }
}
