//! Prove della catena RTK senza hardware.
//!
//! `retrofield gnss-sim [porta] [lat lon]`: un ricevitore RTK finto in rete (TCP), come il
//! un controller da campo (es. Raspberry Pi) o un ricevitore Wi-Fi. Manda NMEA (GGA, GSA, GST, RMC) una volta
//! al secondo e legge le correzioni RTCM: senza correzioni è in soluzione singola, quando
//! arrivano passa a float e poi a fix, se smettono torna indietro. L'app ci si collega con
//! «Network receiver» (indirizzo del Mac, porta 10110).
//!
//! `retrofield ntrip <host> <porta> [mountpoint [utente password]] [--v2] [--to host:porta]`:
//! senza mountpoint stampa la tabella delle sorgenti; con il mountpoint riceve le correzioni
//! per 30 secondi e dice quali messaggi arrivano; con `--to` le passa a un ricevitore in rete
//! (per esempio `gnss-sim`).

use std::time::{Duration, Instant};

use anyhow::{bail, Context, Result};
use retrofield_gnss::ntrip::{self, Caster, Dechunker, Reply, RtcmCounter};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

pub const USAGE: &str = "  retrofield gnss-sim [porta] [lat lon]
  retrofield ntrip <host> <porta> [mountpoint [utente password]] [--v2] [--to host:porta]
";

// --- ricevitore simulato ------------------------------------------------------

fn nmea(body: &str) -> String {
    let sum = body.bytes().fold(0u8, |a, b| a ^ b);
    format!("${body}*{sum:02X}\r\n")
}

fn dm(deg: f64, width: usize) -> String {
    let a = deg.abs();
    let d = a.trunc();
    format!(
        "{:0width$}{:010.7}",
        d as u32,
        (a - d) * 60.0,
        width = width
    )
}

/// Le frasi di un'epoca. `quality` come nella GGA: 1 singola, 5 float, 4 fix.
fn epoch(t: f64, lat: f64, lon: f64, quality: u8, sigma: f64, age: Option<f64>) -> String {
    let (hh, mm, ss) = (
        (t / 3600.0) as u32 % 24,
        ((t % 3600.0) / 60.0) as u32,
        t % 60.0,
    );
    let time = format!("{hh:02}{mm:02}{ss:05.2}");
    let ns = if lat < 0.0 { 'S' } else { 'N' };
    let ew = if lon < 0.0 { 'W' } else { 'E' };
    let (la, lo) = (dm(lat, 2), dm(lon, 3));
    let age = age.map(|a| format!("{a:.1}")).unwrap_or_default();
    let station = if age.is_empty() { "" } else { "0001" };
    let mut out = nmea(&format!(
        "GNGGA,{time},{la},{ns},{lo},{ew},{quality},18,0.7,251.080,M,48.920,M,{age},{station}"
    ));
    out += &nmea("GNGSA,A,3,02,05,07,09,13,15,18,20,29,30,,,1.4,0.7,1.2,1");
    out += &nmea(&format!(
        "GNGST,{time},{:.3},{:.3},{:.3},0.0,{:.3},{:.3},{:.3}",
        sigma * 3.0,
        sigma * 2.0,
        sigma * 1.5,
        sigma * 0.7,
        sigma * 0.7,
        sigma * 1.6
    ));
    out += &nmea(&format!(
        "GNRMC,{time},A,{la},{ns},{lo},{ew},0.0,0.0,021126,,,R,V"
    ));
    out
}

/// Rumore pseudo-casuale in [-1, 1] (senza dipendenze).
struct Noise(u64);
impl Noise {
    fn next(&mut self) -> f64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 % 2_000_001) as f64 / 1_000_000.0 - 1.0
    }
}

