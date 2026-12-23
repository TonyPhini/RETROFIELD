//! Più telefoni che sincronizzano insieme su una cartella con la rete lenta. Il tempo è finto
//! (`start_paused`): i ritardi non si aspettano davvero.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use retrofield_sync::{Error, Folder, MemoryFolder, Remote, Result, Seen};
use rgis_core::{AttrValue, Feature, Project};
use serde_json::json;

/// Numeri a caso ripetibili (xorshift).
struct Dice(AtomicU64);

impl Dice {
    fn new(seed: u64) -> Self {
        Dice(AtomicU64::new(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1))
    }

    fn roll(&self, max: u64) -> u64 {
        let mut x = self.0.load(Ordering::Relaxed);
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0.store(x, Ordering::Relaxed);
        x % max
    }
}

/// La rete di un telefono: ogni operazione tarda a caso, in andata e in ritorno.
struct Slow {
    folder: Arc<MemoryFolder>,
    dice: Dice,
    /// Ritardo massimo di una richiesta, in millisecondi.
    max: u64,
    /// Il server sa scrivere «solo se non è cambiato» (WebDAV) oppure no (Google Drive).
    atomic: bool,
    /// La prossima scrittura di `project.json` riesce, ma la risposta si perde.
    lose_answer: AtomicBool,
}

impl Slow {
    async fn wait(&self) {
        // Una richiesta su quattro è molto più lenta delle altre.
        let max = if self.dice.roll(4) == 0 {
            self.max
        } else {
            self.max / 10 + 1
        };
        tokio::time::sleep(Duration::from_millis(self.dice.roll(max))).await;
    }

    fn answer<T>(&self, path: &str, value: T) -> Result<T> {
        if path.ends_with("project.json") && self.lose_answer.swap(false, Ordering::Relaxed) {
            return Err(std::io::Error::from(std::io::ErrorKind::TimedOut).into());
        }
        Ok(value)
    }
}

impl Folder for Slow {
    async fn get(&self, path: &str) -> Result<Option<Vec<u8>>> {
        self.wait().await;
        let r = self.folder.get(path).await;
        self.wait().await;
        r
    }

    async fn put(&self, path: &str, data: Vec<u8>) -> Result<()> {
        self.wait().await;
        self.folder.put(path, data).await?;
        self.wait().await;
        self.answer(path, ())
    }

    async fn delete(&self, path: &str) -> Result<()> {
        self.wait().await;
        self.folder.delete(path).await?;
        self.wait().await;
        Ok(())
    }

    async fn list(&self, dir: &str) -> Result<Vec<String>> {
        self.wait().await;
        let r = self.folder.list(dir).await;
        self.wait().await;
        r
    }

    async fn create(&self, path: &str, data: Vec<u8>) -> Result<bool> {
        self.wait().await;
        if !self.atomic {
            if self.folder.get(path).await?.is_some() {
                return Ok(false);
            }
            self.wait().await;
        }
        let r = self.folder.create(path, data).await?;
        self.wait().await;
        Ok(r)
    }

    async fn replace(&self, path: &str, seen: &Seen, data: Vec<u8>) -> Result<bool> {
        self.wait().await;
        let done = if self.atomic {
            self.folder.replace(path, seen, data).await?
        } else {
            if self.folder.get(path).await?.as_deref() != Some(&seen.data[..]) {
                return Ok(false);
            }
            self.wait().await;
            self.folder.put(path, data).await?;
            true
        };
        self.wait().await;
        self.answer(path, done)
    }
}

fn project() -> Project {
    Project::from_json(
        &json!({"format": 1, "name": "P", "maps": [{"name": "M", "layers": [{"id": 1, "name": "L",
            "dataset": {"name": "L", "geometry_type": "Point",
                "fields": [{"name": "nome", "ty": "Text", "alias": null}], "features": [], "source": null},
            "geometry_rev": 1}]}]})
        .to_string(),
    )
    .unwrap()
}

fn with_point(p: &Project, name: &str) -> Project {
    let mut p = p.clone();
    let features = &mut p.maps[0].layers[0].dataset.features;
    let id = features.iter().map(|f| f.id).max().unwrap_or(0) + 1;
    features.push(Feature {
        id,
        geometry: json!({"Point": {"x": 12.0, "y": 42.0}}),
        attrs: vec![AttrValue::text(name)],
        extra: Default::default(),
    });
    p
}

fn names(p: &Project) -> Vec<String> {
    let features = &p.maps[0].layers[0].dataset.features;
    features
        .iter()
        .map(|f| f.attrs[0].to_string().replace('"', ""))
        .collect()
}

