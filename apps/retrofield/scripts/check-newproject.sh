#!/bin/bash
# Collaudo dei progetti creati dall'app: li genera, li fa leggere e riscrivere a
# RETROFIELD e (se c'è) a RustGIS, e controlla che RustGIS non cambi layer, campi,
# liste di valori, sfondi ed elementi.
#
#   RUSTGIS_CLI=/percorso/rustgis-cli bash apps/retrofield/scripts/check-newproject.sh
#
# La CLI di RustGIS si scarica dalle release di opengeos/RustGIS
# (rustgis-cli-<versione>-macos-aarch64.tar.gz); senza, si salta il passaggio RustGIS.
set -euo pipefail
cd "$(dirname "$0")/../../.."
OUT=$(mktemp -d "${TMPDIR:-/tmp}/retrofield-nuovi.XXXX")

node apps/retrofield/scripts/check-newproject.ts "$OUT"
cargo build -q -p retrofield-cli
for f in "$OUT"/*.rgis; do
  ./target/debug/retrofield check "$f" | tail -1
  if [ -n "${RUSTGIS_CLI:-}" ]; then
    "$RUSTGIS_CLI" run --project "$f" --save "${f%.rgis}.rigis" >/dev/null
  fi
done

[ -z "${RUSTGIS_CLI:-}" ] && { echo "RUSTGIS_CLI non impostata: controllo RustGIS saltato"; exit 0; }

python3 - "$OUT" <<'EOF'
import json, glob, sys
def summary(p):
    m = p['maps'][0]
    return ([(l['id'], l['name'], l['dataset']['geometry_type'],
              [(f['name'], f['ty']) for f in l['dataset']['fields']],
              (l.get('design') or {}).get('domains', []),
              l['dataset']['features']) for l in m['layers']],
            m.get('tiles'), m.get('next_layer_id'))
bad = 0
for f in sorted(glob.glob(sys.argv[1] + '/*.rgis')):
    same = summary(json.load(open(f))) == summary(json.load(open(f[:-5] + '.rigis')))
    bad += not same
    print(('ok  ' if same else 'DIVERSO  ') + f.rsplit('/', 1)[-1])
sys.exit(1 if bad else 0)
EOF
