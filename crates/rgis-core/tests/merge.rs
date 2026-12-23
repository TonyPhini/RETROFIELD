use rgis_core::merge::ConflictKind;
use rgis_core::{diff, merge, merge_with, AttrValue, Project, UsedIds};
use serde_json::json;

/// Progetto minimo con la stessa struttura dei `.rgis` di RustGIS 0.2.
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
                    "visible": true,
                    "dataset": {
                        "name": "Siti",
                        "geometry_type": "Point",
                        "fields": [
                            {"name": "nome", "ty": "Text", "alias": null},
                            {"name": "quota", "ty": "Double", "alias": null}
                        ],
                        "features": [
                            {"id": 1, "geometry": {"Point": {"x": 13.41, "y": 42.07}}, "attrs": [{"Text": "Alba Fucens"}, {"Float": 950.0}]},
                            {"id": 2, "geometry": {"Point": {"x": 12.22, "y": 42.24}}, "attrs": [{"Text": "Sutri"}, "Null"]}
                        ],
                        "source": null
                    },
                    "renderer": {"Single": {"fill": [255, 210, 0, 255]}},
                    "geometry_rev": 2
                }],
                "basemap": "Paper",
                "next_layer_id": 2
            }],
            "offline_areas": []
        })
        .to_string(),
    )
    .unwrap()
}

fn layer(p: &mut Project) -> &mut rgis_core::Layer {
    &mut p.maps[0].layers[0]
}

fn attr(p: &Project, id: u64, field: &str) -> AttrValue {
    let ds = &p.maps[0].layers[0].dataset;
    ds.feature(id).unwrap().attrs[ds.field_index(field).unwrap()].clone()
}

fn add_point(p: &mut Project, id: u64, name: &str) {
    layer(p).dataset.features.push(rgis_core::Feature {
        id,
        geometry: json!({"Point": {"x": 13.0, "y": 42.0}}),
        attrs: vec![AttrValue::text(name), AttrValue::NULL],
        extra: Default::default(),
    });
}

#[test]
fn diff_sees_only_real_changes() {
    let base = project();
    let mut other = base.clone();
    assert!(diff(&base, &other).is_empty());

    layer(&mut other).dataset.features[1].attrs[1] = AttrValue::float(270.0);
    add_point(&mut other, 3, "Nepi");
    layer(&mut other).dataset.features.remove(0);
    let d = diff(&base, &other);
    assert_eq!(d.count(), (1, 1, 1));
    assert!(!d.settings_changed);
}

#[test]
fn edits_on_different_fields_are_both_kept() {
    let base = project();
    let mut ours = base.clone();
    let mut theirs = base.clone();
    layer(&mut ours).dataset.features[1].attrs[1] = AttrValue::float(291.0);
    layer(&mut theirs).dataset.features[1].attrs[0] = AttrValue::text("Sutri (Sutrium)");

    let out = merge(&base, &ours, &theirs);
    assert!(out.conflicts.is_empty());
    assert_eq!(attr(&out.project, 2, "quota"), AttrValue::float(291.0));
    assert_eq!(
        attr(&out.project, 2, "nome"),
        AttrValue::text("Sutri (Sutrium)")
    );
}

#[test]
fn same_field_conflict_keeps_remote_and_reports_local() {
    let base = project();
    let mut ours = base.clone();
    let mut theirs = base.clone();
    layer(&mut ours).dataset.features[0].attrs[0] = AttrValue::text("locale");
    layer(&mut theirs).dataset.features[0].attrs[0] = AttrValue::text("remoto");

    let out = merge(&base, &ours, &theirs);
    assert_eq!(attr(&out.project, 1, "nome"), AttrValue::text("remoto"));
    assert_eq!(out.conflicts.len(), 1);
    assert_eq!(out.conflicts[0].kind, ConflictKind::BothEdited);
    assert_eq!(
        out.conflicts[0].path,
        "maps[0].layers[id=1].features[id=1].nome"
    );
    assert_eq!(out.conflicts[0].ours, json!({"Text": "locale"}));
}

#[test]
fn two_surveyors_adding_the_same_id_get_both_points() {
    let base = project();
    let mut ours = base.clone();
    let mut theirs = base.clone();
    add_point(&mut ours, 3, "Nepi");
    add_point(&mut theirs, 3, "Falerii");

    let out = merge(&base, &ours, &theirs);
    let ds = &out.project.maps[0].layers[0].dataset;
    assert_eq!(ds.features.len(), 4);
    assert_eq!(attr(&out.project, 3, "nome"), AttrValue::text("Falerii"));
    assert_eq!(attr(&out.project, 4, "nome"), AttrValue::text("Nepi"));
    assert_eq!(out.renumbered.len(), 1);
    assert!(out.conflicts.is_empty());
}

