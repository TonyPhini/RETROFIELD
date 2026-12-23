//! Frasi NMEA d'esempio (con checksum veri) e un'occupazione simulata a Sutri.

use retrofield_gnss::nmea::{parse, with_checksum, Sentence};
use retrofield_gnss::{average, NmeaError, Occupation, Problem, Receiver, Rule, Solution};

#[test]
fn parses_a_published_gga_and_rmc() {
    // Esempio diffuso nella documentazione NMEA, con il suo checksum originale.
    let Sentence::Gga(g) =
        parse("$GPGGA,092750.000,5321.6802,N,00630.3372,W,1,8,1.03,61.7,M,55.2,M,,*76").unwrap()
    else {
        panic!("non è una GGA");
    };
    assert_eq!(g.solution, Solution::Single);
    assert!((g.lat - (53.0 + 21.6802 / 60.0)).abs() < 1e-12);
    assert!((g.lon + (6.0 + 30.3372 / 60.0)).abs() < 1e-12);
    assert_eq!(g.satellites, 8);
    assert_eq!(g.altitude, Some(61.7));
    assert_eq!(g.geoid_separation, Some(55.2));
    assert_eq!(g.time, 9.0 * 3600.0 + 27.0 * 60.0 + 50.0);

    let Sentence::Rmc(r) =
        parse("$GPRMC,092750.000,A,5321.6802,N,00630.3372,W,0.02,31.66,280511,,,A*43").unwrap()
    else {
        panic!("non è una RMC");
    };
    assert!(r.valid);
    assert_eq!(r.date, Some((2011, 5, 28)));
}

#[test]
fn rejects_wrong_checksums_and_ignores_other_sentences() {
    assert!(matches!(
        parse("$GPGGA,092750.000,5321.6802,N,00630.3372,W,1,8,1.03,61.7,M,55.2,M,,*77"),
        Err(NmeaError::Checksum { .. })
    ));
    assert_eq!(
        parse(&with_checksum("GPGSV,3,1,11,03,03,111,00")).unwrap(),
        Sentence::Other("GSV".into())
    );
    assert_eq!(parse("rumore"), Err(NmeaError::NotNmea));
}

/// Un'epoca a Sutri come la manderebbe un ricevitore RTK: GGA, GSA, GST, RMC.
fn epoch(sec: u32, quality: u8, dlat_mm: f64, sigma: (f64, f64, f64)) -> Vec<String> {
    let t = format!("1015{sec:02}.00");
    // 42°14.502' N = 42.2417°, 12°13.434' E = 12.2239°; un primo di latitudine è 1852 m.
    let minutes = 14.502 + dlat_mm / 1_852_000.0;
    vec![
        with_checksum(&format!("GNGGA,{t},42{minutes:011.8},N,01213.43400000,E,{quality},18,0.7,251.08,M,48.92,M,1.0,0105")),
        with_checksum("GNGSA,A,3,02,05,07,09,13,15,18,20,,,,,1.4,0.7,1.2,1"),
        with_checksum(&format!("GNGST,{t},0.012,0.010,0.008,45.0,{},{},{}", sigma.0, sigma.1, sigma.2)),
        with_checksum(&format!("GNRMC,{t},A,4214.5020,N,01213.4340,E,0.01,0.0,301026,,,R")),
    ]
}

#[test]
fn assembles_epochs_with_precision_and_heights() {
    let mut rx = Receiver::new();
    let mut fixes = Vec::new();
    for s in 0..3 {
        for line in epoch(s, 4, 0.0, (0.008, 0.009, 0.015)) {
            fixes.extend(rx.feed(&line));
        }
    }
    fixes.extend(rx.flush());
    assert_eq!(rx.rejected, 0);
    assert_eq!(fixes.len(), 3);
    let f = &fixes[2];
    assert_eq!(f.solution, Solution::Fix);
    assert!(
        (f.lat - 42.2417).abs() < 1e-7 && (f.lon - 12.2239).abs() < 1e-7,
        "{} {}",
        f.lat,
        f.lon
    );
    assert!(
        (f.h_ell.unwrap() - 300.0).abs() < 1e-9,
        "quota ellissoidica = 251.08 + 48.92"
    );
    assert!((f.sigma_h().unwrap() - 0.008f64.hypot(0.009)).abs() < 1e-12);
    assert_eq!(f.pdop, Some(1.4));
    assert_eq!(f.date, Some((2026, 10, 30)));
    assert_eq!(f.station.as_deref(), Some("0105"));
}

