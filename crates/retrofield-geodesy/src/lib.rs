//! Sistemi di riferimento di RETROFIELD.
//!
//! Le coordinate dei progetti restano in gradi WGS84, come in RustGIS: questa libreria serve a
//! mostrarle, inserirle ed esportarle in un sistema di riferimento metrico (UTM).
//!
//! L'elenco dei sistemi e i parametri dei datum stanno in `data/crs.json`, lo stesso file che
//! usa l'app (con proj4js). Per il datum storico ED50 i parametri sono quelli
//! ufficiali EPSG e cambiano per regione, come in EPSG: la variante si sceglie dalla posizione
//! del punto. Ogni conversione restituisce anche l'accuratezza dichiarata da EPSG.
//!
//! Oltre all'elenco curato c'è il catalogo mondiale `data/epsg.json` (circa 3.600 sistemi
//! proiettati in metri, generato da `tools/make_epsg_catalog.py` dal dataset EPSG di PROJ):
//! stessa struttura, parametri di datum ufficiali per area, ogni sistema verificato contro PROJ
//! entro 1 mm. Se un codice è in tutti e due, vale quello curato.

pub mod geoid;
pub use geoid::{GeoidGrid, GridError};

use std::collections::BTreeMap;
use std::sync::OnceLock;

use proj4rs::adaptors::transform_xy;
use proj4rs::Proj;
use serde::Deserialize;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("coordinate reference system EPSG:{0} not available")]
    UnknownSystem(u32),
    #[error("conversion failed: {0}")]
    Projection(String),
}

pub type Result<T> = std::result::Result<T, Error>;

#[derive(Debug, Clone, Deserialize)]
pub struct System {
    pub code: u32,
    pub name: String,
    /// Nome breve per le etichette; nel catalogo mondiale manca e vale il nome.
    #[serde(default)]
    pub short: String,
    #[serde(default)]
    pub geographic: bool,
    /// Stringa PROJ; `{towgs84}` è sostituito con i parametri della variante del datum.
    pub proj: String,
    pub datum: Option<String>,
    /// Area d'uso EPSG [ovest, sud, est, nord] (solo nel catalogo mondiale; ovest > est se
    /// l'area passa l'antimeridiano).
    #[serde(default)]
    pub bbox: Option<[f64; 4]>,
    /// Vero per i sistemi dell'elenco curato (`data/crs.json`), proposti per primi.
    #[serde(default)]
    pub curated: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Variant {
    pub region: String,
    /// [ovest, sud, est, nord] in gradi.
    pub bbox: Option<[f64; 4]>,
    /// Poligono [[lon, lat], …] quando il rettangolo non basta (la Sicilia senza la Calabria).
    /// Senza `bbox` né `area` la variante vale altrove (è quella di riserva).
    pub area: Option<Vec<[f64; 2]>>,
    pub towgs84: String,
    /// Accuratezza della trasformazione di datum dichiarata da EPSG, in metri (a volte EPSG non
    /// la dichiara).
    pub accuracy_m: Option<f64>,
    pub epsg: String,
    pub note: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Datum {
    pub name: String,
    pub variants: Vec<Variant>,
}

#[derive(Debug, Deserialize)]
pub struct Catalog {
    /// Codici vecchi ancora accettati → codice in uso (6707/6708, le varianti Nord-Est di
    /// RDN2008 / UTM, → 7791/7792, Est-Nord). I progetti salvati prima del 12/11/2026 li usano.
    #[serde(default)]
    pub legacy_codes: BTreeMap<String, u32>,
    pub systems: Vec<System>,
    pub datums: BTreeMap<String, Datum>,
    pub epoch: Epoch,
    pub geoid: Geoid,
}

/// Il catalogo mondiale (`data/epsg.json`): sistemi e datum con la stessa struttura.
#[derive(Debug, Deserialize)]
struct WorldCatalog {
    systems: Vec<System>,
    datums: BTreeMap<String, Datum>,
}

/// Parametri della trasformazione ITRF2020 → ETRF2000 (EPSG:10586) all'epoca `t0`, con le
/// loro variazioni annue. Unità di EPSG: mm, mas (millesimi di secondo d'arco), ppb.
#[derive(Debug, Clone, Deserialize)]
pub struct Epoch {
    pub epsg: String,
    pub t0: f64,
    pub t_mm: [f64; 3],
    pub r_mas: [f64; 3],
    pub s_ppb: f64,
    pub dt_mm: [f64; 3],
    pub dr_mas: [f64; 3],
    pub ds_ppb: f64,
}

/// Griglia del geoide (EGM2008 sull'Italia), nodi ogni `step_deg` a partire da (west, south).
#[derive(Debug, Clone, Deserialize)]
pub struct Geoid {
    pub name: String,
    pub file: String,
    pub west: f64,
    pub south: f64,
    pub step_deg: f64,
    pub cols: usize,
    pub rows: usize,
    pub offset_m: f64,
}

/// L'elenco dei sistemi, letto una volta da `data/crs.json`.
pub fn catalog() -> &'static Catalog {
    static CATALOG: OnceLock<Catalog> = OnceLock::new();
    CATALOG.get_or_init(|| {
        let mut c: Catalog =
            serde_json::from_str(include_str!("../data/crs.json")).expect("data/crs.json valido");
        for s in &mut c.systems {
            s.curated = true;
        }
        let world: WorldCatalog =
            serde_json::from_str(include_str!("../data/epsg.json")).expect("data/epsg.json valido");
        let curated: std::collections::BTreeSet<u32> = c
            .systems
            .iter()
            .map(|s| s.code)
            .chain(c.legacy_codes.values().copied())
            .chain(c.legacy_codes.keys().filter_map(|k| k.parse().ok()))
            .collect();
        c.systems.extend(
            world
                .systems
                .into_iter()
                .filter(|s| !curated.contains(&s.code))
                .map(|mut s| {
                    s.short = s.name.clone();
                    s
                }),
        );
        for (k, d) in world.datums {
            c.datums.entry(k).or_insert(d);
        }
        c
    })
}

/// Il codice in uso per `code`: uguale, oppure quello che sostituisce un codice vecchio
/// (6707 → 7791, 6708 → 7792).
pub fn canonical_code(code: u32) -> u32 {
    catalog()
        .legacy_codes
        .get(&code.to_string())
        .copied()
        .unwrap_or(code)
}

pub fn system(code: u32) -> Result<&'static System> {
    let code = canonical_code(code);
    catalog()
        .systems
        .iter()
        .find(|s| s.code == code)
        .ok_or(Error::UnknownSystem(code))
}

