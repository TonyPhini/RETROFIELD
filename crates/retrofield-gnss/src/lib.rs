//! GNSS di RETROFIELD: dal flusso NMEA del ricevitore (GeoMax Zenith 20, u-blox, qualsiasi
//! ricevitore che esca in NMEA) alle posizioni con la loro qualità, alla media di più epoche e
//! alle regole di accettazione per layer (docs/GEODESIA_SENSORI.md, §3 e §4).
//!
//! Non dipende dal collegamento: le righe NMEA possono arrivare da Bluetooth, da un ponte BLE,
//! da un cavo o da un file registrato.

pub mod nmea;
pub mod ntrip;

use std::collections::{BTreeMap, BTreeSet};

use serde::Serialize;

pub use nmea::{parse, parse_gsv, NmeaError, SatView, Sentence, Solution};

/// Una posizione del ricevitore in un istante, con tutto quello che si sa della sua qualità.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Fix {
    /// Secondi dall'inizio del giorno (UTC) e data, se il ricevitore manda la RMC.
    pub time: f64,
    pub date: Option<(u16, u8, u8)>,
    /// Gradi, nel datum del ricevitore (con le correzioni di una rete italiana: ETRF2000).
    pub lat: f64,
    pub lon: f64,
    /// Quota ellissoidica e quota sul geoide del ricevitore, m.
    pub h_ell: Option<f64>,
    pub h_msl: Option<f64>,
    pub solution: Solution,
    pub satellites: u32,
    pub hdop: Option<f64>,
    pub pdop: Option<f64>,
    pub vdop: Option<f64>,
    /// Deviazioni standard dalla GST, m.
    pub sigma_lat: Option<f64>,
    pub sigma_lon: Option<f64>,
    pub sigma_alt: Option<f64>,
    /// Età delle correzioni e stazione di riferimento.
    pub age: Option<f64>,
    pub station: Option<String>,
}

impl Fix {
    /// σ orizzontale (combinazione di σ lat e σ lon), se il ricevitore manda la GST.
    pub fn sigma_h(&self) -> Option<f64> {
        Some(self.sigma_lat?.hypot(self.sigma_lon?))
    }