#[test]
fn rules_explain_why_an_epoch_is_refused() {
    let mut rx = Receiver::new();
    for line in epoch(0, 5, 0.0, (0.06, 0.05, 0.10)) {
        rx.feed(&line);
    }
    let float = rx.flush().unwrap();
    let problems = Rule::detail().check(&float);
    assert!(problems.contains(&Problem::Solution {
        got: Solution::Float,
        need: Solution::Fix
    }));
    assert!(problems.iter().any(|p| matches!(p, Problem::SigmaH { .. })));
    // Per i frammenti un float a 8 cm va bene.
    assert!(
        Rule::finds().check(&float).is_empty(),
        "{:?}",
        Rule::finds().check(&float)
    );

    // Senza GST la precisione non si può verificare: meglio dirlo.
    let mut rx = Receiver::new();
    rx.feed(&epoch(0, 4, 0.0, (0.0, 0.0, 0.0))[0]);
    let no_gst = rx.flush().unwrap();
    assert!(Rule::detail().check(&no_gst).contains(&Problem::NoSigma));
}

#[test]
fn occupation_restarts_when_the_fix_drops_and_averages_five_epochs() {
    let mut rx = Receiver::new();
    let mut occ = Occupation::new(Rule::detail());
    let mut result = None;
    // 0-1 fix, 2 float (riparte), 3-7 fix con un piccolo scarto di ±4 mm
    let plan = [
        (4, 0.0),
        (4, 2.0),
        (5, 0.0),
        (4, -4.0),
        (4, 4.0),
        (4, -4.0),
        (4, 4.0),
        (4, 0.0),
    ];
    for (s, (q, d)) in plan.iter().enumerate() {
        for line in epoch(s as u32, *q, *d, (0.008, 0.009, 0.015)) {
            for fix in rx.feed(&line) {
                result = result.or(occ.push(fix));
            }
        }
    }
    if let Some(fix) = rx.flush() {
        result = result.or(occ.push(fix));
    }
    let avg = result.expect("cinque epoche fix consecutive");
    assert_eq!(avg.epochs, 5);
    assert_eq!(avg.solution, Solution::Fix);
    assert!(
        avg.spread_h > 0.0 && avg.spread_h < 0.006,
        "dispersione {} m",
        avg.spread_h
    );
    assert!((avg.lat - 42.2417).abs() < 1e-7);
}

/// Un'epoca buona già montata, da guastare una cosa alla volta.
fn good_fix() -> retrofield_gnss::Fix {
    let mut rx = Receiver::new();
    for line in epoch(0, 4, 0.0, (0.006, 0.006, 0.012)) {
        rx.feed(&line);
    }
    rx.flush().unwrap()
}

#[test]
fn old_corrections_and_unknown_geometry_are_refused() {
    let good = good_fix();
    assert!(Rule::detail().check(&good).is_empty());
    let with = |edit: fn(&mut retrofield_gnss::Fix)| {
        let mut f = good.clone();
        edit(&mut f);
        f
    };
    let old = with(|f| f.age = Some(600.0));
    assert!(matches!(
        Rule::detail().check(&old)[..],
        [Problem::Age { .. }]
    ));
    assert!(matches!(
        Rule::finds().check(&old)[..],
        [Problem::Age { .. }]
    ));
    assert!(Rule::any().check(&old).is_empty());
    // Senza PDOP vale l'HDOP; senza nessuno dei due non si può verificare.
    assert!(Rule::detail().check(&with(|f| f.pdop = None)).is_empty());
    let wide = with(|f| (f.pdop, f.hdop) = (None, Some(5.0)));
    assert!(matches!(
        Rule::detail().check(&wide)[..],
        [Problem::Pdop { .. }]
    ));
    let none = with(|f| (f.pdop, f.hdop) = (None, None));
    assert_eq!(Rule::detail().check(&none), vec![Problem::NoDop]);
    // σ verticale mancante: la soglia in quota non si può verificare.
    assert_eq!(
        Rule::detail().check(&with(|f| f.sigma_alt = None)),
        vec![Problem::NoSigma]
    );
}

