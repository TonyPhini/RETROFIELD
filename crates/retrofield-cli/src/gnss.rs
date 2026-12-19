//! `retrofield gnss <registro.nmea> [detail|finds|any]`: riassume un registro NMEA del
//! ricevitore (soluzioni, precisione, epoche accettate dalla regola, media). Serve a provare un
//! ricevitore collegato al computer prima di usarlo con l'app.

use std::collections::BTreeMap;

use anyhow::{bail, Context, Result};
use retrofield_gnss::{average, Receiver, Rule, Solution};

pub fn run(path: &str, rule: Option<&str>) -> Result<()> {
    let rule = match rule.unwrap_or("finds") {
        "detail" => Rule::detail(),
        "finds" => Rule::finds(),
        "any" => Rule::any(),
        other => bail!("regola sconosciuta {other:?}: detail, finds o any"),
    };
    let text = std::fs::read_to_string(path).with_context(|| format!("lettura di {path}"))?;
    let mut rx = Receiver::new();
    let mut fixes: Vec<_> = text.lines().filter_map(|l| rx.feed(l)).collect();
    fixes.extend(rx.flush());
    if fixes.is_empty() {
        bail!("nessuna posizione (GGA) nel file: il ricevitore manda NMEA?");
    }

    let mut by_solution: BTreeMap<Solution, usize> = BTreeMap::new();
    for f in &fixes {
        *by_solution.entry(f.solution).or_default() += 1;
    }
    println!("epoche: {}  frasi scartate: {}", fixes.len(), rx.rejected);
    for (s, n) in by_solution.iter().rev() {
        println!("  {:<8} {n}", s.label());
    }
    let with_gst = fixes.iter().filter(|f| f.sigma_h().is_some()).count();
    if with_gst == 0 {
        println!("attenzione: nessuna GST, la precisione non è nota (attivare il messaggio GST nel ricevitore)");
    }

    let good: Vec<_> = fixes
        .iter()
        .filter(|f| rule.check(f).is_empty())
        .cloned()
        .collect();
    println!(
        "regola «{}»: {} epoche accettate su {}",
        rule.name,
        good.len(),
        fixes.len()
    );
    if let Some(first_bad) = fixes.iter().find(|f| !rule.check(f).is_empty()) {
        let why: Vec<String> = rule
            .check(first_bad)
            .iter()
            .map(ToString::to_string)
            .collect();
        println!("  esempio di epoca scartata: {}", why.join("; "));
    }
    if let Some(a) = average(&good) {
        println!("media delle epoche accettate:");
        println!("  lat {:.9}  lon {:.9}", a.lat, a.lon);
        if let (Some(he), Some(hm)) = (a.h_ell, a.h_msl) {
            println!("  quota ellissoidica {he:.3} m, sul livello del mare (geoide del ricevitore) {hm:.3} m");
        }
        println!(
            "  dispersione orizzontale {:.3} m{}",
            a.spread_h,
            a.spread_v
                .map(|v| format!(", verticale {v:.3} m"))
                .unwrap_or_default()
        );
        if let Some(s) = a.sigma_h {
            println!(
                "  σ dichiarata dal ricevitore: H {s:.3} m{}",
                a.sigma_v
                    .map(|v| format!(", V {v:.3} m"))
                    .unwrap_or_default()
            );
        }
        println!(
            "  soluzione peggiore usata: {}, satelliti minimi: {}",
            a.solution.label(),
            a.satellites
        );
    }
    Ok(())
}