#[test]
fn local_edit_survives_remote_delete() {
    let base = project();
    let mut ours = base.clone();
    let mut theirs = base.clone();
    layer(&mut ours).dataset.features[0].attrs[1] = AttrValue::float(1000.0);
    layer(&mut theirs).dataset.features.remove(0);

    let out = merge(&base, &ours, &theirs);
    assert_eq!(attr(&out.project, 1, "quota"), AttrValue::float(1000.0));
    assert_eq!(
        out.conflicts[0].kind,
        ConflictKind::EditedLocallyDeletedRemotely
    );
}

#[test]
fn local_delete_is_skipped_if_remote_edited() {
    let base = project();
    let mut ours = base.clone();
    let mut theirs = base.clone();
    layer(&mut ours).dataset.features.remove(0);
    layer(&mut theirs).dataset.features[0].attrs[1] = AttrValue::float(1000.0);

    let out = merge(&base, &ours, &theirs);
    assert_eq!(attr(&out.project, 1, "quota"), AttrValue::float(1000.0));
    assert_eq!(
        out.conflicts[0].kind,
        ConflictKind::DeletedLocallyEditedRemotely
    );
}

#[test]
fn field_added_in_office_while_editing_in_field() {
    let base = project();
    let mut ours = base.clone();
    let mut theirs = base.clone();
    // In ufficio si aggiunge il campo "periodo" in prima posizione.
    let ds = &mut layer(&mut theirs).dataset;
    ds.fields.insert(
        0,
        serde_json::from_value(json!({"name": "periodo", "ty": "Text", "alias": null})).unwrap(),
    );
    for f in &mut ds.features {
        f.attrs.insert(0, AttrValue::text("romano"));
    }
    // In campo si cambia la quota di Sutri.
    layer(&mut ours).dataset.features[1].attrs[1] = AttrValue::float(291.0);

    let out = merge(&base, &ours, &theirs);
    assert!(out.conflicts.is_empty(), "{:?}", out.conflicts);
    assert_eq!(attr(&out.project, 2, "quota"), AttrValue::float(291.0));
    assert_eq!(attr(&out.project, 2, "periodo"), AttrValue::text("romano"));
}

#[test]
fn settings_and_new_layers_merge_by_id() {
    let base = project();
    let mut ours = base.clone();
    let mut theirs = base.clone();
    // In campo: layer nuovo "Rilievo" con un punto.
    let mut rilievo = base.maps[0].layers[0].clone();
    rilievo.id = 2;
    rilievo.name = "Rilievo".into();
    rilievo.dataset.features.truncate(1);
    ours.maps[0].layers.insert(0, rilievo);
    // In ufficio: cambiata la simbologia di "Siti".
    layer(&mut theirs)
        .extra
        .insert("visible".into(), json!(false));

    let out = merge(&base, &ours, &theirs);
    assert!(out.conflicts.is_empty(), "{:?}", out.conflicts);
    let layers = &out.project.maps[0].layers;
    assert_eq!(layers.iter().map(|l| l.id).collect::<Vec<_>>(), vec![2, 1]);
    assert_eq!(layers[0].dataset.features.len(), 1);
    assert_eq!(layers[1].extra["visible"], json!(false));
    assert_eq!(layers[1].dataset.features.len(), 2);
}

#[test]
fn geometry_rev_grows_when_geometry_changes() {
    let base = project();
    let mut ours = base.clone();
    add_point(&mut ours, 3, "Nepi");
    let out = merge(&base, &ours, &base);
    assert_eq!(out.project.maps[0].layers[0].geometry_rev(), 3);

    let unchanged = merge(&base, &base, &base);
    assert_eq!(unchanged.project, base);
}

/// Un progetto passato da JavaScript perde i decimali `.0`: non deve sembrare modificato.
#[test]
fn javascript_number_round_trip_is_not_a_change() {
    let base = project();
    let text = base
        .to_json()
        .unwrap()
        .replace("950.0", "950")
        .replace("13.0", "13");
    let mut from_js = Project::from_json(&text).unwrap();
    assert!(diff(&base, &from_js).is_empty());

    add_point(&mut from_js, 3, "Nepi");
    let out = merge(&base, &from_js, &base);
    assert_eq!(diff(&base, &out.project).count(), (1, 0, 0));
    assert!(!diff(&base, &out.project).settings_changed);
}