async fn serve(mut s: TcpStream, lat: f64, lon: f64) -> Result<()> {
    let peer = s.peer_addr()?;
    println!("{peer}: collegato");
    let (mut r, mut w) = s.split();
    let mut counter = RtcmCounter::default();
    let mut last_rtcm: Option<Instant> = None;
    let mut first_rtcm: Option<Instant> = None;
    let mut noise = Noise(0x9E37_79B9_7F4A_7C15);
    let mut tick = tokio::time::interval(Duration::from_secs(1));
    let mut buf = [0u8; 4096];
    let start = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)?
        .as_secs_f64();
    let mut n = 0.0;
    loop {
        tokio::select! {
            _ = tick.tick() => {
                let fresh = last_rtcm.is_some_and(|t| t.elapsed() < Duration::from_secs(10));
                if !fresh { first_rtcm = None; }
                let (q, sigma) = match (fresh, first_rtcm.map(|t| t.elapsed().as_secs())) {
                    (true, Some(s)) if s >= 5 => (4, 0.008),
                    (true, _) => (5, 0.12),
                    _ => (1, 1.5),
                };
                let m = 1.0 / 111_000.0;
                let la = lat + noise.next() * sigma * m;
                let lo = lon + noise.next() * sigma * m / lat.to_radians().cos();
                let age = last_rtcm.filter(|_| fresh).map(|t| t.elapsed().as_secs_f64());
                w.write_all(epoch((start + n) % 86400.0, la, lo, q, sigma, age).as_bytes()).await?;
                n += 1.0;
            }
            got = r.read(&mut buf) => {
                let k = got?;
                if k == 0 { break; }
                let before = counter.frames;
                counter.push(&buf[..k]);
                if counter.frames > before {
                    last_rtcm = Some(Instant::now());
                    first_rtcm.get_or_insert(Instant::now());
                    println!("{peer}: RTCM {} messaggi ({})", counter.frames, counter.summary());
                } else if buf[..k].starts_with(b"#") {
                    println!("{peer}: comando {}", String::from_utf8_lossy(&buf[..k]).trim());
                }
            }
        }
    }
    println!("{peer}: scollegato");
    Ok(())
}

pub async fn gnss_sim(args: &[&str]) -> Result<()> {
    let port: u16 = args
        .first()
        .map(|p| p.parse())
        .transpose()?
        .unwrap_or(10110);
    let (lat, lon) = match args {
        [_, la, lo] => (la.parse()?, lo.parse()?),
        // Necropoli di Monterozzi, Tarquinia (solo un punto di prova).
        _ => (42.2486, 11.7711),
    };
    let listener = TcpListener::bind(("0.0.0.0", port))
        .await
        .with_context(|| format!("porta {port} occupata o non permessa"))?;
    println!(
        "ricevitore simulato su tcp/{port} intorno a {lat}, {lon}: in attesa (Ctrl-C per uscire)"
    );
    loop {
        let (s, _) = listener.accept().await?;
        tokio::spawn(async move {
            if let Err(e) = serve(s, lat, lon).await {
                eprintln!("errore: {e}");
            }
        });
    }
}

// --- client NTRIP da terminale -----------------------------------------------

