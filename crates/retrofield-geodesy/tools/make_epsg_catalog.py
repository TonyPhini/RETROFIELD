"""Catalogo mondiale dei sistemi di riferimento EPSG per RETROFIELD (data/epsg.json).

Uso, dalla cartella del repository:
    python3 crates/retrofield-geodesy/tools/make_epsg_catalog.py

Serve PROJ installato (projinfo, cs2cs e il suo proj.db; qui PROJ 9.8 di Homebrew), Node e
Cargo. Nessun pacchetto Python oltre alla libreria standard.

Cosa fa:
1. legge da proj.db tutti i sistemi EPSG proiettati, non deprecati, con assi in metri, e la
   loro area d'uso;
2. per ogni datum prende le trasformazioni di Helmert ufficiali verso WGS84 (3 o 7 parametri)
   con la loro area e la loro accuratezza: diventano le "varianti" scelte dalla posizione del
   punto, come in data/crs.json;
3. scrive la definizione PROJ di ogni sistema con «{towgs84}» al posto dei parametri;
4. calcola con cs2cs (PROJ) il punto di riferimento di ogni sistema, al centro della sua area,
   con la stessa variante che sceglierà l'app;
5. tiene solo i sistemi che proj4js (app) e proj4rs (libreria Rust) calcolano entro 1 mm da
   PROJ con la stessa definizione, e scrive data/epsg.json e tests/epsg_reference.json.

I dati vengono dal dataset EPSG (IOGP) distribuito con PROJ: vedi NOTICE.
"""
import json
import math
import re
import sqlite3
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
CRATE = ROOT / "crates" / "retrofield-geodesy"
WGS84 = "+proj=longlat +datum=WGS84 +no_defs"
ARCSEC = math.pi / (180 * 3600)


def proj_db() -> Path:
    out = subprocess.run(["projinfo", "--searchpaths"], capture_output=True, text=True).stdout
    for line in out.splitlines():
        p = Path(line.strip()) / "proj.db"
        if p.exists():
            return p
    sys.exit("proj.db non trovato: serve PROJ installato")


def proj_version() -> str:
    out = subprocess.run(["cs2cs"], capture_output=True, text=True)
    m = re.search(r"Rel\. ([\d.]+)", out.stderr + out.stdout)
    return m.group(1) if m else "?"


def contains(bbox, lon, lat):
    w, s, e, n = bbox
    if not (s <= lat <= n):
        return False
    return w <= lon <= e if w <= e else (lon >= w or lon <= e)


def area(bbox):
    w, s, e, n = bbox
    width = e - w if w <= e else e - w + 360
    return width * (n - s)


def pick_variant(variants, lon, lat):
    """Stessa regola dell'app e della libreria: la prima variante che contiene il punto
    (sono in ordine di area crescente), altrimenti quella di riserva (senza bbox)."""
    for v in variants:
        if v["bbox"] and contains(v["bbox"], lon, lat):
            return v
    for v in variants:
        if not v["bbox"]:
            return v
    return None