#[test]
fn scattered_epochs_restart_the_occupation() {
    let good = good_fix();
    let mut occ = Occupation::new(Rule::detail());
    let mut push = |north_m: f64| {
        let mut f = good.clone();
        f.lat += north_m / 110_574.0;
        occ.push(f)
    };
    // Un'epoca su cinque fuori di 1 m: prima il punto usciva sbagliato di 20 cm con σ 8 mm.
    for d in [0.0, 0.0, 1.0, 0.0, 0.0] {
        assert!(push(d).is_none(), "le epoche sparse non danno un punto");
    }
    // Il giro dopo, a palina ferma, il punto esce giusto.
    let avg = [0.002, -0.002, 0.0, 0.001, -0.001]
        .into_iter()
        .find_map(&mut push)
        .expect("cinque epoche raccolte");
    assert!((avg.lat - good.lat).abs() * 110_574.0 < 0.001);
    assert_eq!(avg.age, Some(1.0));
}

#[test]
fn average_of_nothing_is_nothing() {
    assert!(average(&[]).is_none());
}

#[test]
fn parses_gsv_skyplot_and_gsa_used_prns() {
    let mut rx = Receiver::new();
    rx.feed(&with_checksum("GNGSA,A,3,03,12,24,,,,,,,,,,1.5,0.8,1.2,1"));
    rx.feed(&with_checksum(
        "GPGSV,2,1,05,03,65,120,44,12,40,245,39,19,15,030,22,24,78,310,47",
    ));
    rx.feed(&with_checksum("GPGSV,2,2,05,31,10,180,18"));
    rx.feed(&with_checksum("GAGSV,1,1,02,05,52,075,41,11,28,295,35"));
    let sky = rx.skyplot();
    assert_eq!(sky.len(), 7);
    let prn3 = sky
        .iter()
        .find(|s| s.constellation == "GPS" && s.prn == 3)
        .unwrap();
    assert!(prn3.used);
    assert_eq!(prn3.elevation, Some(65.0));
    assert_eq!(prn3.snr, Some(44.0));
    let prn19 = sky
        .iter()
        .find(|s| s.constellation == "GPS" && s.prn == 19)
        .unwrap();
    assert!(!prn19.used);
    assert!(sky.iter().any(|s| s.constellation == "GAL" && s.prn == 5));
}

// --- ordine, frequenza e ora delle frasi ---------------------------------------------------------

/// Un'epoca all'ora `t` (secondi), a `x` metri a nord del punto di partenza.
fn gga_at(talker: &str, t: f64, quality: u8, x: f64) -> String {
    let (h, m, s) = ((t / 3600.0) as u32, (t % 3600.0 / 60.0) as u32, t % 60.0);
    with_checksum(&format!(
        "{talker}GGA,{h:02}{m:02}{s:05.2},42{:011.8},N,01213.43400000,E,{quality},18,0.7,251.08,M,48.92,M,1.0,0105",
        14.502 + x / 1_842.9
    ))
}

fn gst_at(t: f64, sigma: f64) -> String {
    let (h, m, s) = ((t / 3600.0) as u32, (t % 3600.0 / 60.0) as u32, t % 60.0);
    with_checksum(&format!(
        "GNGST,{h:02}{m:02}{s:05.2},0.012,0.010,0.008,45.0,{sigma},{sigma},{sigma}"
    ))
}

const GSA: &str = "GNGSA,A,3,02,05,07,09,13,15,18,20,,,,,1.4,0.7,1.2,1";

/// Le epoche che escono da un flusso, con l'ora dell'epoca in cui è arrivata la riga che le ha
/// completate: la differenza è il ritardo.
fn run(
    epochs: usize,
    step: f64,
    lines: impl Fn(usize, f64) -> Vec<String>,
) -> Vec<(f64, retrofield_gnss::Fix)> {
    let mut rx = Receiver::new();
    let mut out = Vec::new();
    for k in 0..epochs {
        let t = 36_000.0 + k as f64 * step;
        for l in lines(k, t) {
            out.extend(rx.feed(&l).into_iter().map(|f| (t, f)));
        }
    }
    assert_eq!(rx.rejected, 0);
    out
}