    pub fn sigma_v(&self) -> Option<f64> {
        self.sigma_alt
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SkySat {
    pub constellation: String,
    pub prn: u16,
    pub elevation: Option<f64>,
    pub azimuth: Option<f64>,
    pub snr: Option<f64>,
    pub used: bool,
}

/// Mette insieme le frasi di una stessa epoca: la GGA apre l'epoca, GST e GSA la completano.
/// `feed` restituisce l'epoca precedente quando ne comincia una nuova.
#[derive(Debug, Default)]
pub struct Receiver {
    current: Option<Fix>,
    date: Option<(u16, u8, u8)>,
    gsv_pending: BTreeMap<String, Vec<SatView>>,
    gsv_ready: BTreeMap<String, Vec<SatView>>,
    used_prns: BTreeSet<u16>,
    /// Frasi scartate (checksum o campi sbagliati): un collegamento disturbato si vede da qui.
    pub rejected: usize,
}

impl Receiver {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn feed(&mut self, line: &str) -> Option<Fix> {
        let sentence = match nmea::parse(line) {
            Ok(s) => s,
            Err(NmeaError::NotNmea) => return None,
            Err(_) => {
                self.rejected += 1;
                return None;
            }
        };
        match sentence {
            Sentence::Gga(g) => {
                let done = self.current.take();
                self.current = Some(Fix {
                    time: g.time,
                    date: self.date,
                    lat: g.lat,
                    lon: g.lon,
                    h_ell: match (g.altitude, g.geoid_separation) {
                        (Some(a), Some(n)) => Some(a + n),
                        _ => None,
                    },
                    h_msl: g.altitude,
                    solution: g.solution,
                    satellites: g.satellites,
                    hdop: g.hdop,
                    pdop: None,
                    vdop: None,
                    sigma_lat: None,
                    sigma_lon: None,
                    sigma_alt: None,
                    age: g.age,
                    station: g.station,
                });
                done
            }
            Sentence::Gst(s) => {
                if let Some(c) = self
                    .current
                    .as_mut()
                    .filter(|c| (c.time - s.time).abs() < 0.005)
                {
                    c.sigma_lat = s.sigma_lat;
                    c.sigma_lon = s.sigma_lon;
                    c.sigma_alt = s.sigma_alt;
                }
                None
            }
            Sentence::Gsa(a) => {
                // Più GSA per epoca (una per sistema): conta l'ultima, i DOP sono gli stessi.
                for p in a.used_prns {
                    self.used_prns.insert(p);
                }
                if let Some(c) = self.current.as_mut() {
                    c.pdop = a.pdop.or(c.pdop);
                    c.vdop = a.vdop.or(c.vdop);
                    c.hdop = c.hdop.or(a.hdop);
                }
                None
            }
            Sentence::Rmc(r) => {
                self.date = r.date.or(self.date);
                if let Some(c) = self
                    .current
                    .as_mut()
                    .filter(|c| (c.time - r.time).abs() < 0.005)
                {
                    c.date = self.date;
                }
                None
            }
            Sentence::Other(kind) if kind == "GSV" => {
                if let Some(g) = nmea::parse_gsv(line) {
                    let list = self.gsv_pending.entry(g.constellation.clone()).or_default();
                    if g.msg_num <= 1 {
                        list.clear();
                    }
                    list.extend(g.sats);
                    if g.msg_num >= g.total_msgs {
                        let done = std::mem::take(list);
                        self.gsv_ready.insert(g.constellation, done);
                    }
                }
                None
            }
            Sentence::Other(_) => None,
        }
    }

    /// Istantanea corrente dei satelliti in vista per lo Skyplot.
    pub fn skyplot(&self) -> Vec<SkySat> {
        let mut out = Vec::new();
        for sats in self.gsv_ready.values() {
            for s in sats {
                out.push(SkySat {
                    constellation: s.constellation.clone(),
                    prn: s.prn,
                    elevation: s.elevation,
                    azimuth: s.azimuth,
                    snr: s.snr,
                    used: self.used_prns.contains(&s.prn),
                });
            }
        }
        out
    }

    /// L'epoca in corso (completa di quello che è arrivato finora).
    pub fn current(&self) -> Option<&Fix> {
        self.current.as_ref()
    }

    /// Chiude l'epoca in corso (a fine file o quando il collegamento si interrompe).
    pub fn flush(&mut self) -> Option<Fix> {
        self.current.take()
    }
}

/// Regola di accettazione di un layer: quali soluzioni, quale precisione, quante epoche.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Rule {
    pub name: String,
    /// La soluzione peggiore ammessa (Fix > Float > Dgps > Single).
    pub min_solution: Solution,
    pub max_sigma_h: Option<f64>,
    pub max_sigma_v: Option<f64>,
    pub max_pdop: Option<f64>,
    /// Età massima delle correzioni, secondi.
    pub max_age: Option<f64>,
    /// Dispersione massima delle epoche intorno alla media, m: un'epoca saltata o la palina che
    /// si muove non si vedono dalla σ dichiarata dal ricevitore.
    pub max_spread_h: Option<f64>,
    pub max_spread_v: Option<f64>,
    /// Epoche da mediare per un punto.
    pub epochs: usize,
}

impl Rule {
    /// Rilievo di dettaglio: solo fix, σH ≤ 2 cm, σV ≤ 3 cm, correzioni di 10 s al massimo,
    /// media di 5 epoche raccolte entro 2 cm (3 in quota).
    pub fn detail() -> Rule {
        Rule {
            name: "detail".into(),
            min_solution: Solution::Fix,
            max_sigma_h: Some(0.02),
            max_sigma_v: Some(0.03),
            max_pdop: Some(4.0),
            max_age: Some(10.0),
            max_spread_h: Some(0.02),
            max_spread_v: Some(0.03),
            epochs: 5,
        }
    }

    /// Frammenti in ricognizione: fix o float, σH ≤ 10 cm, un'epoca (punto in un tocco).
    pub fn finds() -> Rule {
        Rule {
            name: "finds".into(),
            min_solution: Solution::Float,
            max_sigma_h: Some(0.10),
            max_sigma_v: None,
            max_pdop: Some(6.0),
            max_age: Some(30.0),
            max_spread_h: None,
            max_spread_v: None,
            epochs: 1,
        }
    }