pub async fn ntrip_cmd(args: &[&str]) -> Result<()> {
    let v2 = args.contains(&"--v2");
    let to = args
        .iter()
        .position(|a| *a == "--to")
        .and_then(|i| args.get(i + 1))
        .map(|s| s.to_string());
    let pos: Vec<&str> = args
        .iter()
        .enumerate()
        .filter(|(i, a)| !a.starts_with("--") && (*i == 0 || args[i - 1] != "--to"))
        .map(|(_, a)| *a)
        .collect();
    let (host, port) = match pos.as_slice() {
        [h, p, ..] => (h.to_string(), p.parse::<u16>().context("porta")?),
        _ => bail!("uso:\n{USAGE}"),
    };
    let c = Caster {
        host,
        port,
        mountpoint: pos.get(2).map(|s| s.to_string()).unwrap_or_default(),
        user: pos.get(3).map(|s| s.to_string()).unwrap_or_default(),
        password: pos.get(4).map(|s| s.to_string()).unwrap_or_default(),
        v2,
    };
    // Per le reti VRS: una posizione nel centro Italia.
    let gga = ntrip::gga(42.2486, 11.7711, 150.0, 43_200.0, 12);
    let mut s = tokio::time::timeout(
        Duration::from_secs(10),
        TcpStream::connect((c.host.as_str(), c.port)),
    )
    .await
    .context("il caster non risponde")??;
    s.write_all(&ntrip::request(&c, Some(&gga))).await?;
    let mut buf = Vec::new();
    let mut chunk = [0u8; 8192];
    let (reply, head) = loop {
        if let Some(r) = ntrip::parse_reply(&buf) {
            break r;
        }
        let n = tokio::time::timeout(Duration::from_secs(10), s.read(&mut chunk)).await??;
        if n == 0 {
            bail!(
                "il caster ha chiuso il collegamento: {:?}",
                String::from_utf8_lossy(&buf)
            );
        }
        buf.extend_from_slice(&chunk[..n]);
    };
    let mut body = buf.split_off(head);
    match reply {
        Reply::Error { .. } => bail!("{}", reply.message()),
        Reply::Sourcetable { chunked } => {
            loop {
                match tokio::time::timeout(Duration::from_secs(10), s.read(&mut chunk)).await {
                    Ok(Ok(n)) if n > 0 => body.extend_from_slice(&chunk[..n]),
                    _ => break,
                }
                if !chunked && body.windows(14).any(|w| w == b"ENDSOURCETABLE") {
                    break;
                }
            }
            let body = if chunked {
                Dechunker::default().push(&body)
            } else {
                body
            };
            let mounts = ntrip::parse_sourcetable(&String::from_utf8_lossy(&body));
            println!("{} mountpoint:", mounts.len());
            for m in mounts {
                println!(
                    "  {:<20} {:<10} {:<16} {}{}{}",
                    m.name,
                    m.format,
                    m.systems,
                    m.country,
                    m.lat
                        .zip(m.lon)
                        .map(|(a, o)| format!(" {a:.2},{o:.2}"))
                        .unwrap_or_default(),
                    if m.needs_gga { "  (vuole la GGA)" } else { "" }
                );
            }
        }
        Reply::Stream { chunked } => {
            let mut fwd = match &to {
                Some(addr) => Some(
                    TcpStream::connect(addr.as_str())
                        .await
                        .with_context(|| format!("collegamento a {addr}"))?,
                ),
                None => None,
            };
            println!(
                "correzioni da {}:{}/{} per 30 s…",
                c.host, c.port, c.mountpoint
            );
            let mut dechunk = Dechunker::default();
            let mut counter = RtcmCounter::default();
            let mut bytes = 0usize;
            let start = Instant::now();
            let mut last_print = Instant::now();
            while start.elapsed() < Duration::from_secs(30) {
                let data = if chunked {
                    dechunk.push(&body)
                } else {
                    std::mem::take(&mut body)
                };
                body.clear();
                bytes += data.len();
                counter.push(&data);
                if let Some(f) = fwd.as_mut() {
                    // Il ricevitore manda NMEA: lo si ignora, qui interessa solo passargli l'RTCM.
                    f.write_all(&data).await?;
                    let mut sink = [0u8; 4096];
                    let _ = tokio::time::timeout(Duration::from_millis(1), f.read(&mut sink)).await;
                }
                if last_print.elapsed() > Duration::from_secs(5) {
                    last_print = Instant::now();
                    println!(
                        "  {bytes} byte, {} messaggi: {}",
                        counter.frames,
                        counter.summary()
                    );
                }
                match tokio::time::timeout(Duration::from_secs(10), s.read(&mut chunk)).await {
                    Ok(Ok(n)) if n > 0 => body.extend_from_slice(&chunk[..n]),
                    _ => break,
                }
            }
            println!(
                "totale: {bytes} byte, {} messaggi, {} CRC sbagliati",
                counter.frames, counter.bad_crc
            );
            println!("  {}", counter.summary());
            if let Some((id, p)) = counter.station {
                println!("  stazione {id}, ECEF {:.3} {:.3} {:.3}", p[0], p[1], p[2]);
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use retrofield_gnss::{Receiver, Solution};

    #[test]
    fn simulated_epoch_reads_back() {
        let text = epoch(45_296.0, 42.2486, 11.7711, 4, 0.008, Some(1.0));
        let mut rx = Receiver::new();
        for l in text.lines() {
            assert!(rx.feed(l).is_empty());
        }
        assert_eq!(rx.rejected, 0, "{text}");
        let f = rx.flush().unwrap();
        assert_eq!(f.solution, Solution::Fix);
        assert!((f.lat - 42.2486).abs() < 1e-8 && (f.lon - 11.7711).abs() < 1e-8);
        assert!(f.sigma_h().unwrap() < 0.02);
        assert_eq!(f.pdop, Some(1.4));
        assert_eq!(f.station.as_deref(), Some("0001"));
    }
}
