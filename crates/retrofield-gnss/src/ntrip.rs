//! Client NTRIP senza rete: richieste da mandare al caster, lettura della risposta, tabella
//! delle sorgenti (sourcetable), frase GGA da rimandare al caster per le reti VRS e conteggio
//! dei messaggi RTCM 3 ricevuti. Il collegamento vero (TCP) lo fa chi usa il modulo: l'app
//! (`apps/retrofield/src-tauri/src/ntrip.rs`) o il comando `retrofield ntrip`.
//!
//! Riferimenti: NTRIP 1.0 (RTCM 10410.0) e 2.0 (RTCM 10410.1); RTCM 3 (RTCM 10403).

use std::time::Duration;

use serde::Serialize;

/// Dove prendere le correzioni.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Caster {
    pub host: String,
    pub port: u16,
    /// Vuoto: si chiede la tabella delle sorgenti.
    pub mountpoint: String,
    pub user: String,
    pub password: String,
    /// NTRIP 2.0 (HTTP/1.1, risposta spesso a blocchi «chunked») invece di 1.0.
    pub v2: bool,
}

const AGENT: &str = concat!("NTRIP RETROFIELD/", env!("CARGO_PKG_VERSION"));

/// La richiesta HTTP da mandare appena aperto il collegamento. Con `gga` (frase NMEA
/// completa) il caster sa subito dove si è: le reti VRS non mandano niente finché non la
/// ricevono.
pub fn request(c: &Caster, gga: Option<&str>) -> Vec<u8> {
    let mut r = format!(
        "GET /{} HTTP/{}\r\nUser-Agent: {AGENT}\r\n",
        c.mountpoint.trim_start_matches('/'),
        if c.v2 { "1.1" } else { "1.0" }
    );
    if c.v2 {
        r += &format!(
            "Host: {}:{}\r\nNtrip-Version: Ntrip/2.0\r\n",
            c.host, c.port
        );
    }
    if !c.user.is_empty() {
        r += &format!(
            "Authorization: Basic {}\r\n",
            base64(format!("{}:{}", c.user, c.password).as_bytes())
        );
    }
    if let (true, Some(g)) = (c.v2, gga) {
        r += &format!("Ntrip-GGA: {}\r\n", g.trim());
    }
    r += "Connection: close\r\n\r\n";
    // In NTRIP 1.0 la GGA va dopo l'intestazione, come una riga di dati.
    if let (false, Some(g)) = (c.v2, gga) {
        r += g.trim();
        r += "\r\n";
    }
    r.into_bytes()
}

