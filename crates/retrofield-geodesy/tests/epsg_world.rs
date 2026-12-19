//! Il catalogo mondiale contro PROJ: per ogni sistema, il centro della sua area d'uso
//! calcolato da PROJ 9.8 (cs2cs) con la stessa definizione e gli stessi parametri di datum
//! (tests/epsg_reference.json, scritto da tools/make_epsg_catalog.py). Entro 1 mm, e andata e
//! ritorno entro 1e-8° (≈ 1 mm).

use retrofield_geodesy::{catalog, from_wgs84, to_wgs84};
use serde_json::Value;

#[test]
fn world_catalog_matches_proj_to_the_millimetre() {
    let reference: Value = serde_json::from_str(include_str!("epsg_reference.json")).unwrap();
    let reference = reference.as_object().unwrap();
    let (mut checked, mut failures, mut worst) = (0, Vec::new(), 0.0_f64);
    for s in catalog().systems.iter().filter(|s| !s.curated) {
        let Some(r) = reference.get(&s.code.to_string()) else {
            failures.push(format!("EPSG:{} senza valore di riferimento", s.code));
            continue;
        };
        let [lon, lat, ex, ey] = [0, 1, 2, 3].map(|i| r[i].as_f64().unwrap());
        let there = from_wgs84(s.code, lon, lat).unwrap();
        let d = (there.x - ex).hypot(there.y - ey);
        worst = worst.max(d);
        if d > 0.001 {
            failures.push(format!("EPSG:{} {}: scarto {d:.4} m", s.code, s.name));
        }
        let back = to_wgs84(s.code, there.x, there.y).unwrap();
        if (back.x - lon).abs() > 1e-8 || (back.y - lat).abs() > 1e-8 {
            failures.push(format!("EPSG:{} {}: andata e ritorno", s.code, s.name));
        }
        checked += 1;
    }
    assert!(checked > 3000, "solo {checked} sistemi");
    assert!(failures.is_empty(), "{}", failures.join("\n"));
    println!("{checked} sistemi, scarto massimo da PROJ {worst:.6} m");
}
