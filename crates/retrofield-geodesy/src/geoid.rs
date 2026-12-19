//! Geoidi caricabili: griglie di ondulazione N (m) nei formati aperti GTX (quello di PROJ) e
//! ISG (International Service for the Geoid, formati 1.0 e 2.0, gradi decimali o
//! gradi-primi-secondi). Quota ortometrica = quota ellissoidica − N.
//!
//! L'interpolazione è bilineare sui quattro nodi attorno al punto, come in PROJ (verificato
//! con `tests/geoid_grid.rs` sugli stessi file). Se uno dei quattro nodi manca (valore «nodata»)
//! il punto non ha ondulazione.

use std::fmt;

/// Una griglia di ondulazioni, con i nodi in righe da sud a nord e colonne da ovest a est.
#[derive(Clone)]
pub struct GeoidGrid {
    /// Nome mostrato e scritto nei punti (per esempio «ITALGEO2005» o il nome del file).
    pub name: String,
    /// Longitudine e latitudine del nodo in basso a sinistra (gradi).
    pub west: f64,
    pub south: f64,
    pub dlon: f64,
    pub dlat: f64,
    pub cols: usize,
    pub rows: usize,
    /// N in metri; `NaN` dove manca il dato.
    values: Vec<f32>,
}

impl fmt::Debug for GeoidGrid {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "GeoidGrid({:?}, {}×{} nodi da ({}, {}), passo {}×{})",
            self.name, self.cols, self.rows, self.west, self.south, self.dlon, self.dlat
        )
    }
}

#[derive(Debug, thiserror::Error)]
pub enum GridError {
    #[error("geoid file: {0}")]
    Format(String),
}

fn bad(msg: impl Into<String>) -> GridError {
    GridError::Format(msg.into())
}

impl GeoidGrid {
    /// Costruisce una griglia da valori già in ordine (righe da sud a nord).
    pub fn new(
        name: impl Into<String>,
        (west, south): (f64, f64),
        (dlon, dlat): (f64, f64),
        (cols, rows): (usize, usize),
        values: Vec<f32>,
    ) -> Result<Self, GridError> {
        if cols < 2 || rows < 2 || values.len() != cols * rows {
            return Err(bad(format!(
                "{cols}×{rows} nodes but {} values",
                values.len()
            )));
        }
        if !(dlon > 0.0 && dlat > 0.0 && west.is_finite() && south.is_finite()) {
            return Err(bad("invalid grid spacing or origin"));
        }
        Ok(Self {
            name: name.into(),
            west,
            south,
            dlon,
            dlat,
            cols,
            rows,
            values,
        })
    }

    /// File GTX: intestazione big-endian di 40 byte (latitudine e longitudine del nodo in basso
    /// a sinistra, passo in latitudine e longitudine, righe, colonne), poi i valori float32
    /// big-endian, righe da sud a nord. -88.8888 = dato mancante (convenzione di PROJ).
    pub fn from_gtx(name: impl Into<String>, bytes: &[u8]) -> Result<Self, GridError> {
        if bytes.len() < 40 {
            return Err(bad("GTX file too short"));
        }
        let f64_at = |i: usize| f64::from_be_bytes(bytes[i..i + 8].try_into().unwrap());
        let i32_at = |i: usize| i32::from_be_bytes(bytes[i..i + 4].try_into().unwrap());
        let (south, mut west, dlat, dlon) = (f64_at(0), f64_at(8), f64_at(16), f64_at(24));
        let (rows, cols) = (i32_at(32), i32_at(36));
        if rows < 2 || cols < 2 {
            return Err(bad("GTX: invalid size"));
        }
        let (rows, cols) = (rows as usize, cols as usize);
        if bytes.len() < 40 + 4 * rows * cols {
            return Err(bad(format!("GTX: {rows}×{cols} nodes, file truncated")));
        }
        if west >= 180.0 {
            west -= 360.0;
        }
        let values = bytes[40..40 + 4 * rows * cols]
            .as_chunks::<4>()
            .0
            .iter()
            .map(|&b| {
                let v = f32::from_be_bytes(b);
                if (v + 88.8888).abs() < 1e-3 || !v.is_finite() {
                    f32::NAN
                } else {
                    v
                }
            })
            .collect();
        Self::new(name, (west, south), (dlon, dlat), (cols, rows), values)
    }

