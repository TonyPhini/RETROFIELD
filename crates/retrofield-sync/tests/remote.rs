use std::sync::Arc;
use std::time::Duration;

use retrofield_sync::{Error, Folder, LocalFolder, MemoryFolder, Remote, Upload};
use rgis_core::{AttrValue, Feature, Project};
use serde_json::json;

fn project() -> Project {
    Project::from_json(
        &json!({
            "format": 1,
            "name": "Prova",
            "maps": [{
                "name": "Mappa",
                "layers": [{
                    "id": 1,
                    "name": "Siti",
                    "dataset": {
                        "name": "Siti",
                        "geometry_type": "Point",
                        "fields": [{"name": "nome", "ty": "Text", "alias": null}],
                        "features": [
                            {"id": 1, "geometry": {"Point": {"x": 13.41, "y": 42.07}}, "attrs": [{"Text": "Alba Fucens"}]}
                        ],
                        "source": null
                    },
                    "geometry_rev": 1
                }]
            }]
        })
        .to_string(),
    )
    .unwrap()
}

fn add_point(p: &mut Project, id: u64, name: &str) {
    p.maps[0].layers[0].dataset.features.push(Feature {
        id,
        geometry: json!({"Point": {"x": 12.0, "y": 42.0}}),
        attrs: vec![AttrValue::text(name)],
        extra: Default::default(),
    });
}

fn names(p: &Project) -> Vec<String> {
    p.maps[0].layers[0]
        .dataset
        .features
        .iter()
        .map(|f| f.attrs[0].to_string())
        .collect()
}

fn device<F: Folder>(folder: F, who: &str) -> Remote<F> {
    let mut r = Remote::new(folder, who);
    r.lock_settle = Duration::ZERO;
    r
}

#[tokio::test]
async fn publish_list_and_download() {
    let remote = device(MemoryFolder::default(), "ufficio");
    assert_eq!(remote.publish("prova", &project()).await.unwrap(), 1);
    assert!(matches!(
        remote.publish("prova", &project()).await,
        Err(Error::Exists(_))
    ));

    let list = remote.list().await.unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].0, "prova");
    assert_eq!(list[0].1.title, "Prova");
    assert_eq!(list[0].1.versions[0].added, 1);

    let (v, p) = remote.latest("prova").await.unwrap();
    assert_eq!((v, p), (1, project()));
}

#[tokio::test]
async fn two_surveyors_from_the_same_version() {
    let folder = Arc::new(MemoryFolder::default());
    let marco = device(folder.clone(), "marco");
    let giulia = device(folder.clone(), "giulia");
    marco.publish("prova", &project()).await.unwrap();
    let (_, base) = marco.latest("prova").await.unwrap();

    let mut a = base.clone();
    add_point(&mut a, 2, "Pozzo A");
    let ra = marco.sync("prova", 1, &base, &a).await.unwrap();
    assert_eq!((ra.version, ra.created_version), (2, true));

    // Giulia parte ancora dalla versione 1 e aggiunge un punto con lo stesso id.
    let mut b = base.clone();
    add_point(&mut b, 2, "Pozzo B");
    let rb = giulia.sync("prova", 1, &base, &b).await.unwrap();
    assert_eq!(rb.version, 3);
    assert_eq!(rb.renumbered.len(), 1);
    assert_eq!(
        names(&rb.project),
        vec!["\"Alba Fucens\"", "\"Pozzo A\"", "\"Pozzo B\""]
    );

    let meta = marco.meta("prova").await.unwrap();
    let authors: Vec<_> = meta.versions.iter().map(|v| v.author.as_str()).collect();
    assert_eq!(authors, vec!["marco", "marco", "giulia"]);
    // Nessun lucchetto rimasto.
    assert_eq!(
        folder.list("prova").await.unwrap(),
        vec!["project.json", "versions"]
    );
}

#[tokio::test]
async fn nothing_to_upload_just_downloads() {
    let folder = Arc::new(MemoryFolder::default());
    let ufficio = device(folder.clone(), "ufficio");
    let campo = device(folder.clone(), "campo");
    ufficio.publish("prova", &project()).await.unwrap();
    let base = project();

    let mut office = base.clone();
    add_point(&mut office, 2, "Dall'ufficio");
    ufficio.sync("prova", 1, &base, &office).await.unwrap();

    let r = campo.sync("prova", 1, &base, &base).await.unwrap();
    assert_eq!((r.version, r.created_version), (2, false));
    assert_eq!(names(&r.project).len(), 2);
    assert_eq!(campo.meta("prova").await.unwrap().versions.len(), 2);
}