def main():
    db = sqlite3.connect(proj_db())
    q = db.execute
    uom = {str(c): f for c, f in q("select code, conv_factor from unit_of_measure where auth_name='EPSG'")}

    def extent_of(table, code):
        rows = q(
            """select e.west_lon, e.south_lat, e.east_lon, e.north_lat, e.name
               from usage u join extent e on e.auth_name = u.extent_auth_name and e.code = u.extent_code
               where u.object_table_name = ? and u.object_auth_name = 'EPSG' and u.object_code = ?""",
            (table, str(code)),
        ).fetchall()
        rows = [r for r in rows if None not in r[:4]]
        if not rows:
            return None, None
        best = max(rows, key=lambda r: area(r[:4]))
        return [round(x, 4) for x in best[:4]], best[4]

    # --- sistemi proiettati in metri -------------------------------------------------
    metric_cs = {
        r[0]
        for r in q(
            """select coordinate_system_code from axis where coordinate_system_auth_name = 'EPSG'
               group by coordinate_system_code
               having count(*) = 2 and sum(case when uom_auth_name = 'EPSG' and uom_code = '9001' then 1 else 0 end) = 2"""
        )
    }
    projected = q(
        """select p.code, p.name, p.coordinate_system_code, p.geodetic_crs_code
           from projected_crs p where p.auth_name = 'EPSG' and p.deprecated = 0
           and p.geodetic_crs_auth_name = 'EPSG'"""
    ).fetchall()
    projected = [r for r in projected if r[2] in metric_cs]
    print(f"sistemi proiettati in metri: {len(projected)}")

    # --- datum: ellissoide e trasformazioni verso WGS84 -------------------------------
    def base_info(code):
        r = q(
            """select g.name, d.name, d.code, el.semi_major_axis, el.inv_flattening, el.semi_minor_axis, el.uom_code
               from geodetic_crs g join geodetic_datum d on d.auth_name = g.datum_auth_name and d.code = g.datum_code
               join ellipsoid el on el.auth_name = d.ellipsoid_auth_name and el.code = d.ellipsoid_code
               where g.auth_name = 'EPSG' and g.code = ?""",
            (str(code),),
        ).fetchone()
        return r

    def variants_of(base):
        rows = q(
            """select code, name, method_code, accuracy, tx, ty, tz, translation_uom_code,
                      rx, ry, rz, rotation_uom_code, scale_difference, scale_difference_uom_code,
                      source_crs_code, target_crs_code
               from helmert_transformation
               where deprecated = 0 and source_crs_auth_name = 'EPSG' and target_crs_auth_name = 'EPSG'
               and method_code in ('9603', '9606', '9607')
               and ((source_crs_code = ? and target_crs_code = '4326') or (source_crs_code = '4326' and target_crs_code = ?))""",
            (str(base), str(base)),
        ).fetchall()
        out = []
        for (code, name, method, acc, tx, ty, tz, tu, rx, ry, rz, ru, sd, su, src, _tgt) in rows:
            t = [(v or 0.0) * float(uom.get(str(tu), 1.0) or 1.0) for v in (tx, ty, tz)]
            if method == "9603":
                r, s = [0.0, 0.0, 0.0], 0.0
            else:
                rf = float(uom[str(ru)]) / ARCSEC if ru is not None else 0.0  # in secondi d'arco
                r = [(v or 0.0) * rf for v in (rx, ry, rz)]
                s = (sd or 0.0) * float(uom[str(su)]) * 1e6 if su is not None else 0.0  # in ppm
                if method == "9607":  # coordinate frame → position vector (convenzione di PROJ)
                    r = [-v for v in r]
            if src == "4326":  # trasformazione scritta al contrario: si invertono i parametri
                t, r, s = [-v for v in t], [-v for v in r], -s
            bbox, region = extent_of("helmert_transformation", code)
            if bbox is None:
                continue
            fmt = lambda v: f"{round(v, 6):g}"
            out.append(
                {
                    "region": region,
                    "bbox": bbox,
                    "towgs84": ",".join(fmt(v) for v in [*t, *r, s]),
                    "accuracy_m": acc,
                    "epsg": f"{name} (EPSG:{code})",
                    "note": "",
                }
            )
        if not out:
            return []
        # Riserva: la trasformazione con l'area più grande e un'accuratezza dichiarata sensata.
        sane = [v for v in out if v["accuracy_m"] is not None and v["accuracy_m"] < 999]
        fallback = max(sane or out, key=lambda v: area(v["bbox"]))
        rest = sorted((v for v in out if v is not fallback), key=lambda v: area(v["bbox"]))
        return rest + [{**fallback, "bbox": None}]

    def proj_string(code):
        r = subprocess.run(["projinfo", "-o", "PROJ", "-q", f"EPSG:{code}"], capture_output=True, text=True)
        return r.stdout.strip() if r.returncode == 0 else None

    with ThreadPoolExecutor(16) as pool:
        strings = dict(zip((p[0] for p in projected), pool.map(proj_string, (p[0] for p in projected))))

    datums, systems, skipped = {}, [], {}

    def skip(reason):
        skipped[reason] = skipped.get(reason, 0) + 1

    for code, name, _cs, base in projected:
        s = strings.get(code)
        if not s or "+proj=pipeline" in s or "+geoidgrids" in s:
            skip("definizione PROJ non semplice")
            continue
        if "+nadgrids" in s and "+nadgrids=@null" not in s:
            skip("griglie di datum")
            continue
        bbox, _ = extent_of("projected_crs", code)
        if bbox is None:
            skip("senza area d'uso")
            continue
        info = base_info(base)
        if info is None:
            skip("datum non trovato")
            continue
        _gname, dname, dcode, a, rf, b, el_uom = info
        is_wgs84 = dcode in ("6326",) or "+datum=WGS84" in s
        parts = [p for p in s.split() if not p.startswith(("+type=", "+towgs84=", "+datum="))]
        if "+datum=" in s and not is_wgs84:
            f = float(uom.get(str(el_uom), 1.0) or 1.0)
            if rf:
                parts.insert(1, f"+a={a * f} +rf={rf}")
            else:
                parts.insert(1, f"+a={a * f} +b={b * f}")
        if is_wgs84:
            if "+datum=WGS84" in s:
                parts.insert(1, "+datum=WGS84")
            datum_key = None
        else:
            datum_key = str(base)
            if datum_key not in datums:
                datums[datum_key] = {"name": dname, "variants": variants_of(base)}
            if datums[datum_key]["variants"]:
                parts.insert(len(parts) - 1, "+towgs84={towgs84}")
            elif abs((a or 0) * float(uom.get(str(el_uom), 1.0) or 1.0) - 6378137.0) > 0.5:
                # Datum storico senza trasformazione di Helmert verso WGS84 (solo griglie o
                # niente): trattarlo come WGS84 darebbe errori di centinaia di metri.
                skip("datum storico senza trasformazione verso WGS84")
                continue
            else:
                datum_key = None  # datum moderno sull'ellissoide GRS80/WGS84: coincide con WGS84 entro ~1 m
        systems.append(
            {"code": int(code), "name": name, "proj": " ".join(parts), "datum": datum_key, "bbox": bbox}
        )
    print(f"candidati: {len(systems)}; scartati: {skipped}")

    # --- valori di riferimento con PROJ (cs2cs, stessa definizione) --------------------
    def reference(sysd):
        w, s_, e, n = sysd["bbox"]
        width = e - w if w <= e else e - w + 360
        lon = w + width / 2
        lon = lon - 360 if lon > 180 else lon
        lat = (s_ + n) / 2
        variant = None
        proj = sysd["proj"]
        if sysd["datum"]:
            variant = pick_variant(datums[sysd["datum"]]["variants"], lon, lat)
            if variant:
                proj = proj.replace("{towgs84}", variant["towgs84"])
        r = subprocess.run(
            ["cs2cs", "-f", "%.6f", *WGS84.split(), "+to", *proj.split()],
            input=f"{lon:.9f} {lat:.9f}\n",
            capture_output=True,
            text=True,
        )
        try:
            x, y = (float(v) for v in r.stdout.split()[:2])
        except ValueError:
            return None
        if not (math.isfinite(x) and math.isfinite(y)):
            return None
        return [round(lon, 9), round(lat, 9), x, y]

    with ThreadPoolExecutor(16) as pool:
        refs = list(pool.map(reference, systems))
    reference_values = {}
    kept = []
    for sysd, ref in zip(systems, refs):
        if ref is None:
            skip("PROJ non calcola il centro dell'area")
            continue
        reference_values[str(sysd["code"])] = ref
        kept.append(sysd)
    systems = kept

    used = {s["datum"] for s in systems if s["datum"]}
    catalog = {
        "_nota": (
            "Catalogo mondiale generato da tools/make_epsg_catalog.py dal dataset EPSG distribuito con PROJ "
            f"{proj_version()}: sistemi proiettati in metri e trasformazioni di Helmert ufficiali verso WGS84, "
            "con area e accuratezza dichiarate da EPSG. I sistemi di data/crs.json hanno la precedenza. "
            "Non modificare a mano: rigenerare."
        ),
        "systems": systems,
        "datums": {k: v for k, v in datums.items() if k in used},
    }
    out = CRATE / "data" / "epsg.json"
    ref_out = CRATE / "tests" / "epsg_reference.json"
    tmp = CRATE / "target_epsg_candidates.json"
    tmp_ref = CRATE / "target_epsg_reference.json"
    tmp.write_text(json.dumps(catalog, ensure_ascii=False, separators=(",", ":")))
    tmp_ref.write_text(json.dumps(reference_values, separators=(",", ":")))

    # --- quali sistemi calcolano proj4js e proj4rs ---------------------------------
    failed = {}
    js = subprocess.run(
        ["node", str(ROOT / "apps" / "retrofield" / "scripts" / "check-epsg-engine.ts"), str(tmp), str(tmp_ref)],
        capture_output=True,
        text=True,
        cwd=ROOT / "apps" / "retrofield",
    )
    if js.returncode != 0:
        sys.exit("controllo proj4js non riuscito:\n" + js.stderr)
    for code, why in json.loads(js.stdout).items():
        failed[code] = f"proj4js: {why}"
    rs = subprocess.run(
        ["cargo", "run", "-q", "--release", "-p", "retrofield-geodesy", "--example", "check_epsg_engine", "--", str(tmp), str(tmp_ref)],
        capture_output=True,
        text=True,
        cwd=ROOT,
    )
    if rs.returncode != 0:
        sys.exit("controllo proj4rs non riuscito:\n" + rs.stderr)
    for code, why in json.loads(rs.stdout).items():
        failed.setdefault(code, f"proj4rs: {why}")

    final = [s for s in systems if str(s["code"]) not in failed]
    used = {s["datum"] for s in final if s["datum"]}
    catalog["systems"] = final
    catalog["datums"] = {k: v for k, v in datums.items() if k in used}
    out.write_text(json.dumps(catalog, ensure_ascii=False, separators=(",", ":")) + "\n")
    ref_out.write_text(
        json.dumps({k: v for k, v in reference_values.items() if k not in failed}, separators=(",", ":")) + "\n"
    )
    names = {str(s["code"]): s["name"] for s in systems}
    (CRATE / "tools" / "epsg_excluded.json").write_text(
        json.dumps({k: [names.get(k, ""), v] for k, v in sorted(failed.items(), key=lambda kv: int(kv[0]))}, ensure_ascii=False, indent=0) + "\n"
    )
    tmp.unlink()
    tmp_ref.unlink()
    reasons = {}
    for why in failed.values():
        key = why.split(":")[0] + ": " + why.split(":", 1)[1].strip()[:60]
        reasons[key] = reasons.get(key, 0) + 1
    print(f"scritti {len(final)} sistemi e {len(catalog['datums'])} datum in {out.relative_to(ROOT)} ({out.stat().st_size // 1024} kB)")
    print(f"esclusi perché proj4js o proj4rs non danno lo stesso risultato di PROJ: {len(failed)}")
    for k, v in sorted(reasons.items(), key=lambda kv: -kv[1])[:15]:
        print(f"  {v:5d}  {k}")


if __name__ == "__main__":
    main()