impl Catalog {
    /// La variante del datum di `system` valida nel punto (lon, lat in gradi WGS84).
    pub fn variant_for(&self, system: &System, lon: f64, lat: f64) -> Option<&Variant> {
        let datum = self.datums.get(system.datum.as_deref()?)?;
        datum
            .variants
            .iter()
            .find(|v| v.contains(lon, lat))
            .or_else(|| {
                datum
                    .variants
                    .iter()
                    .find(|v| v.bbox.is_none() && v.area.is_none())
            })
    }
}

/// Vero se il punto cade nel rettangolo [ovest, sud, est, nord]; con ovest > est il
/// rettangolo passa l'antimeridiano (per esempio le isole Figi).
pub fn bbox_contains([w, s, e, n]: [f64; 4], lon: f64, lat: f64) -> bool {
    lat >= s
        && lat <= n
        && if w <= e {
            lon >= w && lon <= e
        } else {
            lon >= w || lon <= e
        }
}

impl System {
    /// Vero se il punto è nell'area d'uso del sistema (i sistemi curati non ne hanno una: vero).
    pub fn covers(&self, lon: f64, lat: f64) -> bool {
        self.bbox.is_none_or(|b| bbox_contains(b, lon, lat))
    }
}

impl Variant {
    fn contains(&self, lon: f64, lat: f64) -> bool {
        if let Some(b) = self.bbox {
            return bbox_contains(b, lon, lat);
        }
        self.area
            .as_ref()
            .is_some_and(|ring| point_in_polygon(ring, lon, lat))
    }
}

