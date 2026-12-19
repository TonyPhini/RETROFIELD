//! Confronto con i valori di riferimento calcolati da pyproj/PROJ 9.8 sui codici EPSG ufficiali
//! (tests/reference.json): 20 punti in tutta Italia, isole comprese, per ogni sistema.

use retrofield_geodesy::{from_wgs84, to_wgs84};
use serde_json::Value;

#[test]
fn matches_epsg_reference_values_to_the_millimetre() {
    let reference: Value = serde_json::from_str(include_str!("reference.json")).unwrap();
    let mut worst = 0.0_f64;
    let mut failures = Vec::new();
    for (place, data) in reference["points"].as_object().unwrap() {
        let lon = data["lonlat"][0].as_f64().unwrap();
        let lat = data["lonlat"][1].as_f64().unwrap();
        for (code, expected) in data["expected"].as_object().unwrap() {
            let code: u32 = code.parse().unwrap();
            let (ex, ey) = (expected[0].as_f64().unwrap(), expected[1].as_f64().unwrap());
            let got = from_wgs84(code, lon, lat).unwrap();
            let d = (got.x - ex).hypot(got.y - ey);
            worst = worst.max(d);
            if d > 0.001 {
                failures.push(format!(
                    "{place} EPSG:{code}: scarto {d:.4} m ({:?})",
                    got.region
                ));
            }
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
    println!("scarto massimo dai valori EPSG: {:.6} m", worst);
}

#[test]
fn round_trip_returns_to_the_same_point() {
    let reference: Value = serde_json::from_str(include_str!("reference.json")).unwrap();
    for (place, data) in reference["points"].as_object().unwrap() {
        let lon = data["lonlat"][0].as_f64().unwrap();
        let lat = data["lonlat"][1].as_f64().unwrap();
        for code in data["expected"].as_object().unwrap().keys() {
            let code: u32 = code.parse().unwrap();
            let there = from_wgs84(code, lon, lat).unwrap();
            let back = to_wgs84(code, there.x, there.y).unwrap();
            // 1e-8 gradi ≈ 1 mm
            assert!(
                (back.x - lon).abs() < 1e-8 && (back.y - lat).abs() < 1e-8,
                "{place} EPSG:{code}: andata e ritorno {:?} invece di ({lon}, {lat})",
                (back.x, back.y)
            );
            assert_eq!(
                back.region, there.region,
                "{place} EPSG:{code}: regione diversa al ritorno"
            );
        }
    }
}