    /// File ISG (testo): intestazione tra `begin_of_head` ed `end_of_head` con chiavi
    /// «lat min = …», poi i valori riga per riga da nord a sud. Le coordinate possono essere in
    /// gradi decimali («deg») o in gradi-primi-secondi («dms», 41°00'00"). Se `nrows` è uguale
    /// a (lat max − lat min)/delta lat i nodi stanno al centro delle celle, se è uno di più
    /// stanno sui bordi: si riconosce da solo.
    pub fn from_isg(name: impl Into<String>, text: &str) -> Result<Self, GridError> {
        let mut lines = text.lines();
        let mut head = std::collections::HashMap::new();
        let mut in_head = false;
        for line in lines.by_ref() {
            let l = line.trim();
            if l.starts_with("begin_of_head") {
                in_head = true;
                continue;
            }
            if l.starts_with("end_of_head") {
                break;
            }
            if !in_head {
                continue;
            }
            if let Some((k, v)) = l.split_once('=').or_else(|| l.split_once(':')) {
                head.insert(k.trim().to_lowercase(), v.trim().to_string());
            }
        }
        if head.is_empty() {
            return Err(bad("ISG: header not found (begin_of_head … end_of_head)"));
        }
        let dms = head
            .get("coord units")
            .is_some_and(|u| u.eq_ignore_ascii_case("dms"));
        let angle = |key: &str| -> Result<f64, GridError> {
            let v = head
                .get(key)
                .ok_or_else(|| bad(format!("ISG: «{key}» missing")))?;
            parse_angle(v, dms).ok_or_else(|| bad(format!("ISG: «{key}» = {v} not understood")))
        };
        let count = |key: &str| -> Result<usize, GridError> {
            head.get(key)
                .and_then(|v| v.parse().ok())
                .ok_or_else(|| bad(format!("ISG: «{key}» missing")))
        };
        let (lat_min, lat_max, lon_min, lon_max) = (
            angle("lat min")?,
            angle("lat max")?,
            angle("lon min")?,
            angle("lon max")?,
        );
        let (dlat, dlon) = (angle("delta lat")?, angle("delta lon")?);
        let (rows, cols) = (count("nrows")?, count("ncols")?);
        let nodata: f64 = head
            .get("nodata")
            .and_then(|v| v.parse().ok())
            .unwrap_or(-9999.0);
        if head
            .get("data format")
            .is_some_and(|f| f.eq_ignore_ascii_case("sparse"))
        {
            return Err(bad("ISG: sparse data not supported, only grids"));
        }
        // Nodi sui bordi (rows = span/passo + 1) o al centro delle celle (rows = span/passo).
        let span_rows = ((lat_max - lat_min) / dlat).round() as usize;
        let span_cols = ((lon_max - lon_min) / dlon).round() as usize;
        // Il passo si ricalcola dai limiti: nelle intestazioni è spesso arrotondato (0.041667
        // invece di 2,5'), e su 50 nodi l'arrotondamento sposterebbe la griglia.
        let (south, west, dlat, dlon) = match (
            rows == span_rows + 1,
            cols == span_cols + 1,
            rows == span_rows,
            cols == span_cols,
        ) {
            (true, true, _, _) => {
                let (dlat, dlon) = (
                    (lat_max - lat_min) / (rows - 1) as f64,
                    (lon_max - lon_min) / (cols - 1) as f64,
                );
                (lat_min, lon_min, dlat, dlon)
            }
            (_, _, true, true) => {
                let (dlat, dlon) = (
                    (lat_max - lat_min) / rows as f64,
                    (lon_max - lon_min) / cols as f64,
                );
                (lat_min + dlat / 2.0, lon_min + dlon / 2.0, dlat, dlon)
            }
            _ => {
                return Err(bad(format!(
                    "ISG: {rows}×{cols} nodes do not match the limits and spacing"
                )))
            }
        };
        let mut north_to_south = Vec::with_capacity(rows * cols);
        for tok in lines.flat_map(str::split_whitespace) {
            let v: f64 = tok
                .parse()
                .map_err(|_| bad(format!("ISG: value «{tok}» not understood")))?;
            north_to_south.push(if (v - nodata).abs() < 1e-6 {
                f32::NAN
            } else {
                v as f32
            });
        }
        if north_to_south.len() != rows * cols {
            return Err(bad(format!(
                "ISG: {} values instead of {}",
                north_to_south.len(),
                rows * cols
            )));
        }
        let values = north_to_south
            .chunks(cols)
            .rev()
            .flatten()
            .copied()
            .collect();
        Self::new(name, (west, south), (dlon, dlat), (cols, rows), values)
    }

    /// Riconosce il formato dal contenuto: ISG se c'è `begin_of_head`, altrimenti GTX.
    pub fn from_bytes(name: impl Into<String>, bytes: &[u8]) -> Result<Self, GridError> {
        let head = &bytes[..bytes.len().min(4096)];
        if head.windows(13).any(|w| w == b"begin_of_head") {
            let text = std::str::from_utf8(bytes)
                .map_err(|_| bad("ISG: the file is not text"))
                .map(str::to_owned)
                .or_else(|_| Ok::<_, GridError>(bytes.iter().map(|&b| b as char).collect()))?;
            Self::from_isg(name, &text)
        } else {
            Self::from_gtx(name, bytes)
        }
    }