/// Regola del numero di attraversamenti (ray casting).
fn point_in_polygon(ring: &[[f64; 2]], x: f64, y: f64) -> bool {
    let mut inside = false;
    let mut j = ring.len() - 1;
    for i in 0..ring.len() {
        let ([xi, yi], [xj, yj]) = (ring[i], ring[j]);
        if (yi > y) != (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi {
            inside = !inside;
        }
        j = i;
    }
    inside
}

/// Un punto convertito, con la qualità della conversione.
#[derive(Debug, Clone, PartialEq)]
pub struct Converted {
    /// Est e Nord in metri (o lon, lat in gradi per un sistema geografico).
    pub x: f64,
    pub y: f64,
    /// Accuratezza della trasformazione di datum (EPSG); `None` = nessun cambio di datum.
    pub accuracy_m: Option<f64>,
    /// La regione dei parametri usati (es. "Sicilia") e la trasformazione EPSG corrispondente.
    pub region: Option<String>,
    pub epsg_transformation: Option<String>,
}

fn wgs84() -> &'static Proj {
    static WGS84: OnceLock<Proj> = OnceLock::new();
    WGS84.get_or_init(|| {
        Proj::from_proj_string("+proj=longlat +datum=WGS84 +no_defs").expect("WGS84")
    })
}

fn proj_for(system: &System, variant: Option<&Variant>) -> Result<Proj> {
    let def = match variant {
        Some(v) => system.proj.replace("{towgs84}", &v.towgs84),
        None => system.proj.clone(),
    };
    Proj::from_proj_string(&def).map_err(|e| Error::Projection(format!("{def}: {e:?}")))
}

fn converted(x: f64, y: f64, variant: Option<&Variant>) -> Converted {
    Converted {
        x,
        y,
        accuracy_m: variant.and_then(|v| v.accuracy_m),
        region: variant.map(|v| v.region.clone()),
        epsg_transformation: variant.map(|v| v.epsg.clone()),
    }
}

/// Da gradi WGS84 al sistema `code`.
pub fn from_wgs84(code: u32, lon: f64, lat: f64) -> Result<Converted> {
    let system = system(code)?;
    if system.geographic {
        return Ok(converted(lon, lat, None));
    }
    let variant = catalog().variant_for(system, lon, lat);
    let dst = proj_for(system, variant)?;
    let (x, y) = transform_xy(wgs84(), &dst, lon.to_radians(), lat.to_radians())
        .map_err(|e| Error::Projection(format!("{e:?}")))?;
    Ok(converted(x, y, variant))
}

/// Dal sistema `code` a gradi WGS84. La variante del datum dipende da dove cade il punto:
/// si fa un primo passaggio con la variante di riserva e poi, se la regione è un'altra, il
/// passaggio definitivo con i parametri giusti.
pub fn to_wgs84(code: u32, x: f64, y: f64) -> Result<Converted> {
    let system = system(code)?;
    if system.geographic {
        return Ok(converted(x, y, None));
    }
    let inverse = |variant: Option<&Variant>| -> Result<(f64, f64)> {
        let src = proj_for(system, variant)?;
        let (lon, lat) =
            transform_xy(&src, wgs84(), x, y).map_err(|e| Error::Projection(format!("{e:?}")))?;
        Ok((lon.to_degrees(), lat.to_degrees()))
    };
    let first_variant = catalog().variant_for(system, f64::NAN, f64::NAN);
    let (lon, lat) = inverse(first_variant)?;
    let variant = catalog().variant_for(system, lon, lat);
    let same = match (first_variant, variant) {
        (Some(a), Some(b)) => std::ptr::eq(a, b),
        _ => true,
    };
    let (lon, lat) = if same { (lon, lat) } else { inverse(variant)? };
    let (lon, lat) = refine_inverse(system, variant, x, y, lon, lat)?;
    Ok(converted(lon, lat, variant))
}

