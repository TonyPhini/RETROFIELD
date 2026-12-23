//! Lettura delle frasi NMEA 0183 che servono a un rilievo: GGA (posizione e soluzione),
//! GST (precisione σ), GSA (DOP), RMC (data). Qualsiasi talker (GP, GN, GL, GA, GB).
//!
//! Le frasi arrivano dal ricevitore una per riga; quelle con checksum sbagliato o campi mancanti
//! si scartano (con il motivo), le altre frasi (GSV, VTG, proprietarie…) si ignorano.

use serde::Serialize;

#[derive(Debug, Clone, PartialEq, thiserror::Error)]
pub enum NmeaError {
    #[error("not an NMEA sentence")]
    NotNmea,
    #[error("checksum mismatch (expected {expected:02X}, found {found:02X})")]
    Checksum { expected: u8, found: u8 },
    #[error("missing or invalid field {0}")]
    Field(&'static str),
}

/// Tipo di soluzione dal campo «quality» della GGA.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Solution {
    Invalid,
    /// Stima, manuale o simulazione: non una misura.
    Other,
    Single,
    Dgps,
    Float,
    Fix,
}

impl Solution {
    fn from_gga(q: u8) -> Solution {
        match q {
            0 => Solution::Invalid,
            1 => Solution::Single,
            2 | 3 => Solution::Dgps,
            4 => Solution::Fix,
            5 => Solution::Float,
            _ => Solution::Other,
        }
    }