#[test]
fn any_order_and_rate_of_gst_can_be_measured() {
    type Lines = Box<dyn Fn(usize, f64) -> Vec<String>>;
    let gsa = || with_checksum(GSA);
    let cases: Vec<(&str, f64, Lines)> = vec![
        (
            "GGA GSA GST",
            1.0,
            Box::new(move |_, t| vec![gga_at("GN", t, 4, 0.0), gsa(), gst_at(t, 0.006)]),
        ),
        (
            "GST GSA GGA",
            1.0,
            Box::new(move |_, t| vec![gst_at(t, 0.006), gsa(), gga_at("GN", t, 4, 0.0)]),
        ),
        (
            "GGA GST GSA",
            1.0,
            Box::new(move |_, t| vec![gga_at("GN", t, 4, 0.0), gst_at(t, 0.006), gsa()]),
        ),
        (
            "GSA GGA GST",
            1.0,
            Box::new(move |_, t| vec![gsa(), gga_at("GN", t, 4, 0.0), gst_at(t, 0.006)]),
        ),
        (
            "GGA 5 Hz, GST 1 Hz",
            0.2,
            Box::new(move |k, t| {
                let mut v = vec![gga_at("GN", t, 4, 0.0), gsa()];
                v.extend((k % 5 == 0).then(|| gst_at(t, 0.006)));
                v
            }),
        ),
        (
            "GST ogni 5 s",
            1.0,
            Box::new(move |k, t| {
                let mut v = vec![gga_at("GN", t, 4, 0.0), gsa()];
                v.extend((k % 5 == 0).then(|| gst_at(t, 0.006)));
                v
            }),
        ),
        (
            "GST mezzo secondo dopo",
            1.0,
            Box::new(move |_, t| vec![gga_at("GN", t, 4, 0.0), gsa(), gst_at(t + 0.5, 0.006)]),
        ),
        (
            "GST con l'ora GPS (+18 s)",
            1.0,
            Box::new(move |_, t| vec![gga_at("GN", t, 4, 0.0), gsa(), gst_at(t + 18.0, 0.006)]),
        ),
        (
            "GPGGA e GNGGA insieme",
            1.0,
            Box::new(move |_, t| {
                vec![
                    gga_at("GP", t, 1, 3.0),
                    gga_at("GN", t, 4, 0.0),
                    gsa(),
                    gst_at(t, 0.006),
                ]
            }),
        ),
        (
            "GNGGA e GPGGA insieme",
            1.0,
            Box::new(move |_, t| {
                vec![
                    gga_at("GN", t, 4, 0.0),
                    gga_at("GP", t, 1, 3.0),
                    gsa(),
                    gst_at(t, 0.006),
                ]
            }),
        ),
    ];
    for (name, step, lines) in cases {
        let out = run(30, step, lines);
        // Ogni epoca una volta sola, in ordine; l'ultima può restare in attesa della sua GST.
        assert!(
            (29..=30).contains(&out.len()),
            "{name}: {} epoche",
            out.len()
        );
        assert!(out.windows(2).all(|w| w[1].1.time > w[0].1.time), "{name}");
        // Imparato il ricevitore, nessun ritardo e nessuna epoca rifiutata.
        for (now, f) in &out[3..] {
            assert!(
                (now - f.time).abs() < 1e-6,
                "{name}: in ritardo di {} s",
                now - f.time
            );
            assert_eq!(f.solution, Solution::Fix, "{name}");
            assert_eq!(Rule::detail().check(f), vec![], "{name}, epoca {}", f.time);
        }
    }
}

#[test]
fn without_gst_the_precision_stays_unknown() {
    let out = run(10, 1.0, |_, t| {
        vec![gga_at("GN", t, 4, 0.0), with_checksum(GSA)]
    });
    assert!(out.iter().all(|(_, f)| f.sigma_h().is_none()));
    // Una GST che smette di arrivare vale ancora 5 secondi, poi la precisione è di nuovo ignota.
    let out = run(20, 1.0, |k, t| {
        let mut v = vec![gga_at("GN", t, 4, 0.0), with_checksum(GSA)];
        v.extend((k < 10).then(|| gst_at(t, 0.006)));
        v
    });
    let known: Vec<bool> = out.iter().map(|(_, f)| f.sigma_h().is_some()).collect();
    assert_eq!(known.iter().filter(|k| **k).count(), 15, "{known:?}");
    assert!(known[..15].iter().all(|k| *k));
}

#[test]
fn the_precision_of_a_fix_never_passes_to_a_float() {
    // GST ogni 5 s; il fix cade subito dopo che è arrivata.
    let out = run(20, 1.0, |k, t| {
        let q = if k < 11 { 4 } else { 5 };
        let mut v = vec![gga_at("GN", t, q, 0.0), with_checksum(GSA)];
        v.extend((k % 5 == 0).then(|| gst_at(t, if q == 4 { 0.006 } else { 0.3 })));
        v
    });
    for (_, f) in out.iter().filter(|(_, f)| f.solution == Solution::Float) {
        assert!(f.sigma_h().is_none_or(|s| s > 0.1), "{f:?}");
    }
}