/// `devices` telefoni sincronizzano insieme un punto ciascuno. Restituisce quanti ci sono
/// riusciti; un punto perso o doppio dopo un «sincronizzato» è un errore.
async fn race(seed: u64, devices: usize, max: u64, atomic: bool) -> usize {
    let folder = Arc::new(MemoryFolder::default());
    let base = project();
    Remote::new(folder.clone(), "ufficio")
        .publish("s", &base)
        .await
        .unwrap();
    let start = Dice::new(seed + 1000);
    let tasks: Vec<_> = (0..devices)
        .map(|i| {
            let (folder, base) = (folder.clone(), base.clone());
            let delay = Duration::from_millis(start.roll(max));
            tokio::spawn(async move {
                tokio::time::sleep(delay).await;
                let net = Slow {
                    folder,
                    dice: Dice::new(seed * 100 + i as u64),
                    max,
                    atomic,
                    lose_answer: AtomicBool::new(false),
                };
                let local = with_point(&base, &format!("di_{i}"));
                let remote = Remote::new(net, format!("telefono {i}"));
                remote.sync("s", 1, &base, &local).await
            })
        })
        .collect();
    let mut synced = Vec::new();
    for (i, task) in tasks.into_iter().enumerate() {
        match task.await.unwrap() {
            Ok(r) => {
                assert!(names(&r.project).contains(&format!("di_{i}")));
                synced.push(format!("di_{i}"));
            }
            // Detto all'utente: riproverà, il punto è ancora sul telefono.
            Err(Error::Locked { .. }) => {}
            Err(e) => panic!("seme {seed}: {e}"),
        }
    }
    let (_, last) = Remote::new(folder.clone(), "x").latest("s").await.unwrap();
    let mut found = names(&last);
    found.sort();
    assert_eq!(
        found, synced,
        "seme {seed}, {devices} telefoni, rete {max} ms, atomica {atomic}"
    );
    assert_eq!(
        folder.list("s").await.unwrap(),
        vec!["project.json", "versions"],
        "seme {seed}: lucchetti rimasti"
    );
    synced.len()
}

#[tokio::test(start_paused = true)]
async fn no_point_is_lost_however_slow_the_network() {
    let (mut synced, mut total) = (0, 0);
    for atomic in [true, false] {
        for max in [200, 3000, 20_000] {
            for seed in 0..150 {
                let devices = 2 + (seed % 3) as usize;
                synced += race(seed, devices, max, atomic).await;
                total += devices;
            }
        }
    }
    // Aspettare il proprio turno è normale, rinunciare spesso no.
    println!("riusciti al primo tentativo: {synced} su {total}");
    assert!(synced * 10 >= total * 7, "{synced} su {total}");
}

/// Il telefono ha scritto la versione, ma la risposta non è arrivata: il punto non deve
/// comparire due volte.
#[tokio::test(start_paused = true)]
async fn a_lost_answer_does_not_repeat_the_upload() {
    let folder = Arc::new(MemoryFolder::default());
    let base = project();
    Remote::new(folder.clone(), "ufficio")
        .publish("s", &base)
        .await
        .unwrap();
    for atomic in [true, false] {
        let net = Slow {
            folder: folder.clone(),
            dice: Dice::new(7),
            max: 500,
            atomic,
            lose_answer: AtomicBool::new(true),
        };
        let office = Remote::new(folder.clone(), "ufficio");
        let (v, base) = office.latest("s").await.unwrap();
        let name = format!("punto {atomic}");
        let r = Remote::new(net, "campo")
            .sync("s", v, &base, &with_point(&base, &name))
            .await
            .unwrap();
        assert!(r.created_version);
        assert_eq!(office.latest("s").await.unwrap(), (r.version, r.project));
    }
}

/// Un telefono creduto spento (biglietto scaduto) riprende a scrivere dopo che un altro ha già
/// fatto una versione: la rifonde invece di coprirla.
#[tokio::test(start_paused = true)]
async fn a_device_that_wakes_up_does_not_cover_the_others() {
    let folder = Arc::new(MemoryFolder::default());
    let base = project();
    Remote::new(folder.clone(), "ufficio")
        .publish("s", &base)
        .await
        .unwrap();
    /// Fra la lettura della cronologia e la scrittura, un altro telefono fa una versione.
    struct Asleep(Arc<MemoryFolder>, AtomicBool);
    impl Folder for Asleep {
        async fn get(&self, path: &str) -> Result<Option<Vec<u8>>> {
            self.0.get(path).await
        }
        async fn put(&self, path: &str, data: Vec<u8>) -> Result<()> {
            self.0.put(path, data).await
        }
        async fn delete(&self, path: &str) -> Result<()> {
            self.0.delete(path).await
        }
        async fn list(&self, dir: &str) -> Result<Vec<String>> {
            self.0.list(dir).await
        }
        async fn create(&self, path: &str, data: Vec<u8>) -> Result<bool> {
            if path.contains("versions") && !self.1.swap(true, Ordering::Relaxed) {
                for ticket in self.0.list("s").await? {
                    if ticket.ends_with(".lock") {
                        self.0.delete(&format!("s/{ticket}")).await?;
                    }
                }
                let other = Remote::new(self.0.clone(), "sveglio");
                let (v, base) = other.latest("s").await?;
                other
                    .sync("s", v, &base, &with_point(&base, "di_sveglio"))
                    .await?;
            }
            self.0.create(path, data).await
        }
        async fn replace(&self, path: &str, seen: &Seen, data: Vec<u8>) -> Result<bool> {
            self.0.replace(path, seen, data).await
        }
    }
    let remote = Remote::new(Asleep(folder.clone(), AtomicBool::new(false)), "assonnato");
    let r = remote
        .sync("s", 1, &base, &with_point(&base, "di_assonnato"))
        .await
        .unwrap();
    assert_eq!(names(&r.project), vec!["di_sveglio", "di_assonnato"]);
    let meta = remote.meta("s").await.unwrap();
    for v in &meta.versions {
        remote.version("s", v.version).await.unwrap();
    }
    let authors: Vec<_> = meta.versions.iter().map(|v| v.author.as_str()).collect();
    assert_eq!(authors, vec!["ufficio", "sveglio", "assonnato"]);
}