/// Affina l'inverso con il metodo di Newton sull'andata: alcuni motori (e alcune proiezioni)
/// tornano indietro con 1–2 mm di scarto; così andata e ritorno coincidono sempre e un punto
/// scritto a mano in Est/Nord non si sposta.
fn refine_inverse(
    system: &System,
    variant: Option<&Variant>,
    x: f64,
    y: f64,
    lon: f64,
    lat: f64,
) -> Result<(f64, f64)> {
    let dst = proj_for(system, variant)?;
    let fwd = |lo: f64, la: f64| {
        transform_xy(wgs84(), &dst, lo.to_radians(), la.to_radians())
            .map_err(|e| Error::Projection(format!("{e:?}")))
    };
    let (mut lon, mut lat) = (lon, lat);
    for _ in 0..3 {
        let (fx, fy) = fwd(lon, lat)?;
        let (dx, dy) = (x - fx, y - fy);
        if !dx.is_finite() || !dy.is_finite() || dx.hypot(dy) < 1e-7 {
            break;
        }
        let h = 1e-7;
        let (ax, ay) = fwd(lon + h, lat)?;
        let (bx, by) = fwd(lon, lat + h)?;
        let (j11, j21, j12, j22) = ((ax - fx) / h, (ay - fy) / h, (bx - fx) / h, (by - fy) / h);
        let det = j11 * j22 - j12 * j21;
        if det.abs() < 1e-12 {
            break;
        }
        lon += (j22 * dx - j12 * dy) / det;
        lat += (-j21 * dx + j11 * dy) / det;
    }
    Ok((lon, lat))
}

/// Cerca nel catalogo per codice («2154», «EPSG:2154») o per parole del nome («lambert 93»,
/// «british national»). Prima i sistemi curati, poi quelli che coprono il punto (se dato),
/// poi gli altri; al massimo `limit` risultati.
pub fn search(query: &str, near: Option<(f64, f64)>, limit: usize) -> Vec<&'static System> {
    let q = query.trim().to_lowercase();
    let q = q.strip_prefix("epsg:").unwrap_or(&q).trim().to_string();
    let words: Vec<&str> = q.split_whitespace().collect();
    let mut hits: Vec<(u8, &System)> = catalog()
        .systems
        .iter()
        .filter(|s| {
            if words.is_empty() {
                return true;
            }
            let code = s.code.to_string();
            let name = s.name.to_lowercase();
            code.starts_with(&q) || words.iter().all(|w| name.contains(w))
        })
        .filter(|s| near.is_none_or(|(lon, lat)| s.covers(lon, lat)) || !words.is_empty())
        .map(|s| {
            let rank = if s.curated {
                0
            } else if near.is_some_and(|(lon, lat)| s.covers(lon, lat)) {
                1
            } else {
                2
            };
            (rank, s)
        })
        .collect();
    hits.sort_by(|a, b| a.0.cmp(&b.0).then(a.1.name.cmp(&b.1.name)));
    hits.into_iter().take(limit).map(|(_, s)| s).collect()
}

// --- epoca: dal GPS di oggi a RDN2008 ----------------------------------------

const GRS80_A: f64 = 6_378_137.0;
const GRS80_F: f64 = 1.0 / 298.257_222_101;

fn to_ecef(lon: f64, lat: f64, h: f64) -> [f64; 3] {
    let e2 = GRS80_F * (2.0 - GRS80_F);
    let (lon, lat) = (lon.to_radians(), lat.to_radians());
    let n = GRS80_A / (1.0 - e2 * lat.sin().powi(2)).sqrt();
    [
        (n + h) * lat.cos() * lon.cos(),
        (n + h) * lat.cos() * lon.sin(),
        (n * (1.0 - e2) + h) * lat.sin(),
    ]
}

fn from_ecef([x, y, z]: [f64; 3]) -> (f64, f64, f64) {
    let e2 = GRS80_F * (2.0 - GRS80_F);
    let p = x.hypot(y);
    let mut lat = z.atan2(p * (1.0 - e2));
    let mut h = 0.0;
    for _ in 0..10 {
        let n = GRS80_A / (1.0 - e2 * lat.sin().powi(2)).sqrt();
        h = p / lat.cos() - n;
        lat = z.atan2(p * (1.0 - e2 * n / (n + h)));
    }
    (y.atan2(x).to_degrees(), lat.to_degrees(), h)
}

