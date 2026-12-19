"""Ritaglia il geoide EGM2008 (griglia NGA a 2,5', us_nga_egm08_25.tif) sull'Italia.

Uso: python3 crates/retrofield-geodesy/tools/make_geoid.py
PROJ scarica da cdn.proj.org solo i pezzi della griglia che servono
(PROJ_USER_WRITABLE_DIRECTORY dice dove tenerli).

Uscita: data/egm2008_italia.bin, interi a 16 bit little-endian, righe da sud a nord,
valore = (N - OFFSET_M) in millimetri. I nodi coincidono con quelli della griglia NGA,
così l'interpolazione bilineare dà gli stessi valori di PROJ.
"""
import json
import struct
from pathlib import Path

import numpy as np
import pyproj

WEST, SOUTH, EAST, NORTH = 6.0, 35.0, 19.0, 47.5
STEP = 2.5 / 60
OFFSET_M = 40.0

pyproj.network.set_network_enabled(True)
to_egm = pyproj.Transformer.from_crs("EPSG:4979", "EPSG:4326+3855", always_xy=True)
cols = round((EAST - WEST) / STEP) + 1
rows = round((NORTH - SOUTH) / STEP) + 1
lon, lat = np.meshgrid(WEST + np.arange(cols) * STEP, SOUTH + np.arange(rows) * STEP)
_, _, h = to_egm.transform(lon.ravel(), lat.ravel(), np.zeros(lon.size))
n = -np.asarray(h)  # quota ortometrica di un punto con quota ellissoidica 0 = -N
assert np.isfinite(n).all()
mm = np.round((n - OFFSET_M) * 1000).astype(np.int64)
assert mm.min() > -32768 and mm.max() < 32768
here = Path(__file__).resolve().parent.parent / "data"
(here / "egm2008_italia.bin").write_bytes(struct.pack(f"<{mm.size}h", *mm))
print(json.dumps({"west": WEST, "south": SOUTH, "step_deg": STEP, "cols": cols, "rows": rows,
                  "offset_m": OFFSET_M, "N_min": float(n.min()), "N_max": float(n.max())}))