    /// Come lo si scrive nei campi del layer (`gnss_sol`).
    pub fn label(self) -> &'static str {
        match self {
            Solution::Invalid => "invalid",
            Solution::Other => "other",
            Solution::Single => "single",
            Solution::Dgps => "dgps",
            Solution::Float => "float",
            Solution::Fix => "fix",
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Gga {
    /// Secondi dall'inizio del giorno (UTC).
    pub time: f64,
    pub lat: f64,
    pub lon: f64,
    pub solution: Solution,
    pub satellites: u32,
    pub hdop: Option<f64>,
    /// Quota sul livello del mare (sul geoide del ricevitore), m.
    pub altitude: Option<f64>,
    /// Separazione del geoide: quota ellissoidica = altitude + geoid_separation.
    pub geoid_separation: Option<f64>,
    /// Età delle correzioni differenziali, s.
    pub age: Option<f64>,
    pub station: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Gst {
    pub time: f64,
    pub rms: Option<f64>,
    pub sigma_lat: Option<f64>,
    pub sigma_lon: Option<f64>,
    pub sigma_alt: Option<f64>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Gsa {
    /// 1 nessuna soluzione, 2 2D, 3 3D.
    pub fix_type: u8,
    /// I satelliti usati, con la costellazione: lo stesso numero può esserci in più sistemi.
    pub used: Vec<(&'static str, u16)>,
    pub pdop: Option<f64>,
    pub hdop: Option<f64>,
    pub vdop: Option<f64>,
}

/// Un satellite dalla frase GSV (Satellites in View).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SatView {
    pub constellation: String,
    pub prn: u16,
    pub elevation: Option<f64>,
    pub azimuth: Option<f64>,
    pub snr: Option<f64>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Gsv {
    pub constellation: String,
    pub total_msgs: u8,
    pub msg_num: u8,
    pub sats: Vec<SatView>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Rmc {
    pub time: f64,
    pub valid: bool,
    /// (anno, mese, giorno)
    pub date: Option<(u16, u8, u8)>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Sentence {
    Gga(Gga),
    Gst(Gst),
    Gsa(Gsa),
    Rmc(Rmc),
    /// Frase valida di un tipo che non serve.
    Other(String),
}

/// Legge una riga NMEA (con o senza fine riga).
pub fn parse(line: &str) -> Result<Sentence, NmeaError> {
    let line = line.trim();
    let body = line.strip_prefix('$').ok_or(NmeaError::NotNmea)?;
    let (body, checksum) = match body.split_once('*') {
        Some((b, c)) => (b, Some(c)),
        None => (body, None),
    };
    if let Some(c) = checksum {
        let found =
            u8::from_str_radix(c.get(..2).unwrap_or(c), 16).map_err(|_| NmeaError::NotNmea)?;
        let expected = body.bytes().fold(0u8, |a, b| a ^ b);
        if expected != found {
            return Err(NmeaError::Checksum { expected, found });
        }
    }
    let f: Vec<&str> = body.split(',').collect();
    let kind = f[0].get(2..).ok_or(NmeaError::NotNmea)?;
    Ok(match kind {
        "GGA" => Sentence::Gga(gga(&f)?),
        "GST" => Sentence::Gst(gst(&f)?),
        "GSA" => Sentence::Gsa(gsa(&f)?),
        "RMC" => Sentence::Rmc(rmc(&f)?),
        other => Sentence::Other(other.to_string()),
    })
}

fn field<'a>(f: &[&'a str], i: usize) -> &'a str {
    f.get(i).copied().unwrap_or("")
}

fn num(f: &[&str], i: usize) -> Option<f64> {
    field(f, i).parse().ok()
}

/// «hhmmss.ss» → secondi dall'inizio del giorno.
fn time(s: &str) -> Option<f64> {
    if s.len() < 6 {
        return None;
    }
    let h: f64 = s.get(0..2)?.parse().ok()?;
    let m: f64 = s.get(2..4)?.parse().ok()?;
    let sec: f64 = s.get(4..)?.parse().ok()?;
    Some(h * 3600.0 + m * 60.0 + sec)
}

/// «ddmm.mmmm» / «dddmm.mmmm» con emisfero → gradi decimali.
fn coord(value: &str, hemi: &str, deg_digits: usize) -> Option<f64> {
    let d: f64 = value.get(..deg_digits)?.parse().ok()?;
    let m: f64 = value.get(deg_digits..)?.parse().ok()?;
    let v = d + m / 60.0;
    match hemi {
        "N" | "E" => Some(v),
        "S" | "W" => Some(-v),
        _ => None,
    }
}

fn gga(f: &[&str]) -> Result<Gga, NmeaError> {
    let quality: u8 = field(f, 6)
        .parse()
        .map_err(|_| NmeaError::Field("quality"))?;
    let solution = Solution::from_gga(quality);
    // Senza soluzione molti ricevitori lasciano vuote le coordinate.
    let (lat, lon) = match (
        coord(field(f, 2), field(f, 3), 2),
        coord(field(f, 4), field(f, 5), 3),
    ) {
        (Some(lat), Some(lon)) => (lat, lon),
        _ if solution == Solution::Invalid => (f64::NAN, f64::NAN),
        _ => return Err(NmeaError::Field("position")),
    };
    Ok(Gga {
        time: time(field(f, 1)).ok_or(NmeaError::Field("time"))?,
        lat,
        lon,
        solution,
        satellites: field(f, 7).parse().unwrap_or(0),
        hdop: num(f, 8),
        altitude: num(f, 9),
        geoid_separation: num(f, 11),
        age: num(f, 13),
        station: Some(field(f, 14))
            .filter(|s| !s.is_empty())
            .map(String::from),
    })
}

fn gst(f: &[&str]) -> Result<Gst, NmeaError> {
    Ok(Gst {
        time: time(field(f, 1)).ok_or(NmeaError::Field("time"))?,
        rms: num(f, 2),
        sigma_lat: num(f, 6),
        sigma_lon: num(f, 7),
        sigma_alt: num(f, 8),
    })
}

fn gsa(f: &[&str]) -> Result<Gsa, NmeaError> {
    // Modo, tipo, 12 satelliti, poi PDOP, HDOP, VDOP (NMEA 4.1 aggiunge l'id del sistema).
    let system = match (f[0].get(..2).unwrap_or(""), field(f, 18)) {
        ("GN", "1") => Some("GPS"),
        ("GN", "2") => Some("GLO"),
        ("GN", "3") => Some("GAL"),
        ("GN", "4") => Some("BDS"),
        ("GN", "5") => Some("QZSS"),
        ("GN", _) => None,
        (talker, _) => Some(constellation_of(talker)),
    };
    let used = (3..15)
        .filter_map(|i| field(f, i).trim().parse::<u16>().ok())
        .map(|prn| (system.unwrap_or_else(|| constellation_by_number(prn)), prn))
        .collect();
    Ok(Gsa {
        fix_type: field(f, 2)
            .parse()
            .map_err(|_| NmeaError::Field("fix type"))?,
        used,
        pdop: num(f, 15),
        hdop: num(f, 16),
        vdop: num(f, 17),
    })
}

fn constellation_of(talker: &str) -> &'static str {
    match talker {
        "GP" => "GPS",
        "GL" => "GLO",
        "GA" => "GAL",
        "GB" | "BD" => "BDS",
        "GQ" => "QZSS",
        _ => "GNSS",
    }
}

/// Costellazione dal numero del satellite, per le GSA che non la dicono (NMEA prima della 4.1).
fn constellation_by_number(prn: u16) -> &'static str {
    match prn {
        65..=99 => "GLO",
        193..=200 => "QZSS",
        201..=263 | 401..=463 => "BDS",
        301..=336 => "GAL",
        _ => "GPS",
    }
}

/// Legge una frase GSV (Satellites in View) per popolare Skyplot e SNR senza alterare `parse()`.
pub fn parse_gsv(line: &str) -> Option<Gsv> {
    let line = line.trim();
    let body = line.strip_prefix('$')?;
    let (body, checksum) = match body.split_once('*') {
        Some((b, c)) => (b, Some(c)),
        None => (body, None),
    };
    if let Some(c) = checksum {
        let found = u8::from_str_radix(c.get(..2).unwrap_or(c), 16).ok()?;
        let expected = body.bytes().fold(0u8, |a, b| a ^ b);
        if expected != found {
            return None;
        }
    }
    let f: Vec<&str> = body.split(',').collect();
    if f.first()?.get(2..)? != "GSV" {
        return None;
    }
    let talker = f.first()?.get(..2).unwrap_or("GN");
    let constellation = constellation_of(talker).to_string();
    let total_msgs: u8 = field(&f, 1).parse().ok()?;
    let msg_num: u8 = field(&f, 2).parse().ok()?;
    let mut sats = Vec::new();
    let mut i = 4;
    while i + 3 < f.len() {
        if let Ok(prn) = field(&f, i).trim().parse::<u16>() {
            sats.push(SatView {
                constellation: constellation.clone(),
                prn,
                elevation: num(&f, i + 1),
                azimuth: num(&f, i + 2),
                snr: num(&f, i + 3),
            });
        }
        i += 4;
    }
    Some(Gsv {
        constellation,
        total_msgs,
        msg_num,
        sats,
    })
}

fn rmc(f: &[&str]) -> Result<Rmc, NmeaError> {
    let d = field(f, 9);
    let date = (d.len() == 6)
        .then(|| {
            let day: u8 = d.get(0..2)?.parse().ok()?;
            let month: u8 = d.get(2..4)?.parse().ok()?;
            let year: u16 = d.get(4..6)?.parse().ok()?;
            Some((2000 + year, month, day))
        })
        .flatten();
    Ok(Rmc {
        time: time(field(f, 1)).ok_or(NmeaError::Field("time"))?,
        valid: field(f, 2) == "A",
        date,
    })
}

/// Aggiunge «*CS» a una frase (senza «$» iniziale): per i test e per i simulatori.
pub fn with_checksum(body: &str) -> String {
    let cs = body.bytes().fold(0u8, |a, b| a ^ b);
    format!("${body}*{cs:02X}")
}
