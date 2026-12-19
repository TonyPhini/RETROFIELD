//! Geoidi caricabili contro PROJ: lo stesso ritaglio di EGM2008 in GTX e in ISG (gradi decimali
//! e gradi-primi-secondi); valori di riferimento da PROJ (vgridshift sul file GTX), scritti da
//! tools/make_geoid_fixtures.py.

use retrofield_geodesy::{builtin_geoid, geoid_undulation, GeoidGrid};
use serde_json::Value;

fn reference() -> Vec<[f64; 3]> {
    let v: Value = serde_json::from_str(include_str!("data/geoid_reference.json")).unwrap();
    v.as_array()
        .unwrap()
        .iter()
        .map(|p| [0, 1, 2].map(|i| p[i].as_f64().unwrap()))
        .collect()
}

fn check(grid: &GeoidGrid, tol: f64) {
    for [lon, lat, n] in reference() {
        let got = grid
            .undulation(lon, lat)
            .unwrap_or_else(|| panic!("{lon} {lat}: fuori dalla griglia"));
        assert!(
            (got - n).abs() < tol,
            "{} a ({lon}, {lat}): {got} invece di {n}",
            grid.name
        );
    }
}

#[test]
fn gtx_matches_proj() {
    let g = GeoidGrid::from_gtx("sample", include_bytes!("data/egm2008_sample.gtx")).unwrap();
    assert_eq!((g.cols, g.rows), (49, 49));
    check(&g, 1e-5);
    assert_eq!(g.undulation(11.9, 42.0), None);
    assert_eq!(g.undulation(12.5, 43.1), None);
}

#[test]
fn isg_matches_proj_in_degrees_and_dms() {
    let deg = GeoidGrid::from_isg("deg", include_str!("data/egm2008_sample.isg")).unwrap();
    let dms = GeoidGrid::from_isg("dms", include_str!("data/egm2008_sample_dms.isg")).unwrap();
    // Nel file ISG i valori hanno 4 decimali.
    check(&deg, 1e-4);
    check(&dms, 1e-4);
}

#[test]
fn format_is_recognised_from_the_content() {
    let isg = GeoidGrid::from_bytes("a", include_bytes!("data/egm2008_sample.isg")).unwrap();
    let gtx = GeoidGrid::from_bytes("b", include_bytes!("data/egm2008_sample.gtx")).unwrap();
    assert_eq!((isg.cols, gtx.cols), (49, 49));
    assert!(GeoidGrid::from_bytes("c", b"not a geoid").is_err());
}

#[test]
fn builtin_grid_equals_the_builtin_function() {
    let g = builtin_geoid();
    for [lon, lat, _] in reference() {
        let a = g.undulation(lon, lat).unwrap();
        let b = geoid_undulation(lon, lat).unwrap();
        // La griglia tiene i valori in float32 (≈ 4 µm a 48 m).
        assert!((a - b).abs() < 1e-5);
    }
}
