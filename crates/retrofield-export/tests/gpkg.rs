//! GeoPackage: tabelle obbligatorie, geometrie rilette uguali, attributi e tipi. Con
//! `RETROFIELD_GPKG_OUT` il file resta lì (per controllarlo con ogrinfo o QGIS).

use rusqlite::Connection;
use retrofield_export::{gpkg_geometry, write_gpkg, Doc, Geom};

fn doc() -> Doc {
    serde_json::from_value(serde_json::json!({
        "epsg": 7792,
        "crs_name": "RDN2008 / UTM zone 33N",
        "layers": [
            {
                "name": "Survey points",
                "geometry": "Point",
                "fields": [
                    { "name": "name", "ty": "Text" },
                    { "name": "elevation", "ty": "Double" },
                    { "name": "use", "ty": "Boolean" },
                    { "name": "epochs", "ty": "Integer" }
                ],
                "features": [
                    { "id": 1, "geometry": { "Point": [300000.123, 4670000.456, 251.25] }, "values": ["P1", 251.25, true, 10] },
                    { "id": 2, "geometry": { "Point": [300010.0, 4670005.0, 250.5] }, "values": ["P2", "250,5", false, null] }
                ]
            },
            {
                "name": "Linework",
                "geometry": "Polyline",
                "fields": [{ "name": "code", "ty": "Text" }],
                "features": [
                    { "id": 1, "geometry": { "Lines": [[[300000.0, 4670000.0], [300010.0, 4670005.0], [300020.0, 4670000.0]]] }, "values": ["MU"] }
                ]
            },
            {
                "name": "UT – ricognizione",
                "geometry": "Polygon",
                "fields": [{ "name": "code", "ty": "Text" }, { "name": "geom", "ty": "Text" }],
                "features": [
                    { "id": 7, "geometry": { "Polygons": [[[[0.0, 0.0], [10.0, 0.0], [10.0, 10.0], [0.0, 0.0]]]] }, "values": ["2026-UT-001", "x"] },
                    { "id": 8, "geometry": null, "values": ["2026-UT-002", null] }
                ]
            },
            {
                "name": "Inventory",
                "geometry": "None",
                "fields": [{ "name": "find", "ty": "Text" }],
                "features": [{ "id": 1, "geometry": null, "values": ["coccio"] }]
            }
        ]
    }))
    .unwrap()
}

#[test]
fn geopackage_tables_and_values() {
    let dir = std::env::var("RETROFIELD_GPKG_OUT").map(std::path::PathBuf::from).unwrap_or_else(|_| std::env::temp_dir());
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join(format!("retrofield-test-{}.gpkg", std::process::id()));
    write_gpkg(&path, &doc()).unwrap();
    let db = Connection::open(&path).unwrap();
    let app: i64 = db.query_row("PRAGMA application_id", [], |r| r.get(0)).unwrap();
    assert_eq!(app, 0x4750_4B47);
    let n: i64 = db.query_row("SELECT count(*) FROM gpkg_contents", [], |r| r.get(0)).unwrap();
    assert_eq!(n, 4);
    let (t, z): (String, i64) = db
        .query_row("SELECT geometry_type_name, z FROM gpkg_geometry_columns WHERE table_name='Survey_points'", [], |r| Ok((r.get(0)?, r.get(1)?)))
        .unwrap();
    assert_eq!((t.as_str(), z), ("POINT", 1));
    let srs: String = db.query_row("SELECT organization FROM gpkg_spatial_ref_sys WHERE srs_id=7792", [], |r| r.get(0)).unwrap();
    assert_eq!(srs, "EPSG");

    // Attributi: testo, reale (anche dalla virgola), booleano, intero, null.
    let (name, h, used, ep): (String, f64, i64, Option<i64>) = db
        .query_row("SELECT name, elevation, use, epochs FROM Survey_points WHERE fid=2", [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
        .unwrap();
    assert_eq!((name.as_str(), h, used, ep), ("P2", 250.5, 0, None));
    // Un campo chiamato «geom» cambia nome, la tabella dal nome con spazi e trattino è valida.
    let code: String = db.query_row("SELECT geom_2 FROM \"UT___ricognizione\" WHERE fid=7", [], |r| r.get(0)).unwrap();
    assert_eq!(code, "x");
    let none: Option<Vec<u8>> = db.query_row("SELECT geom FROM \"UT___ricognizione\" WHERE fid=8", [], |r| r.get(0)).unwrap();
    assert!(none.is_none());

    // Geometria: intestazione GP, srs, inviluppo, poi WKB del punto 3D.
    let blob: Vec<u8> = db.query_row("SELECT geom FROM Survey_points WHERE fid=1", [], |r| r.get(0)).unwrap();
    assert_eq!(&blob[0..2], b"GP");
    assert_eq!(i32::from_le_bytes(blob[4..8].try_into().unwrap()), 7792);
    let w = &blob[40..];
    assert_eq!(w[0], 1);
    assert_eq!(u32::from_le_bytes(w[1..5].try_into().unwrap()), 1001);
    let x = f64::from_le_bytes(w[5..13].try_into().unwrap());
    let zz = f64::from_le_bytes(w[21..29].try_into().unwrap());
    assert_eq!((x, zz), (300000.123, 251.25));
    let bbox: (f64, f64) = db.query_row("SELECT min_x, max_y FROM gpkg_contents WHERE table_name='Linework'", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
    assert_eq!(bbox, (300000.0, 4670005.0));
    if std::env::var("RETROFIELD_GPKG_OUT").is_err() {
        std::fs::remove_file(&path).ok();
    }
}

/// Il documento preparato dall'app (scripts/check-export.ts lo scrive in `prova-gpkg.json`):
/// con `RETROFIELD_GPKG_DOC` si controlla che il formato JSON dell'app e quello di Rust coincidano.
#[test]
fn document_from_the_app() {
    let Ok(json) = std::env::var("RETROFIELD_GPKG_DOC") else { return };
    let doc: Doc = serde_json::from_slice(&std::fs::read(&json).unwrap()).unwrap();
    let out = std::path::Path::new(&json).with_extension("gpkg");
    write_gpkg(&out, &doc).unwrap();
}

#[test]
fn linestring_wkb_layout() {
    let g = Geom::Lines(vec![vec![vec![1.0, 2.0], vec![3.0, 4.0]]]);
    let b = gpkg_geometry(&g, 4326, false);
    let w = &b[40..];
    // MULTILINESTRING con una LINESTRING di due punti.
    assert_eq!(u32::from_le_bytes(w[1..5].try_into().unwrap()), 5);
    assert_eq!(u32::from_le_bytes(w[5..9].try_into().unwrap()), 1);
    assert_eq!(u32::from_le_bytes(w[10..14].try_into().unwrap()), 2);
    assert_eq!(u32::from_le_bytes(w[14..18].try_into().unwrap()), 2);
    assert_eq!(w.len(), 18 + 4 * 8);
}
