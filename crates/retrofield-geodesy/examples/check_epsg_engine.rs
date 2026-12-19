//! Usato da tools/make_epsg_catalog.py: quali sistemi del catalogo EPSG proj4rs calcola come
//! PROJ (stessa definizione, entro 1 mm; andata e ritorno entro 1e-8°).
//! Uscita: JSON { codice: motivo } dei sistemi da escludere.
//!   cargo run --release -p retrofield-geodesy --example check_epsg_engine -- <catalogo> <riferimento>

use std::collections::BTreeMap;

use proj4rs::adaptors::transform_xy;
use proj4rs::Proj;
use serde_json::Value;

fn contains(b: &[f64], lon: f64, lat: f64) -> bool {
    let (w, s, e, n) = (b[0], b[1], b[2], b[3]);
    lat >= s
        && lat <= n
        && if w <= e {
            lon >= w && lon <= e
        } else {
            lon >= w || lon <= e
        }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let catalog: Value = serde_json::from_str(&std::fs::read_to_string(&args[1]).unwrap()).unwrap();
    let refs: Value = serde_json::from_str(&std::fs::read_to_string(&args[2]).unwrap()).unwrap();
    let wgs84 = Proj::from_proj_string("+proj=longlat +datum=WGS84 +no_defs").unwrap();
    let mut failed = BTreeMap::new();
    for s in catalog["systems"].as_array().unwrap() {
        let code = s["code"].as_u64().unwrap().to_string();
        let Some(r) = refs.get(&code) else { continue };
        let [lon, lat, ex, ey] = [0, 1, 2, 3].map(|i| r[i].as_f64().unwrap());
        let mut def = s["proj"].as_str().unwrap().to_string();
        if let Some(d) = s["datum"].as_str() {
            let variants = catalog["datums"][d]["variants"].as_array().unwrap();
            let v = variants
                .iter()
                .find(|v| {
                    v["bbox"].as_array().is_some_and(|b| {
                        contains(
                            &b.iter().map(|x| x.as_f64().unwrap()).collect::<Vec<_>>(),
                            lon,
                            lat,
                        )
                    })
                })
                .or_else(|| variants.iter().find(|v| v["bbox"].is_null()));
            if let Some(v) = v {
                def = def.replace("{towgs84}", v["towgs84"].as_str().unwrap());
            }
        }
        let proj = match Proj::from_proj_string(&def) {
            Ok(p) => p,
            Err(e) => {
                failed.insert(code, format!("{e:?}").chars().take(80).collect::<String>());
                continue;
            }
        };
        match transform_xy(&wgs84, &proj, lon.to_radians(), lat.to_radians()) {
            Ok((x, y)) => {
                let d = (x - ex).hypot(y - ey);
                if !d.is_finite() || d > 0.001 {
                    failed.insert(
                        code,
                        if d.is_finite() {
                            format!("scarto {d:.4} m")
                        } else {
                            "risultato non valido".into()
                        },
                    );
                    continue;
                }
                // Come to_wgs84 nella libreria: inverso del motore più affinamento di Newton.
                let fwd = |lo: f64, la: f64| transform_xy(&wgs84, &proj, lo, la).ok();
                let ok = transform_xy(&proj, &wgs84, x, y)
                    .ok()
                    .and_then(|(mut lo, mut la)| {
                        for _ in 0..3 {
                            let (fx, fy) = fwd(lo, la)?;
                            let (dx, dy) = (x - fx, y - fy);
                            if dx.hypot(dy) < 1e-7 {
                                break;
                            }
                            let h = 1e-9;
                            let (ax, ay) = fwd(lo + h, la)?;
                            let (bx, by) = fwd(lo, la + h)?;
                            let (j11, j21, j12, j22) =
                                ((ax - fx) / h, (ay - fy) / h, (bx - fx) / h, (by - fy) / h);
                            let det = j11 * j22 - j12 * j21;
                            lo += (j22 * dx - j12 * dy) / det;
                            la += (-j21 * dx + j11 * dy) / det;
                        }
                        Some((lo, la))
                    });
                match ok {
                    Some((blon, blat))
                        if (blon.to_degrees() - lon).abs() < 1e-8
                            && (blat.to_degrees() - lat).abs() < 1e-8 => {}
                    _ => {
                        failed.insert(code, "andata e ritorno".into());
                    }
                }
            }
            Err(e) => {
                failed.insert(code, format!("{e:?}").chars().take(80).collect::<String>());
            }
        }
    }
    println!("{}", serde_json::to_string(&failed).unwrap());
}