/// Da ITRF2020 (il WGS84 del GPS, all'epoca della misura, in anni decimali: 2026.8) a
/// ETRF2000, cioè RDN2008: la placca euroasiatica si sposta di circa 2,5 cm l'anno, e oggi in
/// Italia la differenza è di circa un metro. Restituisce (lon, lat, quota ellissoidica).
///
/// Il moto proprio dei punti dentro la placca (pochi mm l'anno in Italia) non è considerato:
/// il risultato vale come ETRF2000 all'epoca della misura, trattato come epoca 2008.0.
pub fn itrf_to_etrf2000(lon: f64, lat: f64, h: f64, epoch: f64) -> (f64, f64, f64) {
    let p = &catalog().epoch;
    let dt = epoch - p.t0;
    let mas = std::f64::consts::PI / (180.0 * 3600.0 * 1000.0);
    let t: [f64; 3] = std::array::from_fn(|i| (p.t_mm[i] + p.dt_mm[i] * dt) * 1e-3);
    let [rx, ry, rz]: [f64; 3] = std::array::from_fn(|i| (p.r_mas[i] + p.dr_mas[i] * dt) * mas);
    let s = (p.s_ppb + p.ds_ppb * dt) * 1e-9;
    let [x, y, z] = to_ecef(lon, lat, h);
    // Convenzione "position vector", con le rotazioni piccole come in EPSG.
    from_ecef([
        t[0] + (1.0 + s) * x - rz * y + ry * z,
        t[1] + rz * x + (1.0 + s) * y - rx * z,
        t[2] - ry * x + rx * y + (1.0 + s) * z,
    ])
}

/// L'epoca di oggi in anni decimali (per esempio 2026.83).
pub fn current_epoch() -> f64 {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0);
    1970.0 + secs / (365.2425 * 86400.0)
}

// --- geoide ---------------------------------------------------------------

/// Ondulazione del geoide N (m) nel punto: quota ortometrica = quota ellissoidica − N.
/// `None` fuori dalla griglia (oggi solo l'Italia).
pub fn geoid_undulation(lon: f64, lat: f64) -> Option<f64> {
    static DATA: &[u8] = include_bytes!("../data/egm2008_italia.bin");
    let g = &catalog().geoid;
    let (c, r) = ((lon - g.west) / g.step_deg, (lat - g.south) / g.step_deg);
    if !(c >= 0.0 && r >= 0.0 && c <= (g.cols - 1) as f64 && r <= (g.rows - 1) as f64) {
        return None;
    }
    let (c0, r0) = ((c as usize).min(g.cols - 2), (r as usize).min(g.rows - 2));
    let (fc, fr) = (c - c0 as f64, r - r0 as f64);
    let at = |r: usize, c: usize| {
        let i = 2 * (r * g.cols + c);
        g.offset_m + f64::from(i16::from_le_bytes([DATA[i], DATA[i + 1]])) / 1000.0
    };
    Some(
        (1.0 - fr) * ((1.0 - fc) * at(r0, c0) + fc * at(r0, c0 + 1))
            + fr * ((1.0 - fc) * at(r0 + 1, c0) + fc * at(r0 + 1, c0 + 1)),
    )
}

/// Il geoide incorporato (EGM2008 ritagliato sull'Italia) come griglia, per usarlo come i
/// geoidi caricati da file.
pub fn builtin_geoid() -> GeoidGrid {
    static DATA: &[u8] = include_bytes!("../data/egm2008_italia.bin");
    let g = &catalog().geoid;
    let values = DATA
        .as_chunks::<2>()
        .0
        .iter()
        .map(|&b| (g.offset_m + f64::from(i16::from_le_bytes(b)) / 1000.0) as f32)
        .collect();
    GeoidGrid::new(
        format!("{} (Italy)", g.name),
        (g.west, g.south),
        (g.step_deg, g.step_deg),
        (g.cols, g.rows),
        values,
    )
    .expect("griglia del geoide incorporato")
}

/// Quota ortometrica (sul livello medio del mare, EGM2008) da quella ellissoidica.
pub fn orthometric_height(lon: f64, lat: f64, h_ell: f64) -> Option<f64> {
    geoid_undulation(lon, lat).map(|n| h_ell - n)
}