#[test]
fn a_lost_sentence_does_not_stop_or_repeat_epochs() {
    // Una GST persa ogni tanto, e una GGA persa: si perde solo quell'epoca.
    let out = run(40, 1.0, |k, t| {
        let mut v = Vec::new();
        v.extend((k != 20).then(|| gga_at("GN", t, 4, 0.0)));
        v.push(with_checksum(GSA));
        v.extend((k % 7 != 6).then(|| gst_at(t, 0.006)));
        v
    });
    let times: Vec<i64> = out.iter().map(|(_, f)| f.time as i64 - 36_000).collect();
    assert_eq!(times, (0..40).filter(|k| *k != 20).collect::<Vec<_>>());
    assert!(out[3..]
        .iter()
        .all(|(_, f)| Rule::detail().check(f).is_empty()));
}

#[test]
fn no_solution_is_reported_even_with_a_stopped_clock() {
    let line = with_checksum("GNGGA,000000.00,,,,,0,00,99.9,,,,,,");
    let mut rx = Receiver::new();
    let n: usize = (0..10).map(|_| rx.feed(&line).len()).sum();
    assert!(n >= 9, "{n}");
}

#[test]
fn the_date_changes_at_midnight_in_any_order() {
    for rmc_first in [true, false] {
        let mut rx = Receiver::new();
        let mut out = Vec::new();
        for (t, d) in [
            (86_397.0, "311226"),
            (86_398.0, "311226"),
            (86_399.0, "311226"),
            (0.0, "010127"),
            (1.0, "010127"),
        ] {
            let (h, m, s) = ((t / 3600.0) as u32, (t % 3600.0 / 60.0) as u32, t % 60.0);
            let rmc = with_checksum(&format!(
                "GNRMC,{h:02}{m:02}{s:05.2},A,4214.5020,N,01213.4340,E,0.01,0.0,{d},,,R"
            ));
            let mut v = vec![gga_at("GN", t, 4, 0.0), gst_at(t, 0.006)];
            v.insert(if rmc_first { 0 } else { 2 }, rmc);
            out.extend(v.iter().flat_map(|l| rx.feed(l)));
        }
        out.extend(rx.flush());
        assert_eq!(out.len(), 5);
        for f in &out[1..] {
            let day = if f.time > 43_200.0 {
                (2026, 12, 31)
            } else {
                (2027, 1, 1)
            };
            assert_eq!(f.date, Some(day), "RMC prima: {rmc_first}, {}", f.time);
            assert!(f.sigma_h().is_some());
        }
    }
}

#[test]
fn skyplot_forgets_satellites_and_keeps_systems_apart() {
    let gsv = |talker: &str, sats: &str| with_checksum(&format!("{talker}GSV,1,1,02,{sats}"));
    let used = |rx: &Receiver| -> Vec<String> {
        rx.skyplot()
            .iter()
            .filter(|s| s.used)
            .map(|s| format!("{}{}", s.constellation, s.prn))
            .collect()
    };
    let mut rx = Receiver::new();
    rx.feed(&gga_at("GN", 36_000.0, 4, 0.0));
    rx.feed(&with_checksum("GNGSA,A,3,05,12,,,,,,,,,,,1.4,0.7,1.2,1"));
    rx.feed(&with_checksum("GNGSA,A,3,31,,,,,,,,,,,,1.4,0.7,1.2,3"));
    rx.feed(&gsv("GP", "05,60,100,45,12,30,200,40"));
    rx.feed(&gsv("GA", "05,20,300,30,31,40,050,41"));
    // Il Galileo 5 non è usato, anche se lo è il GPS 5.
    assert_eq!(used(&rx), ["GAL31", "GPS5", "GPS12"]);
    // Un minuto dopo: il GPS 5 non è più usato e i Galileo non ci sono più.
    rx.feed(&gga_at("GN", 36_060.0, 4, 0.0));
    rx.feed(&with_checksum("GNGSA,A,3,12,,,,,,,,,,,,1.4,0.7,1.2,1"));
    rx.feed(&gsv("GP", "05,60,100,45,12,30,200,40"));
    assert_eq!(used(&rx), ["GPS12"]);
    assert_eq!(rx.skyplot().len(), 2);
}