    /// Navigazione o posizione indicativa: qualsiasi soluzione valida.
    pub fn any() -> Rule {
        Rule {
            name: "any".into(),
            min_solution: Solution::Single,
            max_sigma_h: None,
            max_sigma_v: None,
            max_pdop: None,
            max_age: None,
            max_spread_h: None,
            max_spread_v: None,
            epochs: 1,
        }
    }

    /// Perché un'epoca non va bene; vuoto se va bene. Senza GST le soglie di σ non si possono
    /// verificare e l'epoca è rifiutata (meglio saperlo che fidarsi).
    pub fn check(&self, fix: &Fix) -> Vec<Problem> {
        let mut out = Vec::new();
        if fix.solution < self.min_solution {
            out.push(Problem::Solution {
                got: fix.solution,
                need: self.min_solution,
            });
        }
        // Correzioni vecchie: il ricevitore può restare in fix con una σ ottimista mentre deriva.
        if let (Some(max), Some(age)) = (self.max_age, fix.age) {
            if age > max {
                out.push(Problem::Age { got: age, max });
            }
        }
        if let Some(max) = self.max_sigma_h {
            match fix.sigma_h() {
                Some(s) if s <= max => {}
                Some(s) => out.push(Problem::SigmaH { got: s, max }),
                None => out.push(Problem::NoSigma),
            }
        }
        if let Some(max) = self.max_sigma_v {
            match fix.sigma_v() {
                Some(s) if s <= max => {}
                Some(s) => out.push(Problem::SigmaV { got: s, max }),
                None if !out.contains(&Problem::NoSigma) => out.push(Problem::NoSigma),
                None => {}
            }
        }
        if let Some(max) = self.max_pdop {
            // Senza GSA niente PDOP: vale almeno l'HDOP della GGA, che è sempre più piccolo.
            match fix.pdop.or(fix.hdop) {
                Some(p) if p <= max => {}
                Some(p) => out.push(Problem::Pdop { got: p, max }),
                None => out.push(Problem::NoDop),
            }
        }
        out
    }

    /// Perché una media non va bene: le epoche sono più sparse di quanto la regola ammette.
    pub fn check_average(&self, avg: &Average) -> Vec<Problem> {
        let mut out = Vec::new();
        for (got, max) in [
            (Some(avg.spread_h), self.max_spread_h),
            (avg.spread_v, self.max_spread_v),
        ] {
            if let (Some(got), Some(max)) = (got, max) {
                if got > max {
                    out.push(Problem::Spread { got, max });
                }
            }
        }
        out
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub enum Problem {
    Solution { got: Solution, need: Solution },
    SigmaH { got: f64, max: f64 },
    SigmaV { got: f64, max: f64 },
    Pdop { got: f64, max: f64 },
    Age { got: f64, max: f64 },
    Spread { got: f64, max: f64 },
    NoSigma,
    NoDop,
}

impl std::fmt::Display for Problem {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Problem::Solution { got, need } => write!(
                f,
                "solution {} (needs {} or better)",
                got.label(),
                need.label()
            ),
            Problem::SigmaH { got, max } => write!(f, "σH {:.3} m (max {max} m)", got),
            Problem::SigmaV { got, max } => write!(f, "σV {:.3} m (max {max} m)", got),
            Problem::Pdop { got, max } => write!(f, "PDOP {got:.1} (max {max})"),
            Problem::Age { got, max } => write!(f, "corrections {got:.0} s old (max {max} s)"),
            Problem::Spread { got, max } => {
                write!(
                    f,
                    "epochs {got:.3} m apart (max {max} m): hold the pole still"
                )
            }
            Problem::NoDop => write!(f, "the receiver sends no PDOP: turn on the GSA message"),
            Problem::NoSigma => write!(
                f,
                "the receiver sends no precision (GST): turn on the GST message"
            ),
        }
    }
}

/// La media di più epoche accettate: la posizione del punto e quanto le epoche si discostano.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Average {
    pub epochs: usize,
    pub lat: f64,
    pub lon: f64,
    pub h_ell: Option<f64>,
    pub h_msl: Option<f64>,
    /// La soluzione peggiore tra le epoche usate.
    pub solution: Solution,
    /// Dispersione delle epoche intorno alla media (deviazione standard), m.
    pub spread_h: f64,
    pub spread_v: Option<f64>,
    /// σ media dichiarata dal ricevitore, m.
    pub sigma_h: Option<f64>,
    pub sigma_v: Option<f64>,
    /// La peggiore età delle correzioni tra le epoche usate, s.
    pub age: Option<f64>,
    pub pdop: Option<f64>,
    pub satellites: u32,
}