/// Il sistema metrico consigliato per un punto: in Italia RDN2008 / UTM (fuso 32 a ovest di
/// 12°E, 33 tra 12°E e 18°E, 34 a est di 18°E; EPSG:7791/7792/7793, assi Est-Nord); altrove WGS84 / UTM del fuso del punto.
pub fn suggest(lon: f64, lat: f64) -> u32 {
    let in_italy = (6.6..=18.6).contains(&lon) && (35.4..=47.1).contains(&lat);
    if in_italy {
        return if lon < 12.0 {
            7791
        } else if lon < 18.0 {
            7792
        } else {
            7793
        };
    }
    let zone = (((lon + 180.0) / 6.0).floor() as u32).clamp(0, 59) + 1;
    if lat >= 0.0 {
        32600 + zone
    } else {
        32700 + zone
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn suggests_rdn2008_utm_by_longitude() {
        assert_eq!(suggest(12.2239, 42.2417), 7792); // Sutri
        assert_eq!(suggest(9.19, 45.46), 7791); // Milano
        assert_eq!(suggest(2.35, 48.85), 32631); // Parigi
    }

    #[test]
    fn old_north_east_codes_still_work() {
        // Progetti salvati con 6707/6708 (le varianti Nord-Est): stessi numeri, codice nuovo.
        assert_eq!(canonical_code(6708), 7792);
        assert_eq!(canonical_code(6707), 7791);
        assert_eq!(canonical_code(32633), 32633);
        assert_eq!(system(6708).unwrap().code, 7792);
        let (old, new) = (
            from_wgs84(6708, 12.2239, 42.2417).unwrap(),
            from_wgs84(7792, 12.2239, 42.2417).unwrap(),
        );
        assert_eq!((old.x, old.y), (new.x, new.y));
        assert!(
            new.x < 1_000_000.0 && new.y > 4_000_000.0,
            "prima Est, poi Nord"
        );
    }

    #[test]
    fn picks_regional_parameters_like_epsg() {
        let ed50_33 = system(23033).unwrap();
        let region = |lon, lat| {
            catalog()
                .variant_for(ed50_33, lon, lat)
                .unwrap()
                .region
                .clone()
        };
        assert_eq!(region(13.3615, 38.1157), "Sicily"); // Palermo
        assert_eq!(region(15.5542, 38.1938), "Sicily"); // Messina
        assert_eq!(region(15.6614, 38.1113), "Mainland Italy"); // Reggio Calabria, oltre lo Stretto
        assert_eq!(region(12.2239, 42.2417), "Mainland Italy"); // Sutri
    }

    #[test]
    fn every_curated_system_builds() {
        for s in catalog().systems.iter().filter(|s| s.curated) {
            from_wgs84(s.code, 12.5, 42.0).unwrap_or_else(|e| panic!("EPSG:{}: {e}", s.code));
        }
    }

    #[test]
    fn curated_systems_win_over_the_world_catalog() {
        // 7792 è in tutti e due: vale quello curato (con la nota su RDN2008).
        let s = system(7792).unwrap();
        assert!(s.curated);
        assert_eq!(s.name, "RDN2008 / UTM zone 33N");
        // Un sistema solo del catalogo mondiale.
        let l93 = system(2154).unwrap();
        assert!(!l93.curated && l93.covers(2.35, 48.85) && !l93.covers(12.5, 42.0));
    }

    #[test]
    fn search_by_code_and_by_words() {
        assert_eq!(search("2154", None, 5)[0].code, 2154);
        assert_eq!(search("EPSG:27700", None, 5)[0].code, 27700);
        assert!(search("british national grid", None, 5)
            .iter()
            .any(|s| s.code == 27700));
        // Senza parole: i curati e quelli che coprono il punto (Parigi), niente dell'Australia.
        let near = search("", Some((2.35, 48.85)), 2000);
        assert!(near.iter().any(|s| s.code == 2154));
        assert!(!near.iter().any(|s| s.code == 7855));
    }

    #[test]
    fn antimeridian_boxes() {
        assert!(bbox_contains([177.0, -21.0, -178.0, -12.0], 179.5, -17.0));
        assert!(bbox_contains([177.0, -21.0, -178.0, -12.0], -178.5, -17.0));
        assert!(!bbox_contains([177.0, -21.0, -178.0, -12.0], 0.0, -17.0));
    }
}