/// Due elementi con lo stesso id nello stesso layer: il confronto ne vedrebbe uno solo.
#[test]
fn duplicate_ids_are_rejected_before_sync() {
    let mut p = project();
    assert!(p.validate().is_ok());
    add_point(&mut p, 2, "Doppione di Sutri");
    let err = p.validate().unwrap_err().to_string();
    assert!(err.contains("Siti") && err.contains("id 2"), "{err}");
}

/// Le linee automatiche uniscono i punti in ordine di id: se uno solo dei punti nuovi cambiasse
/// numero, il muro passerebbe prima dal terzo punto.
#[test]
fn new_points_keep_their_order_when_renumbered() {
    let base = project();
    let (mut ours, mut theirs) = (base.clone(), base.clone());
    for (id, name) in [(3, "M1"), (4, "M2"), (5, "M3")] {
        add_point(&mut ours, id, name);
    }
    add_point(&mut theirs, 3, "T1");
    let out = merge(&base, &ours, &theirs);
    let mut mine: Vec<(u64, String)> = out.project.maps[0].layers[0]
        .dataset
        .features
        .iter()
        .map(|f| (f.id, f.attrs[0].to_string().replace('"', "")))
        .filter(|(_, name)| name.starts_with('M'))
        .collect();
    mine.sort();
    let names: Vec<&str> = mine.iter().map(|(_, n)| n.as_str()).collect();
    assert_eq!(names, vec!["M1", "M2", "M3"], "{mine:?}");
}

/// Due rilevatori senza rete aggiungono ognuno un layer: stesso id, layer diversi.
#[test]
fn two_new_layers_with_the_same_id_stay_two() {
    let base = project();
    let with_layer = |name: &str, geometry: &str, point: &str| {
        let mut p = base.clone();
        let mut l = p.maps[0].layers[0].clone();
        l.id = 2;
        l.name = name.into();
        l.dataset.geometry_type = geometry.into();
        l.dataset.features.truncate(1);
        l.dataset.features[0].attrs[0] = AttrValue::text(point);
        p.maps[0].layers.insert(0, l);
        p.maps[0].extra.insert("next_layer_id".into(), 3.into());
        p
    };
    let ours = with_layer("Tombe", "Point", "T1");
    let theirs = with_layer("Sondaggi", "Point", "S1");
    let out = merge(&base, &ours, &theirs);
    assert!(out.conflicts.is_empty(), "{:?}", out.conflicts);
    let mut layers: Vec<(u64, &str, String)> = out.project.maps[0]
        .layers
        .iter()
        .map(|l| {
            (
                l.id,
                &l.name[..],
                l.dataset.features[0].attrs[0].to_string(),
            )
        })
        .collect();
    layers.sort();
    assert_eq!(
        layers,
        vec![
            (1, "Siti", "\"Alba Fucens\"".into()),
            (2, "Sondaggi", "\"S1\"".into()),
            (3, "Tombe", "\"T1\"".into())
        ]
    );
    let moved = &out.renumbered_layers[0];
    assert_eq!((moved.old_id, moved.new_id), (2, 3));
    assert_eq!(out.project.maps[0].extra["next_layer_id"], 4);

    // Lo stesso layer aggiunto da tutti e due (l'app crea «Linework» da sola) resta uno.
    let out = merge(
        &base,
        &with_layer("Linework", "Polyline", "A"),
        &with_layer("Linework", "Polyline", "B"),
    );
    assert!(out.renumbered_layers.is_empty());
    assert_eq!(out.project.maps[0].layers.len(), 2);
    let l = out.project.layer(0, 2).unwrap();
    assert_eq!(l.dataset.features.len(), 2, "gli elementi di tutti e due");

    // Stesso nome ma un campo in più da una parte: un layer solo, con il campo e il suo valore.
    let mut ours = with_layer("Tombe", "Point", "T1");
    let ds = &mut ours.maps[0].layers[0].dataset;
    let mut depth = ds.fields[1].clone();
    depth.name = "profondita".into();
    ds.fields.push(depth);
    ds.features[0].attrs.push(AttrValue::float(1.5));
    let out = merge(&base, &ours, &with_layer("Tombe", "Point", "T2"));
    let ds = &out.project.layer(0, 2).unwrap().dataset;
    let i = ds.field_index("profondita").expect("il campo in più");
    let mut rows: Vec<(String, String)> = ds
        .features
        .iter()
        .map(|f| (f.attrs[0].to_string(), f.attrs[i].to_string()))
        .collect();
    rows.sort();
    assert_eq!(rows.len(), 2);
    assert!(
        rows[0].0.contains("T1") && rows[0].1.contains("1.5"),
        "{rows:?}"
    );
}

