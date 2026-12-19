// Usato da crates/retrofield-geodesy/tools/make_epsg_catalog.py: quali sistemi del catalogo EPSG
// proj4js calcola come PROJ (stessa definizione, entro 1 mm, andata e ritorno entro 1e-8°).
// Uscita: JSON { codice: motivo } dei sistemi da escludere.
//   node scripts/check-epsg-engine.ts <catalogo.json> <riferimento.json>

import { readFileSync } from 'node:fs';
import proj4 from 'proj4';

interface Variant { bbox: [number, number, number, number] | null; towgs84: string }
interface Sys { code: number; proj: string; datum: string | null }

const [catalogPath, refPath] = process.argv.slice(2);
const catalog = JSON.parse(readFileSync(catalogPath, 'utf8')) as { systems: Sys[]; datums: Record<string, { variants: Variant[] }> };
const refs = JSON.parse(readFileSync(refPath, 'utf8')) as Record<string, [number, number, number, number]>;

const contains = ([w, s, e, n]: [number, number, number, number], lon: number, lat: number) =>
  lat >= s && lat <= n && (w <= e ? lon >= w && lon <= e : lon >= w || lon <= e);

function pick(variants: Variant[], lon: number, lat: number) {
  return variants.find((v) => v.bbox && contains(v.bbox, lon, lat)) ?? variants.find((v) => !v.bbox);
}

const failed: Record<string, string> = {};
for (const s of catalog.systems) {
  const ref = refs[String(s.code)];
  if (!ref) continue;
  const [lon, lat, ex, ey] = ref;
  try {
    let def = s.proj;
    if (s.datum) {
      const v = pick(catalog.datums[s.datum].variants, lon, lat);
      if (v) def = def.replace('{towgs84}', v.towgs84);
    }
    const c = proj4('+proj=longlat +datum=WGS84 +no_defs', def);
    const [x, y] = c.forward([lon, lat]);
    const d = Math.hypot(x - ex, y - ey);
    if (!(d <= 0.001)) {
      failed[s.code] = Number.isFinite(d) ? `scarto ${d.toFixed(4)} m` : 'risultato non valido';
      continue;
    }
    // Come toWgs84 nell'app: inverso del motore più un affinamento di Newton sull'andata.
    let [blon, blat] = c.inverse([x, y]);
    for (let i = 0; i < 3; i++) {
      const [fx, fy] = c.forward([blon, blat]);
      const [dx, dy] = [x - fx, y - fy];
      if (Math.hypot(dx, dy) < 1e-7) break;
      const h = 1e-7;
      const [ax, ay] = c.forward([blon + h, blat]);
      const [bx, by] = c.forward([blon, blat + h]);
      const [j11, j21, j12, j22] = [(ax - fx) / h, (ay - fy) / h, (bx - fx) / h, (by - fy) / h];
      const det = j11 * j22 - j12 * j21;
      blon += (j22 * dx - j12 * dy) / det;
      blat += (-j21 * dx + j11 * dy) / det;
    }
    if (!(Math.abs(blon - lon) < 1e-8 && Math.abs(blat - lat) < 1e-8)) failed[s.code] = 'andata e ritorno';
  } catch (e) {
    failed[s.code] = String((e as Error)?.message ?? e).slice(0, 80);
  }
}
process.stdout.write(JSON.stringify(failed));
