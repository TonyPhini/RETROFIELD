//! Epoca (ITRF2020 → ETRF2000) e geoide EGM2008 confrontati con pyproj/PROJ
//! (tests/reference_epoch.json, generato con EPSG:10586 e la griglia us_nga_egm08_25).

use retrofield_geodesy::{geoid_undulation, itrf_to_etrf2000};
use serde_json::Value;

fn reference() -> Value {
    serde_json::from_str(include_str!("reference_epoch.json")).unwrap()
}

#[test]
fn itrf_to_etrf2000_matches_proj() {
    for (place, d) in reference()["points"].as_object().unwrap() {
        let (lon, lat, h) = (
            d["lonlat"][0].as_f64().unwrap(),
            d["lonlat"][1].as_f64().unwrap(),
            d["h"].as_f64().unwrap(),
        );
        for (epoch, e) in d["etrf2000"].as_object().unwrap() {
            let (x, y, z) = itrf_to_etrf2000(lon, lat, h, epoch.parse().unwrap());
            let dx = (x - e[0].as_f64().unwrap()) * 111_320.0 * lat.to_radians().cos();
            let dy = (y - e[1].as_f64().unwrap()) * 110_540.0;
            let dz = z - e[2].as_f64().unwrap();
            assert!(
                dx.hypot(dy) < 1e-4 && dz.abs() < 1e-4,
                "{place} {epoch}: scarto {dx:.5} {dy:.5} {dz:.5} m"
            );
        }
    }
}

#[test]
fn geoid_matches_proj() {
    let mut worst = 0.0_f64;
    for (place, d) in reference()["points"].as_object().unwrap() {
        let (lon, lat) = (
            d["lonlat"][0].as_f64().unwrap(),
            d["lonlat"][1].as_f64().unwrap(),
        );
        let n =
            geoid_undulation(lon, lat).unwrap_or_else(|| panic!("{place}: fuori dalla griglia"));
        let d = (n - d["geoid_N"].as_f64().unwrap()).abs();
        worst = worst.max(d);
        assert!(d < 0.002, "{place}: N {n:.4} m, scarto {d:.4} m");
    }
    println!("geoide: scarto massimo {:.4} m", worst);
    assert!(geoid_undulation(2.35, 48.85).is_none()); // Parigi: fuori dalla griglia
}
