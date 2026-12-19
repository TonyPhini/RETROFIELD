//! `retrofield check | diff | merge`: prova il core sui progetti `.rgis` veri.
//! `retrofield cloud …`: sincronizzazione con una cartella cloud (vedi `cloud.rs`).
//! `retrofield gnss …`: riassunto di un registro NMEA del ricevitore (vedi `gnss.rs`).
//! `retrofield gnss-sim`, `retrofield ntrip`: prove della catena RTK senza hardware (`rtk.rs`).

mod cloud;
mod gear360;
mod gnss;
mod rtk;

use anyhow::{bail, Context, Result};
use rgis_core::{diff, merge, Change, Project};

const USAGE: &str = "uso:
  retrofield check <progetto.rgis>
  retrofield diff <base.rgis> <altro.rgis> [--json]
  retrofield merge <base.rgis> <locale.rgis> <remoto.rgis> -o <fuso.rgis>
  retrofield gnss <registro.nmea> [detail|finds|any]
";

fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args
        .iter()
        .map(String::as_str)
        .collect::<Vec<_>>()
        .as_slice()
    {
        ["check", path] => check(path),
        ["diff", a, b] => show_diff(a, b, false),
        ["diff", a, b, "--json"] => show_diff(a, b, true),
        ["merge", base, ours, theirs, "-o", out] => run_merge(base, ours, theirs, out),
        ["gnss", path] => gnss::run(path, None),
        ["gnss", path, rule] => gnss::run(path, Some(rule)),
        ["gnss-sim", rest @ ..] => tokio::runtime::Runtime::new()?.block_on(rtk::gnss_sim(rest)),
        ["ntrip", rest @ ..] => tokio::runtime::Runtime::new()?.block_on(rtk::ntrip_cmd(rest)),
        ["cloud", rest @ ..] => tokio::runtime::Runtime::new()?.block_on(cloud::run(rest)),
        ["gear360", rest @ ..] => gear360::run(rest),
        _ => bail!("{USAGE}{}{}{}", rtk::USAGE, cloud::USAGE, gear360::USAGE),
    }
}

fn load(path: &str) -> Result<Project> {
    Project::load(path).with_context(|| format!("apertura di {path}"))
}

/// Legge, riscrive e confronta: il JSON riscritto deve essere uguale all'originale.
fn check(path: &str) -> Result<()> {
    let text = std::fs::read_to_string(path)?;
    let project = Project::from_json(&text)?;
    let original: serde_json::Value = serde_json::from_str(&text)?;
    let rewritten: serde_json::Value = serde_json::from_str(&project.to_json()?)?;

    println!("{}", project.name);
    for (i, map) in project.maps.iter().enumerate() {
        println!("  mappa {i}: {} ({} layer)", map.name, map.layers.len());
        for layer in &map.layers {
            println!(
                "    [{}] {} · {} · {} campi · {} elementi",
                layer.id,
                layer.name,
                layer.dataset.geometry_type,
                layer.dataset.fields.len(),
                layer.dataset.features.len()
            );
        }
    }
    if original != rewritten {
        bail!("ATTENZIONE: il progetto riscritto è diverso dall'originale");
    }
    println!("ok: lettura e riscrittura senza perdite");
    Ok(())
}

fn show_diff(a: &str, b: &str, json: bool) -> Result<()> {
    let changes = diff(&load(a)?, &load(b)?);
    if json {
        println!("{}", serde_json::to_string_pretty(&changes)?);
        return Ok(());
    }
    for change in &changes.changes {
        match change {
            Change::Insert {
                map,
                layer,
                feature,
            } => {
                println!("+ mappa {map} layer {layer} elemento {}", feature.id)
            }
            Change::Delete {
                map,
                layer,
                feature,
            } => {
                println!("- mappa {map} layer {layer} elemento {}", feature.id)
            }
            Change::Update {
                map,
                layer,
                id,
                attrs,
                geometry,
                ..
            } => {
                println!("~ mappa {map} layer {layer} elemento {id}");
                for (name, (old, new)) in attrs {
                    println!("    {name}: {old} → {new}");
                }
                if geometry.is_some() {
                    println!("    geometria modificata");
                }
            }
        }
    }
    let (ins, upd, del) = changes.count();
    println!(
        "{ins} aggiunti, {upd} modificati, {del} cancellati; impostazioni {}",
        if changes.settings_changed {
            "cambiate"
        } else {
            "invariate"
        }
    );
    Ok(())
}

fn run_merge(base: &str, ours: &str, theirs: &str, out: &str) -> Result<()> {
    let outcome = merge(&load(base)?, &load(ours)?, &load(theirs)?);
    outcome.project.save(out)?;
    for r in &outcome.renumbered {
        println!(
            "rinumerato: mappa {} layer {} elemento {} → {}",
            r.map, r.layer, r.old_id, r.new_id
        );
    }
    for c in &outcome.conflicts {
        println!(
            "conflitto {:?} su {}: locale {} · remoto {}",
            c.kind, c.path, c.ours, c.theirs
        );
    }
    println!("scritto {out} ({} conflitti)", outcome.conflicts.len());
    Ok(())
}
