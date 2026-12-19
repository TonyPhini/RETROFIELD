//! Esportazioni dei progetti RETROFIELD per QGIS e i programmi GIS: GeoPackage (OGC 1.2).
//!
//! L'app prepara un [`Doc`] con le geometrie già nel sistema del progetto (o in WGS84 se il
//! progetto non ha un sistema metrico) e i valori dei campi; qui si scrive il file:
//!
//! - una tabella per layer, `fid` + `geom` + un campo per attributo (TEXT, INTEGER, REAL,
//!   BOOLEAN); i layer senza geometria diventano tabelle di attributi;
//! - geometrie GeoPackage (intestazione «GP» con l'inviluppo, poi WKB little-endian): POINT,
//!   MULTIPOINT, MULTILINESTRING, MULTIPOLYGON, con la quota (Z) se c'è;
//! - il sistema di riferimento come codice EPSG in `gpkg_spatial_ref_sys` (QGIS e GDAL lo
//!   riconoscono dal codice).

use std::path::Path;

use rusqlite::{params, Connection};
use serde::Deserialize;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("database: {0}")]
    Sql(#[from] rusqlite::Error),
    #[error("read/write error: {0}")]
    Io(#[from] std::io::Error),
}

pub type Result<T> = std::result::Result<T, Error>;

/// Il progetto da esportare.
#[derive(Debug, Clone, Deserialize)]
pub struct Doc {
    /// Codice EPSG delle coordinate (4326 se in gradi).
    pub epsg: u32,
    /// Nome leggibile del sistema, per `gpkg_spatial_ref_sys`.
    #[serde(default)]
    pub crs_name: String,
    pub layers: Vec<LayerDoc>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct LayerDoc {
    pub name: String,
    /// «Point», «Polyline», «Polygon» o «None».
    pub geometry: String,
    pub fields: Vec<FieldDoc>,
    pub features: Vec<FeatureDoc>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct FieldDoc {
    pub name: String,
    /// «Text», «Integer», «Double», «Boolean».
    pub ty: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct FeatureDoc {
    pub id: i64,
    pub geometry: Option<Geom>,
    /// Un valore per campo, nello stesso ordine (null, testo, numero, vero/falso).
    pub values: Vec<serde_json::Value>,
}

/// Geometria con coordinate [x, y] o [x, y, z].
#[derive(Debug, Clone, Deserialize)]
pub enum Geom {
    Point(Vec<f64>),
    MultiPoint(Vec<Vec<f64>>),
    Lines(Vec<Vec<Vec<f64>>>),
    Polygons(Vec<Vec<Vec<Vec<f64>>>>),
}

impl Geom {
    fn coords(&self) -> Vec<&Vec<f64>> {
        match self {
            Geom::Point(p) => vec![p],
            Geom::MultiPoint(v) => v.iter().collect(),
            Geom::Lines(v) => v.iter().flatten().collect(),
            Geom::Polygons(v) => v.iter().flatten().flatten().collect(),
        }
    }

    fn has_z(&self) -> bool {
        let c = self.coords();
        !c.is_empty() && c.iter().all(|p| p.len() >= 3)
    }
}

/// Tipo di geometria della tabella per il tipo di layer di RETROFIELD.
fn table_type(geometry: &str) -> Option<&'static str> {
    match geometry {
        "Point" => Some("POINT"),
        "MultiPoint" => Some("MULTIPOINT"),
        "Polyline" | "Line" => Some("MULTILINESTRING"),
        "Polygon" => Some("MULTIPOLYGON"),
        _ => None,
    }
}

/// Nome sicuro per una tabella o una colonna (lettere, cifre, _), non vuoto e unico.
fn ident(name: &str, used: &mut Vec<String>) -> String {
    let mut s: String = name.chars().map(|c| if c.is_alphanumeric() || c == '_' { c } else { '_' }).collect();
    if s.is_empty() || s.starts_with(|c: char| c.is_ascii_digit()) {
        s.insert(0, '_');
    }
    let base = s.clone();
    let mut k = 2;
    while used.iter().any(|u| u.eq_ignore_ascii_case(&s)) || ["fid", "geom"].contains(&s.to_lowercase().as_str()) {
        s = format!("{base}_{k}");
        k += 1;
    }
    used.push(s.clone());
    s
}

fn quote(id: &str) -> String {
    format!("\"{}\"", id.replace('"', "\"\""))
}

/// WKB little-endian (con Z se `z`).
fn wkb(g: &Geom, z: bool, out: &mut Vec<u8>) {
    let ty = |base: u32| if z { base + 1000 } else { base };
    let point = |p: &Vec<f64>, out: &mut Vec<u8>| {
        out.extend(p[0].to_le_bytes());
        out.extend(p[1].to_le_bytes());
        if z {
            out.extend(p.get(2).copied().unwrap_or(0.0).to_le_bytes());
        }
    };
    let head = |t: u32, out: &mut Vec<u8>| {
        out.push(1);
        out.extend(t.to_le_bytes());
    };
    match g {
        Geom::Point(p) => {
            head(ty(1), out);
            point(p, out);
        }
        Geom::MultiPoint(v) => {
            head(ty(4), out);
            out.extend((v.len() as u32).to_le_bytes());
            for p in v {
                head(ty(1), out);
                point(p, out);
            }
        }
        Geom::Lines(lines) => {
            head(ty(5), out);
            out.extend((lines.len() as u32).to_le_bytes());
            for l in lines {
                head(ty(2), out);
                out.extend((l.len() as u32).to_le_bytes());
                for p in l {
                    point(p, out);
                }
            }
        }
        Geom::Polygons(polys) => {
            head(ty(6), out);
            out.extend((polys.len() as u32).to_le_bytes());
            for poly in polys {
                head(ty(3), out);
                out.extend((poly.len() as u32).to_le_bytes());
                for ring in poly {
                    out.extend((ring.len() as u32).to_le_bytes());
                    for p in ring {
                        point(p, out);
                    }
                }
            }
        }
    }
}

/// Geometria GeoPackage: «GP», versione 0, flag (little-endian, inviluppo xy), srs, inviluppo, WKB.
pub fn gpkg_geometry(g: &Geom, srs: i32, z: bool) -> Vec<u8> {
    let c = g.coords();
    let (mut x0, mut y0, mut x1, mut y1) = (f64::INFINITY, f64::INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY);
    for p in &c {
        x0 = x0.min(p[0]);
        y0 = y0.min(p[1]);
        x1 = x1.max(p[0]);
        y1 = y1.max(p[1]);
    }
    let mut out = vec![b'G', b'P', 0, 0b0000_0011];
    out.extend(srs.to_le_bytes());
    for v in [x0, x1, y0, y1] {
        out.extend(v.to_le_bytes());
    }
    wkb(g, z, &mut out);
    out
}

/// Scrive il GeoPackage in `path` (sostituisce un file esistente).
pub fn write_gpkg(path: &Path, doc: &Doc) -> Result<()> {
    let _ = std::fs::remove_file(path);
    let mut db = Connection::open(path)?;
    db.execute_batch(
        "PRAGMA application_id = 1196444487;
         PRAGMA user_version = 10200;
         CREATE TABLE gpkg_spatial_ref_sys (
           srs_name TEXT NOT NULL, srs_id INTEGER NOT NULL PRIMARY KEY, organization TEXT NOT NULL,
           organization_coordsys_id INTEGER NOT NULL, definition TEXT NOT NULL, description TEXT);
         INSERT INTO gpkg_spatial_ref_sys VALUES
           ('Undefined cartesian SRS', -1, 'NONE', -1, 'undefined', 'undefined cartesian coordinate reference system'),
           ('Undefined geographic SRS', 0, 'NONE', 0, 'undefined', 'undefined geographic coordinate reference system'),
           ('WGS 84 geodetic', 4326, 'EPSG', 4326,
            'GEOGCS[\"WGS 84\",DATUM[\"WGS_1984\",SPHEROID[\"WGS 84\",6378137,298.257223563,AUTHORITY[\"EPSG\",\"7030\"]],AUTHORITY[\"EPSG\",\"6326\"]],PRIMEM[\"Greenwich\",0,AUTHORITY[\"EPSG\",\"8901\"]],UNIT[\"degree\",0.0174532925199433,AUTHORITY[\"EPSG\",\"9122\"]],AUTHORITY[\"EPSG\",\"4326\"]]',
            'longitude/latitude coordinates in decimal degrees on the WGS 84 spheroid');
         CREATE TABLE gpkg_contents (
           table_name TEXT NOT NULL PRIMARY KEY, data_type TEXT NOT NULL, identifier TEXT UNIQUE,
           description TEXT DEFAULT '', last_change DATETIME NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
           min_x DOUBLE, min_y DOUBLE, max_x DOUBLE, max_y DOUBLE, srs_id INTEGER,
           CONSTRAINT fk_gc_r_srs_id FOREIGN KEY (srs_id) REFERENCES gpkg_spatial_ref_sys(srs_id));
         CREATE TABLE gpkg_geometry_columns (
           table_name TEXT NOT NULL, column_name TEXT NOT NULL, geometry_type_name TEXT NOT NULL,
           srs_id INTEGER NOT NULL, z TINYINT NOT NULL, m TINYINT NOT NULL,
           CONSTRAINT pk_geom_cols PRIMARY KEY (table_name, column_name),
           CONSTRAINT fk_gc_tn FOREIGN KEY (table_name) REFERENCES gpkg_contents(table_name),
           CONSTRAINT fk_gc_srs FOREIGN KEY (srs_id) REFERENCES gpkg_spatial_ref_sys (srs_id));",
    )?;
    let srs = doc.epsg as i32;
    if srs != 4326 {
        // Definizione «undefined»: QGIS e GDAL usano il codice EPSG.
        let name = if doc.crs_name.is_empty() { format!("EPSG:{srs}") } else { doc.crs_name.clone() };
        db.execute(
            "INSERT INTO gpkg_spatial_ref_sys VALUES (?1, ?2, 'EPSG', ?2, 'undefined', ?3)",
            params![name, srs, format!("EPSG:{srs}")],
        )?;
    }
    let tx = db.transaction()?;
    let mut tables: Vec<String> = Vec::new();
    for layer in &doc.layers {
        let table = ident(&layer.name, &mut tables);
        let gtype = table_type(&layer.geometry);
        let z = gtype.is_some() && layer.features.iter().filter_map(|f| f.geometry.as_ref()).any(|g| g.has_z());
        let mut cols: Vec<String> = Vec::new();
        let names: Vec<String> = layer.fields.iter().map(|f| ident(&f.name, &mut cols)).collect();
        let mut ddl = format!("CREATE TABLE {} (fid INTEGER PRIMARY KEY AUTOINCREMENT", quote(&table));
        if let Some(t) = gtype {
            ddl.push_str(&format!(", geom {t}"));
        }
        for (f, n) in layer.fields.iter().zip(&names) {
            let ty = match f.ty.as_str() {
                "Integer" => "INTEGER",
                "Double" => "REAL",
                "Boolean" => "BOOLEAN",
                _ => "TEXT",
            };
            ddl.push_str(&format!(", {} {ty}", quote(n)));
        }
        ddl.push(')');
        tx.execute(&ddl, [])?;

        let placeholders: Vec<String> = (0..names.len() + 2).map(|i| format!("?{}", i + 1)).collect();
        let col_list = names.iter().map(|n| quote(n)).collect::<Vec<_>>().join(", ");
        let sql = if gtype.is_some() {
            format!(
                "INSERT INTO {} (fid, geom{}{}) VALUES ({})",
                quote(&table),
                if names.is_empty() { "" } else { ", " },
                col_list,
                placeholders.join(", ")
            )
        } else {
            format!(
                "INSERT INTO {} (fid{}{}) VALUES ({})",
                quote(&table),
                if names.is_empty() { "" } else { ", " },
                col_list,
                placeholders[..names.len() + 1].join(", ")
            )
        };
        let (mut x0, mut y0, mut x1, mut y1) = (f64::INFINITY, f64::INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY);
        {
            let mut stmt = tx.prepare(&sql)?;
            for feat in &layer.features {
                let mut vals: Vec<rusqlite::types::Value> = vec![feat.id.into()];
                if gtype.is_some() {
                    match &feat.geometry {
                        Some(g) => {
                            for p in g.coords() {
                                x0 = x0.min(p[0]);
                                y0 = y0.min(p[1]);
                                x1 = x1.max(p[0]);
                                y1 = y1.max(p[1]);
                            }
                            vals.push(gpkg_geometry(g, srs, z).into());
                        }
                        None => vals.push(rusqlite::types::Value::Null),
                    }
                }
                for (i, f) in layer.fields.iter().enumerate() {
                    vals.push(to_sql(feat.values.get(i).unwrap_or(&serde_json::Value::Null), &f.ty));
                }
                stmt.execute(rusqlite::params_from_iter(vals))?;
            }
        }
        let bbox = x0.is_finite().then_some((x0, y0, x1, y1));
        if let Some(t) = gtype {
            tx.execute(
                "INSERT INTO gpkg_contents (table_name, data_type, identifier, min_x, min_y, max_x, max_y, srs_id) VALUES (?1, 'features', ?2, ?3, ?4, ?5, ?6, ?7)",
                params![table, layer.name, bbox.map(|b| b.0), bbox.map(|b| b.1), bbox.map(|b| b.2), bbox.map(|b| b.3), srs],
            )?;
            tx.execute(
                "INSERT INTO gpkg_geometry_columns VALUES (?1, 'geom', ?2, ?3, ?4, 0)",
                params![table, t, srs, if z { 1 } else { 0 }],
            )?;
        } else {
            tx.execute(
                "INSERT INTO gpkg_contents (table_name, data_type, identifier) VALUES (?1, 'attributes', ?2)",
                params![table, layer.name],
            )?;
        }
    }
    tx.commit()?;
    Ok(())
}

fn to_sql(v: &serde_json::Value, ty: &str) -> rusqlite::types::Value {
    use rusqlite::types::Value as V;
    match (v, ty) {
        (serde_json::Value::Null, _) => V::Null,
        (serde_json::Value::Bool(b), _) => V::Integer(*b as i64),
        (serde_json::Value::Number(n), "Integer") => n.as_i64().map(V::Integer).unwrap_or_else(|| V::Real(n.as_f64().unwrap_or(0.0))),
        (serde_json::Value::Number(n), "Boolean") => V::Integer((n.as_f64().unwrap_or(0.0) != 0.0) as i64),
        (serde_json::Value::Number(n), _) => n.as_f64().map(V::Real).unwrap_or(V::Null),
        (serde_json::Value::String(s), "Integer") => s.trim().parse::<i64>().map(V::Integer).unwrap_or(V::Text(s.clone())),
        (serde_json::Value::String(s), "Double") => s.trim().replace(',', ".").parse::<f64>().map(V::Real).unwrap_or(V::Text(s.clone())),
        (serde_json::Value::String(s), _) => V::Text(s.clone()),
        (other, _) => V::Text(other.to_string()),
    }
}