    /// Vero se la griglia copre tutti i meridiani (si passa da una parte all'altra).
    fn global(&self) -> bool {
        self.dlon * self.cols as f64 >= 360.0 - 1e-9
    }

    /// Ondulazione N (m) nel punto, `None` fuori dalla griglia o vicino a nodi senza dato.
    pub fn undulation(&self, lon: f64, lat: f64) -> Option<f64> {
        let r = (lat - self.south) / self.dlat;
        if !(r >= 0.0 && r <= (self.rows - 1) as f64) {
            return None;
        }
        let c = if self.global() {
            (lon - self.west).rem_euclid(360.0) / self.dlon
        } else {
            // Stessa longitudine scritta in un altro modo (-170 = 190): si prova anche ±360.
            let span = self.dlon * (self.cols - 1) as f64;
            let x = [
                lon - self.west,
                lon - self.west + 360.0,
                lon - self.west - 360.0,
            ]
            .into_iter()
            .find(|x| (0.0..=span).contains(x))?;
            x / self.dlon
        };
        let r0 = (r as usize).min(self.rows - 2);
        let (c0, c1, fc) = if self.global() {
            let c0 = c.floor() as usize % self.cols;
            (c0, (c0 + 1) % self.cols, c - c.floor())
        } else {
            let c0 = (c as usize).min(self.cols - 2);
            (c0, c0 + 1, c - c0 as f64)
        };
        let fr = r - r0 as f64;
        let at = |r: usize, c: usize| f64::from(self.values[r * self.cols + c]);
        let v = (1.0 - fr) * ((1.0 - fc) * at(r0, c0) + fc * at(r0, c1))
            + fr * ((1.0 - fc) * at(r0 + 1, c0) + fc * at(r0 + 1, c1));
        v.is_finite().then_some(v)
    }
}

/// «41.5», «41°30'00"», «41 30 00», «-12°15'30.5"».
fn parse_angle(v: &str, dms: bool) -> Option<f64> {
    let v = v.trim();
    if !dms {
        if let Ok(x) = v.parse() {
            return Some(x);
        }
    }
    let neg = v.starts_with('-');
    let parts: Vec<f64> = v
        .trim_start_matches(['-', '+'])
        .split(|ch: char| !(ch.is_ascii_digit() || ch == '.'))
        .filter(|p| !p.is_empty())
        .map(|p| p.parse().ok())
        .collect::<Option<_>>()?;
    let x = match parts.as_slice() {
        [d] => *d,
        [d, m] => d + m / 60.0,
        [d, m, s] => d + m / 60.0 + s / 3600.0,
        _ => return None,
    };
    Some(if neg { -x } else { x })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn angles() {
        assert_eq!(parse_angle("41.5", false), Some(41.5));
        assert_eq!(parse_angle("41°30'00\"", true), Some(41.5));
        assert_eq!(parse_angle("-12°15'00\"", true), Some(-12.25));
        assert_eq!(parse_angle("0°02'30\"", true), Some(2.5 / 60.0));
    }

    #[test]
    fn cell_centred_isg_is_recognised() {
        // 2×2 celle da 1°, nodi al centro: (0.5, 0.5) … (1.5, 1.5).
        let text = "begin_of_head\nlat min = 0\nlat max = 2\nlon min = 0\nlon max = 2\n\
                    delta lat = 1\ndelta lon = 1\nnrows = 2\nncols = 2\nnodata = -9999\nend_of_head\n\
                    3 4\n1 2\n";
        let g = GeoidGrid::from_isg("t", text).unwrap();
        assert_eq!((g.west, g.south), (0.5, 0.5));
        assert_eq!(g.undulation(0.5, 0.5), Some(1.0));
        assert_eq!(g.undulation(1.5, 1.5), Some(4.0));
        assert_eq!(g.undulation(1.0, 1.0), Some(2.5));
        assert_eq!(g.undulation(0.2, 1.0), None);
    }

    #[test]
    fn missing_values_give_none() {
        let g = GeoidGrid::new(
            "t",
            (0.0, 0.0),
            (1.0, 1.0),
            (2, 2),
            vec![1.0, f32::NAN, 1.0, 1.0],
        )
        .unwrap();
        assert_eq!(g.undulation(0.5, 0.5), None);
    }

    #[test]
    fn global_grid_wraps_around() {
        // 4 colonne da 90°: 0, 90, 180, 270; il punto a 315° sta tra 270 e 0 (360).
        let g = GeoidGrid::new(
            "t",
            (0.0, -10.0),
            (90.0, 20.0),
            (4, 2),
            vec![0., 10., 20., 30., 0., 10., 20., 30.],
        )
        .unwrap();
        assert_eq!(g.undulation(-45.0, 0.0), Some(15.0));
        assert_eq!(g.undulation(45.0, 0.0), Some(5.0));
    }
}