const M_PER_DEG_LAT: f64 = 110_574.0;

fn mean(v: impl Iterator<Item = f64>) -> Option<f64> {
    let (s, n) = v.fold((0.0, 0usize), |(s, n), x| (s + x, n + 1));
    (n > 0).then(|| s / n as f64)
}

/// Media delle epoche (già filtrate con la regola). `None` se la lista è vuota.
pub fn average(fixes: &[Fix]) -> Option<Average> {
    let n = fixes.len();
    if n == 0 {
        return None;
    }
    let lat = mean(fixes.iter().map(|f| f.lat))?;
    let lon = mean(fixes.iter().map(|f| f.lon))?;
    let m_per_deg_lon = M_PER_DEG_LAT * lat.to_radians().cos();
    let spread_h = (fixes
        .iter()
        .map(|f| ((f.lat - lat) * M_PER_DEG_LAT).powi(2) + ((f.lon - lon) * m_per_deg_lon).powi(2))
        .sum::<f64>()
        / n as f64)
        .sqrt();
    let all =
        |get: fn(&Fix) -> Option<f64>| -> Option<Vec<f64>> { fixes.iter().map(get).collect() };
    let h_ell = all(|f| f.h_ell);
    let h_msl = all(|f| f.h_msl);
    let spread_v = h_ell.as_ref().or(h_msl.as_ref()).map(|h| {
        let m = h.iter().sum::<f64>() / n as f64;
        (h.iter().map(|x| (x - m).powi(2)).sum::<f64>() / n as f64).sqrt()
    });
    Some(Average {
        epochs: n,
        lat,
        lon,
        h_ell: h_ell.and_then(|h| mean(h.into_iter())),
        h_msl: h_msl.and_then(|h| mean(h.into_iter())),
        solution: fixes.iter().map(|f| f.solution).min()?,
        spread_h,
        spread_v,
        sigma_h: all(Fix::sigma_h).and_then(|s| mean(s.into_iter())),
        sigma_v: all(Fix::sigma_v).and_then(|s| mean(s.into_iter())),
        age: fixes.iter().filter_map(|f| f.age).reduce(f64::max),
        pdop: all(|f| f.pdop).and_then(|s| mean(s.into_iter())),
        satellites: fixes.iter().map(|f| f.satellites).min()?,
    })
}

/// Un punto misurato secondo una regola: si danno le epoche una alla volta; quando ce ne sono
/// abbastanza di buone, consecutive, il punto è pronto. Un'epoca che non rispetta la regola, o
/// epoche troppo sparse fra loro, fanno ripartire il conteggio (in campo: la palina si è mossa
/// o il fix è caduto).
#[derive(Debug, Clone)]
pub struct Occupation {
    pub rule: Rule,
    good: Vec<Fix>,
    /// L'ultimo motivo per cui un'epoca è stata scartata, da mostrare all'utente.
    pub last_problems: Vec<Problem>,
}

impl Occupation {
    pub fn new(rule: Rule) -> Self {
        Occupation {
            rule,
            good: Vec::new(),
            last_problems: Vec::new(),
        }
    }

    /// Restituisce la media quando le epoche bastano.
    pub fn push(&mut self, fix: Fix) -> Option<Average> {
        let problems = self.rule.check(&fix);
        if !problems.is_empty() {
            self.good.clear();
            self.last_problems = problems;
            return None;
        }
        self.good.push(fix);
        if self.good.len() < self.rule.epochs.max(1) {
            return None;
        }
        let avg = average(&self.good)?;
        self.last_problems = self.rule.check_average(&avg);
        if self.last_problems.is_empty() {
            return Some(avg);
        }
        self.good.clear();
        None
    }

    pub fn collected(&self) -> usize {
        self.good.len()
    }
}