/// Il punto 2 è stato cancellato e la cancellazione è già sincronizzata: chi scarica il progetto
/// adesso non lo vede e ne riuserebbe il numero, ma un collega ha ancora il vecchio 2 e lo cambia.
#[test]
fn a_deleted_number_is_not_used_again() {
    let v1 = project();
    let mut v2 = v1.clone();
    layer(&mut v2).dataset.features.retain(|f| f.id != 2);
    let mut used = UsedIds::default();
    used.note(&v1);
    used.note(&v2);

    let mut new = v2.clone();
    add_point(&mut new, 2, "Nuovo");
    let v3 = merge_with(&v2, &new, &v2, &used);
    assert_eq!(attr(&v3.project, 3, "nome"), AttrValue::text("Nuovo"));

    let mut colleague = v1.clone();
    layer(&mut colleague).dataset.features[1].attrs[1] = AttrValue::float(291.0);
    let v4 = merge_with(&v1, &colleague, &v3.project, &used).project;
    assert_eq!(attr(&v4, 3, "quota"), AttrValue::NULL);
    assert_eq!(attr(&v4, 2, "quota"), AttrValue::float(291.0));
}

/// In ufficio si aggiunge un campo al layer, in campo un altro: restano tutti e due, con i valori.
#[test]
fn two_new_fields_are_both_kept_with_their_values() {
    let base = project();
    let with_field = |name: &str, value: f64| {
        let mut p = base.clone();
        let ds = &mut layer(&mut p).dataset;
        let mut field = ds.fields[1].clone();
        field.name = name.into();
        ds.fields.push(field);
        for f in &mut ds.features {
            f.attrs.push(AttrValue::float(value));
        }
        p
    };
    let (ours, theirs) = (with_field("profondita", 1.5), with_field("larghezza", 0.8));
    let out = merge(&base, &ours, &theirs);
    assert!(out.conflicts.is_empty(), "{:?}", out.conflicts);
    for id in [1, 2] {
        assert_eq!(attr(&out.project, id, "profondita"), AttrValue::float(1.5));
        assert_eq!(attr(&out.project, id, "larghezza"), AttrValue::float(0.8));
    }

    // Lo stesso campo aggiunto da tutti e due è uno solo; un campo tolto da una parte resta tolto.
    let mut ours = with_field("profondita", 1.5);
    let ds = &mut layer(&mut ours).dataset;
    ds.fields.remove(1);
    ds.features.iter_mut().for_each(|f| drop(f.attrs.remove(1)));
    let out = merge(&base, &ours, &with_field("profondita", 1.5));
    let names: Vec<&str> = (out.project.maps[0].layers[0].dataset.fields.iter())
        .map(|f| &f.name[..])
        .collect();
    assert_eq!(names, ["nome", "profondita"]);
    assert_eq!(attr(&out.project, 1, "profondita"), AttrValue::float(1.5));
}

/// Un campo tolto in ufficio mentre in campo ci si scrive: il valore finisce fra i conflitti.
#[test]
fn a_value_written_in_a_removed_field_is_reported() {
    let base = project();
    let mut ours = base.clone();
    // Un valore cambiato, uno scritto dov'era vuoto, un punto nuovo.
    layer(&mut ours).dataset.features[0].attrs[1] = AttrValue::float(951.0);
    layer(&mut ours).dataset.features[1].attrs[1] = AttrValue::float(291.0);
    add_point(&mut ours, 3, "Nuovo");
    layer(&mut ours).dataset.features[2].attrs[1] = AttrValue::float(12.0);
    let mut theirs = base.clone();
    let ds = &mut layer(&mut theirs).dataset;
    ds.fields.remove(1);
    ds.features.iter_mut().for_each(|f| drop(f.attrs.remove(1)));
    let out = merge(&base, &ours, &theirs);
    assert_eq!(out.project.maps[0].layers[0].dataset.fields.len(), 1);
    let found: Vec<String> = (out.conflicts.iter())
        .map(|c| format!("{} {}", c.path, c.ours))
        .collect();
    assert_eq!(found.len(), 3, "{found:?}");
    for (id, value) in [(1, "951"), (2, "291"), (3, "12")] {
        let path = format!("features[id={id}].quota");
        assert!(
            found.iter().any(|c| c.contains(&path) && c.contains(value)),
            "{found:?}"
        );
    }
}
