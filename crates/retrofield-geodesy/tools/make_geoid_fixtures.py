"""File di prova per i geoidi caricabili (tests/data/): un ritaglio di EGM2008 sull'Italia
centrale (12–14 °E, 41–43 °N) scritto in GTX e in ISG 2.0 (gradi decimali e gradi-primi-secondi),
più i valori di riferimento calcolati da PROJ (cct con vgridshift sul file GTX).

Uso: python3 crates/retrofield-geodesy/tools/make_geoid_fixtures.py   (serve PROJ: cct)
"""
import json
import random
import struct
import subprocess
from pathlib import Path

CRATE = Path(__file__).resolve().parents[1]
cat = json.loads((CRATE / "data" / "crs.json").read_text())["geoid"]
raw = (CRATE / "data" / cat["file"]).read_bytes()
W, S, STEP, COLS, OFF = cat["west"], cat["south"], cat["step_deg"], cat["cols"], cat["offset_m"]


def node(r, c):
    (v,) = struct.unpack_from("<h", raw, 2 * (r * COLS + c))
    return OFF + v / 1000


c0, r0 = round((12 - W) / STEP), round((41 - S) / STEP)
n = round(2 / STEP) + 1  # 49 nodi per lato
grid = [[node(r0 + r, c0 + c) for c in range(n)] for r in range(n)]  # righe da sud a nord
lon0, lat0 = W + c0 * STEP, S + r0 * STEP
out = CRATE / "tests" / "data"

# GTX: intestazione big-endian (lat sud, lon ovest, passo lat, passo lon, righe, colonne), poi float32.
gtx = struct.pack(">ddddii", lat0, lon0, STEP, STEP, n, n) + b"".join(
    struct.pack(">f", v) for row in grid for v in row
)
(out / "egm2008_sample.gtx").write_bytes(gtx)


def dms(v):
    d = int(v)
    m = int(round((v - d) * 3600)) // 60
    s = round((v - d) * 3600 - m * 60)
    return f"{d}°{m:02d}'{s:02d}\""


def isg(units):
    f = (lambda v: f"{v:.6f}") if units == "deg" else dms
    head = [
        "begin_of_head ================================================",
        "model name     : EGM2008 sample (RETROFIELD test)",
        "model type     : gravimetric",
        "data type      : geoid",
        "data units     : meters",
        "data format    : grid",
        "data ordering  : N-to-S, W-to-E",
        "ref ellipsoid  : WGS84",
        "ref frame      : ITRF2008",
        "coord type     : geodetic",
        f"coord units    : {units}",
        "map projection : ---",
        f"lat min        = {f(lat0)}",
        f"lat max        = {f(lat0 + (n - 1) * STEP)}",
        f"lon min        = {f(lon0)}",
        f"lon max        = {f(lon0 + (n - 1) * STEP)}",
        f"delta lat      = {f(STEP)}",
        f"delta lon      = {f(STEP)}",
        f"nrows          = {n}",
        f"ncols          = {n}",
        "nodata         = -9999.0000",
        "ISG format     = 2.0",
        "end_of_head ==================================================",
    ]
    rows = [" ".join(f"{v:9.4f}" for v in row) for row in reversed(grid)]
    return "\n".join(head + rows) + "\n"


(out / "egm2008_sample.isg").write_text(isg("deg"))
(out / "egm2008_sample_dms.isg").write_text(isg("dms"))

random.seed(7)
pts = [(12.02 + random.random() * 1.96, 41.02 + random.random() * 1.96) for _ in range(40)]
gtx_path = (out / "egm2008_sample.gtx").resolve()
r = subprocess.run(
    [
        "cct", "-d", "6", "+proj=pipeline",
        "+step", "+proj=unitconvert", "+xy_in=deg", "+xy_out=rad",
        "+step", "+proj=vgridshift", f"+grids={gtx_path}", "+multiplier=1",
        "+step", "+proj=unitconvert", "+xy_in=rad", "+xy_out=deg",
    ],
    input="".join(f"{lo:.8f} {la:.8f} 0\n" for lo, la in pts),
    capture_output=True,
    text=True,
    check=True,
)
ref = []
for (lo, la), line in zip(pts, r.stdout.splitlines()):
    n_m = float(line.split()[2])  # con +multiplier=1, h = 0 diventa N
    ref.append([round(lo, 8), round(la, 8), n_m])
(out / "geoid_reference.json").write_text(json.dumps(ref) + "\n")
print(f"{n}×{n} nodi; {len(ref)} punti di riferimento da PROJ")