#[tokio::test]
async fn a_fresh_lock_blocks_a_stale_one_does_not() {
    let folder = Arc::new(MemoryFolder::default());
    let campo = device(folder.clone(), "campo");
    campo.publish("prova", &project()).await.unwrap();
    let base = project();
    let mut local = base.clone();
    add_point(&mut local, 2, "Nuovo");

    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs();
    let lock = |since: u64| {
        serde_json::to_vec(&json!({"owner": "marco (altro telefono)", "since": since})).unwrap()
    };

    folder
        .put("prova/retrofield.lock", lock(now))
        .await
        .unwrap();
    match campo.sync("prova", 1, &base, &local).await {
        Err(Error::Locked { owner, .. }) => assert!(owner.starts_with("marco")),
        other => panic!("atteso Locked, ottenuto {other:?}"),
    }
    assert_eq!(campo.meta("prova").await.unwrap().latest(), 1);

    // Lucchetto di un dispositivo che si è spento a metà, 10 minuti fa: si ignora.
    folder
        .put("prova/retrofield.lock", lock(now - 600))
        .await
        .unwrap();
    let r = campo.sync("prova", 1, &base, &local).await.unwrap();
    assert_eq!(r.version, 2);
}

#[tokio::test]
async fn an_interrupted_version_is_never_seen() {
    let folder = Arc::new(MemoryFolder::default());
    let campo = device(folder.clone(), "campo");
    campo.publish("prova", &project()).await.unwrap();
    // Un dispositivo ha scritto v0002 ma si è spento prima di aggiornare project.json.
    folder
        .put("prova/versions/v0002.rgis", b"{ scritto a met".to_vec())
        .await
        .unwrap();

    let (v, _) = campo.latest("prova").await.unwrap();
    assert_eq!(v, 1);
    let base = project();
    let mut local = base.clone();
    add_point(&mut local, 2, "Nuovo");
    let r = campo.sync("prova", 1, &base, &local).await.unwrap();
    // Il numero di quella a metà non si riusa: chi l'ha scritta potrebbe non essere spento.
    assert_eq!(r.version, 3);
    assert_eq!(campo.latest("prova").await.unwrap(), (3, r.project));
}

#[tokio::test]
async fn local_folder_with_photos() {
    let dir = std::env::temp_dir().join(format!("retrofield-sync-test-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let campo = device(LocalFolder::new(&dir), "campo");
    campo
        .publish("Strisciate storiche", &project())
        .await
        .unwrap();
    campo
        .put_file("Strisciate storiche", "foto/1_123.jpg", b"jpeg".to_vec())
        .await
        .unwrap();

    assert!(dir.join("Strisciate storiche/project.json").exists());
    assert!(dir.join("Strisciate storiche/versions/v0001.rgis").exists());
    assert_eq!(
        campo
            .get_file("Strisciate storiche", "foto/1_123.jpg")
            .await
            .unwrap()
            .unwrap(),
        b"jpeg"
    );
    assert_eq!(campo.list().await.unwrap().len(), 1);
    assert!(matches!(
        campo
            .put_file("Strisciate storiche", "../fuori.txt", vec![])
            .await,
        Err(Error::InvalidPath(_))
    ));
    std::fs::remove_dir_all(&dir).unwrap();
}

/// Come sul server: la ricevuta dice che cosa è già arrivato e con quale numero.
#[tokio::test]
async fn a_receipt_tells_what_has_already_arrived() {
    let folder = Arc::new(MemoryFolder::default());
    let base = project();
    let bruno = device(folder.clone(), "bruno");
    bruno.publish("prova", &base).await.unwrap();
    let mut b = base.clone();
    add_point(&mut b, 2, "di Bruno");
    bruno.sync("prova", 1, &base, &b).await.unwrap();

    let anna = device(folder.clone(), "anna");
    let mut a = base.clone();
    add_point(&mut a, 2, "di Anna");
    let sent = |base_version, base, base_is_version, local, id| Upload {
        base_version,
        base,
        base_is_version,
        local,
        id: Some(id),
    };
    anna.upload("prova", &sent(1, &base, true, &a, "a1"))
        .await
        .unwrap();
    let receipt = anna.applied("prova", "a1").await.unwrap().unwrap();
    let moved = &receipt.receipt.renumbered[0];
    assert_eq!((receipt.version, moved.old_id, moved.new_id), (3, 2, 3));
    assert_eq!(anna.applied("prova", "a9").await.unwrap(), None);

    // La base ricostruita non è la versione 3: non contiene il punto di Bruno.
    let mut mine = base.clone();
    add_point(&mut mine, 3, "di Anna");
    let r = anna
        .upload("prova", &sent(3, &mine, false, &mine, "a2"))
        .await
        .unwrap();
    assert_eq!(
        names(&r.project),
        vec!["\"Alba Fucens\"", "\"di Bruno\"", "\"di Anna\""]
    );
}