pub fn base64(data: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for c in data.chunks(3) {
        let n = (c[0] as u32) << 16
            | (*c.get(1).unwrap_or(&0) as u32) << 8
            | *c.get(2).unwrap_or(&0) as u32;
        for i in 0..4 {
            if i <= c.len() {
                out.push(T[(n >> (18 - 6 * i) & 63) as usize] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
}

/// Che cosa ha risposto il caster.
#[derive(Debug, Clone, PartialEq)]
pub enum Reply {
    /// Arrivano le correzioni (ICY 200 OK, HTTP 200 con un flusso GNSS).
    Stream { chunked: bool },
    /// Arriva la tabella delle sorgenti (mountpoint sbagliato o non indicato).
    Sourcetable { chunked: bool },
    /// Errore con il codice HTTP: 401 utente o password, 404 mountpoint…
    Error { code: u16, text: String },
}

impl Reply {
    pub fn message(&self) -> String {
        match self {
            Reply::Error { code: 401, .. } => "wrong user name or password (401)".into(),
            Reply::Error { code: 404, .. } => "mountpoint not found (404)".into(),
            Reply::Error { code, text } => format!("caster error {code}: {text}"),
            Reply::Stream { .. } => "streaming".into(),
            Reply::Sourcetable { .. } => "sourcetable".into(),
        }
    }

    /// Il caster non accetta queste credenziali: riprovare da soli non serve, e può far bloccare
    /// l'utente. Tutti gli altri errori possono passare (base spenta un momento, caster riavviato).
    pub fn refused(&self) -> bool {
        matches!(
            self,
            Reply::Error {
                code: 401 | 403,
                ..
            }
        )
    }
}

/// Quanto aspettare prima di richiamare il caster, sempre di più finché non torna: chi richiama
/// di continuo rischia di essere escluso.
#[derive(Debug, Default)]
pub struct Retry {
    failures: u32,
}

impl Retry {
    /// Secondi da aspettare dopo un tentativo andato male o un flusso caduto. `reached`: il caster
    /// ha risposto; se invece manca la rete del telefono si riprova più spesso.
    pub fn wait(&mut self, reached: bool) -> u64 {
        let s = [3, 5, 10, 20, 40, 60][self.failures.min(5) as usize];
        self.failures += 1;
        if reached {
            s
        } else {
            s.min(10)
        }
    }

    /// Le correzioni sono arrivate davvero: la prossima caduta riparte dall'attesa breve.
    pub fn reset(&mut self) {
        self.failures = 0;
    }
}

/// Dopo quanto silenzio un flusso è da considerare perso, anche se nessuno l'ha chiuso: il triplo
/// della pausa più lunga vista finora, fra 8 e 30 secondi. Una base che manda ogni secondo si
/// ricollega presto, una che manda ogni 10 secondi non viene scambiata per morta; prima del
/// secondo blocco di dati si aspetta di più, perché una rete VRS deve calcolare la sua stazione.
#[derive(Debug, Default)]
pub struct Silence {
    blocks: u32,
    longest: Duration,
}

impl Silence {
    /// È arrivato un blocco di dati, dopo tanto dal precedente.
    pub fn data(&mut self, after: Duration) {
        if self.blocks > 0 {
            self.longest = self.longest.max(after);
        }
        self.blocks += 1;
    }

    pub fn patience(&self) -> Duration {
        if self.blocks < 2 {
            return Duration::from_secs(30);
        }
        (self.longest * 3).clamp(Duration::from_secs(8), Duration::from_secs(30))
    }
}

/// Legge l'intestazione della risposta. `None` finché non è arrivata tutta; altrimenti la
/// risposta e quanti byte occupa l'intestazione (dopo ci sono i dati).
pub fn parse_reply(buf: &[u8]) -> Option<(Reply, usize)> {
    // NTRIP 1.0: l'errore è una riga sola, «ERROR - Bad Password», senza riga vuota dopo.
    if let (true, Some(eol)) = (buf.starts_with(b"ERROR"), find(buf, b"\n")) {
        let text = String::from_utf8_lossy(&buf[..eol]).trim().to_string();
        let code = if text.to_ascii_lowercase().contains("password") {
            401
        } else {
            0
        };
        return Some((Reply::Error { code, text }, eol + 1));
    }
    let end = find(buf, b"\r\n\r\n").map(|i| i + 4).or_else(|| {
        // Alcuni caster NTRIP 1.0 mandano solo «ICY 200 OK\r\n» e poi subito i dati.
        buf.starts_with(b"ICY 200 OK\r\n").then_some(12)
    })?;
    let head = String::from_utf8_lossy(&buf[..end]);
    let mut lines = head.lines();
    let status = lines.next().unwrap_or_default().trim();
    let chunked = head
        .lines()
        .any(|l| l.to_ascii_lowercase().replace(' ', "") == "transfer-encoding:chunked");
    let sourcetable = status.starts_with("SOURCETABLE")
        || head
            .lines()
            .any(|l| l.to_ascii_lowercase().replace(' ', "") == "content-type:gnss/sourcetable");
    let code = if status.starts_with("ICY") || status.starts_with("SOURCETABLE") {
        status
            .split_whitespace()
            .nth(1)
            .and_then(|c| c.parse().ok())
    } else if status.starts_with("HTTP/") {
        status
            .split_whitespace()
            .nth(1)
            .and_then(|c| c.parse().ok())
    } else {
        None
    };
    let reply = match code {
        Some(200) if sourcetable => Reply::Sourcetable { chunked },
        Some(200) => Reply::Stream { chunked },
        Some(code) => Reply::Error {
            code,
            text: status.splitn(3, ' ').nth(2).unwrap_or_default().to_string(),
        },
        None => Reply::Error {
            code: 0,
            text: format!("not an NTRIP caster ({status:?})"),
        },
    };
    Some((reply, end))
}

fn find(hay: &[u8], needle: &[u8]) -> Option<usize> {
    hay.windows(needle.len()).position(|w| w == needle)
}

/// Toglie la codifica «chunked» di HTTP/1.1 (NTRIP 2.0): si passano i byte come arrivano,
/// escono solo i dati.
#[derive(Debug, Default)]
pub struct Dechunker {
    buf: Vec<u8>,
    /// Byte che mancano al blocco in corso (più i due di «\r\n» finali).
    left: usize,
    pub finished: bool,
}

impl Dechunker {
    pub fn push(&mut self, data: &[u8]) -> Vec<u8> {
        self.buf.extend_from_slice(data);
        let mut out = Vec::new();
        loop {
            if self.left > 0 {
                let take = self.left.min(self.buf.len());
                let data: Vec<u8> = self.buf.drain(..take).collect();
                // Gli ultimi due byte del blocco sono «\r\n», non dati.
                let data_left = self.left.saturating_sub(2);
                out.extend_from_slice(&data[..take.min(data_left)]);
                self.left -= take;
                if self.left > 0 {
                    return out;
                }
            }
            let Some(eol) = find(&self.buf, b"\r\n") else {
                return out;
            };
            let line = String::from_utf8_lossy(&self.buf[..eol]).to_string();
            self.buf.drain(..eol + 2);
            let size =
                usize::from_str_radix(line.split(';').next().unwrap_or("").trim(), 16).unwrap_or(0);
            if size == 0 {
                self.finished = true;
                return out;
            }
            self.left = size + 2;
        }
    }
}

/// Una riga STR della tabella delle sorgenti.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Mount {
    pub name: String,
    pub identifier: String,
    /// Formato e messaggi (per esempio «RTCM 3.2», «1004(1),1005(10),…»).
    pub format: String,
    pub details: String,
    /// GPS+GLO+GAL+BDS…
    pub systems: String,
    pub network: String,
    pub country: String,
    pub lat: Option<f64>,
    pub lon: Option<f64>,
    /// Il caster vuole la GGA (reti VRS).
    pub needs_gga: bool,
    /// Soluzione di rete (VRS, MAC…) invece di una base singola.
    pub network_solution: bool,
    pub authentication: String,
}

/// Le sorgenti della tabella (solo le righe STR).
pub fn parse_sourcetable(text: &str) -> Vec<Mount> {
    text.lines()
        .filter(|l| l.starts_with("STR;"))
        .map(|l| {
            let f: Vec<&str> = l.split(';').collect();
            let s = |i: usize| f.get(i).map(|v| v.trim().to_string()).unwrap_or_default();
            Mount {
                name: s(1),
                identifier: s(2),
                format: s(3),
                details: s(4),
                systems: s(6),
                network: s(7),
                country: s(8),
                lat: s(9).parse().ok(),
                lon: s(10).parse().ok(),
                needs_gga: s(11) == "1",
                network_solution: s(12) == "1",
                authentication: s(15),
            }
        })
        .collect()
}

/// Frase GGA da mandare al caster: posizione approssimata (quella del ricevitore o del
/// telefono), ora UTC in secondi dall'inizio del giorno.
pub fn gga(lat: f64, lon: f64, h_msl: f64, utc_seconds: f64, satellites: u32) -> String {
    let t = utc_seconds.rem_euclid(86400.0);
    let (hh, mm, ss) = ((t / 3600.0) as u32, ((t % 3600.0) / 60.0) as u32, t % 60.0);
    let dm = |deg: f64, width: usize| {
        let a = deg.abs();
        let d = a.trunc();
        format!("{:0width$}{:07.4}", d as u32, (a - d) * 60.0, width = width)
    };
    let body = format!(
        "GPGGA,{hh:02}{mm:02}{ss:05.2},{},{},{},{},1,{satellites:02},1.0,{h_msl:.1},M,0.0,M,,",
        dm(lat, 2),
        if lat < 0.0 { 'S' } else { 'N' },
        dm(lon, 3),
        if lon < 0.0 { 'W' } else { 'E' },
    );
    let sum = body.bytes().fold(0u8, |a, b| a ^ b);
    format!("${body}*{sum:02X}")
}

/// Conta i messaggi RTCM 3 in un flusso (anche spezzato a caso): tipo, numero, errori di CRC.
/// Serve a mostrare che cosa arriva dal caster («1005, 1077, 1087…») e a capire se il
/// collegamento è pulito; i byte vanno comunque passati al ricevitore così come sono.
#[derive(Debug, Default)]
pub struct RtcmCounter {
    buf: Vec<u8>,
    pub frames: u64,
    pub bad_crc: u64,
    /// Tipo di messaggio → quanti.
    pub types: std::collections::BTreeMap<u16, u64>,
    /// Identificativo della stazione dall'ultimo 1005/1006 e posizione ECEF (m).
    pub station: Option<(u16, [f64; 3])>,
}

impl RtcmCounter {
    pub fn push(&mut self, data: &[u8]) {
        self.buf.extend_from_slice(data);
        loop {
            let Some(start) = self.buf.iter().position(|&b| b == 0xD3) else {
                self.buf.clear();
                return;
            };
            self.buf.drain(..start);
            if self.buf.len() < 6 {
                return;
            }
            let len = ((self.buf[1] as usize & 0x03) << 8) | self.buf[2] as usize;
            if self.buf[1] & 0xFC != 0 {
                // Non è l'inizio di un messaggio: si va avanti di un byte.
                self.buf.drain(..1);
                continue;
            }
            let total = 3 + len + 3;
            if self.buf.len() < total {
                return;
            }
            let crc = crc24q(&self.buf[..3 + len]);
            let given = (self.buf[3 + len] as u32) << 16
                | (self.buf[4 + len] as u32) << 8
                | self.buf[5 + len] as u32;
            if crc != given {
                self.bad_crc += 1;
                self.buf.drain(..1);
                continue;
            }
            let payload = self.buf[3..3 + len].to_vec();
            self.buf.drain(..total);
            if payload.len() >= 2 {
                let kind = (payload[0] as u16) << 4 | (payload[1] as u16) >> 4;
                self.frames += 1;
                *self.types.entry(kind).or_default() += 1;
                if (kind == 1005 || kind == 1006) && payload.len() >= 19 {
                    self.station = Some(station_position(&payload));
                }
            }
        }
    }

    /// «1005×2, 1077×30…»
    pub fn summary(&self) -> String {
        self.types
            .iter()
            .map(|(t, n)| format!("{t}×{n}"))
            .collect::<Vec<_>>()
            .join(", ")
    }
}

fn bits(p: &[u8], start: usize, len: usize) -> u64 {
    (start..start + len).fold(0u64, |v, i| v << 1 | ((p[i / 8] >> (7 - i % 8)) & 1) as u64)
}

fn signed(p: &[u8], start: usize, len: usize) -> i64 {
    let v = bits(p, start, len) as i64;
    if v & (1 << (len - 1)) != 0 {
        v - (1 << len)
    } else {
        v
    }
}

/// Messaggio 1005/1006: stazione e coordinate ECEF del punto di riferimento (0,0001 m).
fn station_position(p: &[u8]) -> (u16, [f64; 3]) {
    let id = bits(p, 12, 12) as u16;
    let x = signed(p, 34, 38) as f64 * 1e-4;
    let y = signed(p, 74, 38) as f64 * 1e-4;
    let z = signed(p, 114, 38) as f64 * 1e-4;
    (id, [x, y, z])
}

/// CRC-24Q dei messaggi RTCM 3.
pub fn crc24q(data: &[u8]) -> u32 {
    let mut crc: u32 = 0;
    for &b in data {
        crc ^= (b as u32) << 16;
        for _ in 0..8 {
            crc <<= 1;
            if crc & 0x0100_0000 != 0 {
                crc ^= 0x0186_4CFB;
            }
        }
    }
    crc & 0x00FF_FFFF
}

/// Un messaggio RTCM 3 completo (intestazione, dati, CRC): per i test e il ricevitore simulato.
pub fn rtcm_frame(payload: &[u8]) -> Vec<u8> {
    let mut f = vec![0xD3, (payload.len() >> 8) as u8 & 0x03, payload.len() as u8];
    f.extend_from_slice(payload);
    let crc = crc24q(&f);
    f.extend_from_slice(&[(crc >> 16) as u8, (crc >> 8) as u8, crc as u8]);
    f
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_like_rfc4648() {
        assert_eq!(base64(b""), "");
        assert_eq!(base64(b"f"), "Zg==");
        assert_eq!(base64(b"fo"), "Zm8=");
        assert_eq!(base64(b"foo"), "Zm9v");
        assert_eq!(base64(b"user:pass"), "dXNlcjpwYXNz");
    }

    #[test]
    fn request_v1_and_v2() {
        let mut c = Caster {
            host: "caster.example".into(),
            port: 2101,
            mountpoint: "VRS_3_4G".into(),
            user: "user".into(),
            password: "pass".into(),
            v2: false,
        };
        let g = gga(42.5, 12.1, 300.0, 3600.0, 12);
        let r = String::from_utf8(request(&c, Some(&g))).unwrap();
        assert!(r.starts_with("GET /VRS_3_4G HTTP/1.0\r\n"));
        assert!(r.contains("Authorization: Basic dXNlcjpwYXNz\r\n"));
        assert!(r.ends_with(&format!("\r\n\r\n{g}\r\n")));
        c.v2 = true;
        let r = String::from_utf8(request(&c, Some(&g))).unwrap();
        assert!(r.starts_with("GET /VRS_3_4G HTTP/1.1\r\n"));
        assert!(r.contains("Ntrip-Version: Ntrip/2.0\r\n"));
        assert!(r.contains("Host: caster.example:2101\r\n"));
        assert!(r.contains(&format!("Ntrip-GGA: {g}\r\n")));
        assert!(r.ends_with("\r\n\r\n"));
    }

    #[test]
    fn gga_checksum_and_format() {
        let g = gga(
            42.416_666_67,
            12.104_166_67,
            310.26,
            12.0 * 3600.0 + 34.0 * 60.0 + 56.78,
            9,
        );
        assert!(
            g.starts_with("$GPGGA,123456.78,4225.0000,N,01206.2500,E,1,09,1.0,310.3,M"),
            "{g}"
        );
        // La frase si rilegge con il nostro lettore NMEA (checksum compreso).
        assert!(crate::nmea::parse(&g).is_ok(), "{g}");
        let s = gga(-33.5, -70.25, 0.0, 0.0, 5);
        assert!(s.contains(",3330.0000,S,07015.0000,W,"), "{s}");
    }

    #[test]
    fn replies() {
        let (r, n) = parse_reply(b"ICY 200 OK\r\n\xD3\x00").unwrap();
        assert_eq!(r, Reply::Stream { chunked: false });
        assert_eq!(n, 12);
        let v2 = b"HTTP/1.1 200 OK\r\nNtrip-Version: Ntrip/2.0\r\nContent-Type: gnss/data\r\nTransfer-Encoding: chunked\r\n\r\nxx";
        assert_eq!(
            parse_reply(v2).unwrap(),
            (Reply::Stream { chunked: true }, v2.len() - 2)
        );
        let st = b"SOURCETABLE 200 OK\r\nContent-Type: text/plain\r\n\r\nSTR;";
        assert_eq!(
            parse_reply(st).unwrap().0,
            Reply::Sourcetable { chunked: false }
        );
        let st2 = b"HTTP/1.1 200 OK\r\nContent-Type: gnss/sourcetable\r\n\r\n";
        assert_eq!(
            parse_reply(st2).unwrap().0,
            Reply::Sourcetable { chunked: false }
        );
        let e = parse_reply(b"HTTP/1.0 401 Unauthorized\r\n\r\n").unwrap().0;
        assert_eq!(e.message(), "wrong user name or password (401)");
        assert!(e.refused());
        assert!(parse_reply(b"HTTP/1.1 200 OK\r\nContent-").is_none());
        let (old, n) = parse_reply(b"ERROR - Bad Password\r\n").unwrap();
        assert_eq!(
            (old.message().as_str(), n),
            ("wrong user name or password (401)", 22)
        );
        assert!(old.refused());
        for passing in [
            &b"ERROR - Mount Point Invalid\r\n"[..],
            b"HTTP/1.0 503 Busy\r\n\r\n",
            b"HTTP/1.1 404 Not Found\r\n\r\n",
        ] {
            assert!(!parse_reply(passing).unwrap().0.refused());
        }
    }

    #[test]
    fn retries_slow_down_and_start_over() {
        let mut r = Retry::default();
        assert_eq!(
            (0..8).map(|_| r.wait(true)).collect::<Vec<_>>(),
            [3, 5, 10, 20, 40, 60, 60, 60]
        );
        // Senza rete il caster non viene toccato: si riprova ogni 10 s al massimo.
        assert_eq!(r.wait(false), 10);
        r.reset();
        assert_eq!(r.wait(true), 3);
    }

    #[test]
    fn silence_depends_on_the_rate_of_the_base() {
        let after = |blocks: usize, every_ms: u64| {
            let mut s = Silence::default();
            for _ in 0..blocks {
                s.data(Duration::from_millis(every_ms));
            }
            s.patience().as_secs()
        };
        assert_eq!(after(0, 0), 30);
        // Il primo blocco può arrivare tardi (VRS): non conta come pausa.
        assert_eq!(after(1, 25_000), 30);
        assert_eq!(after(20, 1_000), 8);
        assert_eq!(after(20, 5_000), 15);
        assert_eq!(after(20, 10_000), 30);
    }

    #[test]
    fn dechunk_in_pieces() {
        let body = b"5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n";
        for split in 1..body.len() {
            let mut d = Dechunker::default();
            let mut out = d.push(&body[..split]);
            out.extend(d.push(&body[split..]));
            assert_eq!(out, b"hello world", "split at {split}");
            assert!(d.finished);
        }
    }

    #[test]
    fn sourcetable() {
        let t = "SOURCETABLE 200 OK\r\nCAS;caster;2101;X;Y;0;ITA;0;0;0\r\nSTR;VRS_3_4G;VRS;RTCM 3.2;1004(1),1005(10);2;GPS+GLO+GAL;NET;ITA;42.50;12.10;1;1;sNTRIP;none;B;N;9600;\r\nSTR;BASE1;Base;RTCM 3.3;1077(1);2;GPS;;ITA;43.0;11.0;0;0;x;none;N;N;0;\r\nENDSOURCETABLE\r\n";
        let m = parse_sourcetable(t);
        assert_eq!(m.len(), 2);
        assert_eq!(m[0].name, "VRS_3_4G");
        assert!(m[0].needs_gga && m[0].network_solution);
        assert_eq!(m[0].lat, Some(42.5));
        assert_eq!(m[0].authentication, "B");
        assert!(!m[1].needs_gga);
    }

    /// Un 1005 costruito a mano: stazione 2003, ECEF di un punto vicino a Roma.
    fn msg1005(id: u16, xyz: [f64; 3]) -> Vec<u8> {
        let mut bitsv: Vec<bool> = Vec::new();
        let mut put = |v: i64, len: usize| {
            for i in (0..len).rev() {
                bitsv.push((v >> i) & 1 == 1);
            }
        };
        put(1005, 12);
        put(id as i64, 12);
        put(0, 6); // ITRF realization year
        put(0b1000, 4); // GPS, GLO, GAL, reference station
        put((xyz[0] * 1e4).round() as i64, 38);
        put(0, 2); // single receiver osc. + reserved
        put((xyz[1] * 1e4).round() as i64, 38);
        put(0, 2); // quarter cycle indicator
        put((xyz[2] * 1e4).round() as i64, 38);
        let mut out = vec![0u8; bitsv.len().div_ceil(8)];
        for (i, b) in bitsv.iter().enumerate() {
            if *b {
                out[i / 8] |= 1 << (7 - i % 8);
            }
        }
        out
    }

    #[test]
    fn rtcm_frames_split_anywhere() {
        let xyz = [4642000.1234, 1028000.5678, 4236000.9012];
        let mut stream = vec![0x00, 0xD3, 0x55]; // rumore, anche con un falso 0xD3
        stream.extend(rtcm_frame(&msg1005(2003, xyz)));
        stream.extend(rtcm_frame(&[0x43, 0x50, 0, 0, 0, 0])); // 1077
        let mut bad = rtcm_frame(&[0x43, 0x50, 1, 2, 3]);
        let last = bad.len() - 1;
        bad[last] ^= 0xFF;
        stream.extend(bad);
        stream.extend(rtcm_frame(&[0x43, 0xF0, 9, 9])); // 1087
        for split in [1, 5, 17, 30] {
            let mut c = RtcmCounter::default();
            c.push(&stream[..split]);
            c.push(&stream[split..]);
            assert_eq!(c.frames, 3, "split {split}");
            assert_eq!(c.summary(), "1005×1, 1077×1, 1087×1");
            assert!(c.bad_crc >= 1);
            let (id, p) = c.station.unwrap();
            assert_eq!(id, 2003);
            for k in 0..3 {
                assert!((p[k] - xyz[k]).abs() < 1e-4, "{p:?}");
            }
        }
    }
}
