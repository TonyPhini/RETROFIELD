// Controlla che le conversioni dell'app (proj4js) diano gli stessi valori EPSG della libreria
// Rust (crates/retrofield-geodesy/tests/reference.json), al millimetro, andata e ritorno.
//   node scripts/check-geodesy.ts

import { readFileSync } from 'node:fs';
import { addWorldCatalog, allSystems, canonicalCrs, crsSystem, fromWgs84, geoidNameAt, geoidUndulation, itrfToEtrf2000, projectCrs, searchSystems, setGeoidData, setUserGeoids, suggestCrs, toWgs84 } from '../src/geodesy.ts';
import { GeoidGrid } from '../src/geoid.ts';
const ref = JSON.parse(readFileSync(new URL('../../../crates/retrofield-geodesy/tests/reference.json', import.meta.url), 'utf8'));
let worst = 0, bad = 0;
for (const [place, d] of Object.entries<any>(ref.points)) {
  const [lon, lat] = d.lonlat;
  for (const [code, [ex, ey]] of Object.entries<any>(d.expected)) {
    const c = fromWgs84(Number(code), lon, lat);
    const dist = Math.hypot(c.x - ex, c.y - ey); worst = Math.max(worst, dist);
    const back = toWgs84(Number(code), c.x, c.y);
    if (dist > 0.001 || Math.abs(back.x - lon) > 1e-8 || Math.abs(back.y - lat) > 1e-8) { bad++; console.log('NO', place, code, dist); }
  }
}
console.log(`app (proj4js): scarto massimo ${(worst * 1000).toFixed(3)} mm, errori ${bad}`);

// Epoca e geoide (tests/reference_epoch.json, da PROJ con EPSG:10586 ed EGM2008).
const bin = readFileSync(new URL('../../../crates/retrofield-geodesy/data/egm2008_italia.bin', import.meta.url));
setGeoidData(bin.buffer.slice(bin.byteOffset, bin.byteOffset + bin.byteLength));
const ep = JSON.parse(readFileSync(new URL('../../../crates/retrofield-geodesy/tests/reference_epoch.json', import.meta.url), 'utf8'));
let worstEpoch = 0, worstGeoid = 0;
for (const [place, d] of Object.entries<any>(ep.points)) {
  const [lon, lat] = d.lonlat;
  for (const [epoch, [ex, ey, ez]] of Object.entries<any>(d.etrf2000)) {
    const [x, y, z] = itrfToEtrf2000(lon, lat, d.h, Number(epoch));
    const dist = Math.max(Math.hypot((x - ex) * 111320 * Math.cos((lat * Math.PI) / 180), (y - ey) * 110540), Math.abs(z - ez));
    worstEpoch = Math.max(worstEpoch, dist);
    if (dist > 1e-4) { bad++; console.log('NO epoca', place, epoch, dist); }
  }
  const n = geoidUndulation(lon, lat);
  const dn = n == null ? Infinity : Math.abs(n - d.geoid_N);
  worstGeoid = Math.max(worstGeoid, dn);
  if (dn > 0.002) { bad++; console.log('NO geoide', place, n, d.geoid_N); }
}
console.log(`epoca ITRF2020→ETRF2000: scarto massimo ${(worstEpoch * 1000).toFixed(3)} mm; geoide: ${(worstGeoid * 1000).toFixed(1)} mm`);
if (bad) process.exit(1);

// Codici vecchi (fino alla 0.3.4): 6707/6708 sono le varianti Nord-Est; si leggono come 7791/7792.
{
  const old = fromWgs84(6708, 12.2239, 42.2417);
  const now = fromWgs84(7792, 12.2239, 42.2417);
  const project = { maps: [{ projection: { Custom: 'EPSG:6708' } }], active_map: 0 } as unknown as Parameters<typeof projectCrs>[0];
  const ok = canonicalCrs(6707) === 7791 && canonicalCrs(6708) === 7792 && canonicalCrs(32633) === 32633
    && old.x === now.x && old.y === now.y && projectCrs(project) === 7792
    && suggestCrs(12.2239, 42.2417) === 7792 && suggestCrs(9.19, 45.46) === 7791;
  console.log(ok ? 'codici EPSG: 6707/6708 letti come 7791/7792, progetti vecchi ok' : 'NO codici EPSG vecchi');
  if (!ok) process.exit(1);
}

// Catalogo mondiale (data/epsg.json) contro PROJ: tests/epsg_reference.json, come in Rust.
{
  addWorldCatalog(JSON.parse(readFileSync(new URL('../../../crates/retrofield-geodesy/data/epsg.json', import.meta.url), 'utf8')));
  const wref = JSON.parse(readFileSync(new URL('../../../crates/retrofield-geodesy/tests/epsg_reference.json', import.meta.url), 'utf8')) as Record<string, number[]>;
  let n = 0, wbad = 0, wworst = 0;
  for (const s of allSystems().filter((s) => !s.curated)) {
    const r = wref[String(s.code)];
    if (!r) { wbad++; console.log('NO riferimento', s.code); continue; }
    const [lon, lat, ex, ey] = r;
    const c = fromWgs84(s.code, lon, lat);
    const d = Math.hypot(c.x - ex, c.y - ey); wworst = Math.max(wworst, d);
    const back = toWgs84(s.code, c.x, c.y);
    if (d > 0.001 || Math.abs(back.x - lon) > 1e-8 || Math.abs(back.y - lat) > 1e-8) { wbad++; if (wbad < 10) console.log('NO', s.code, s.name, d); }
    n++;
  }
  const curatedWins = crsSystem(7792)?.curated === true && crsSystem(7792)?.name === 'RDN2008 / UTM zone 33N';
  const search = searchSystems('2154', null)[0]?.code === 2154 && searchSystems('british national grid', null).some((s) => s.code === 27700)
    && searchSystems('', [2.35, 48.85], 5000).some((s) => s.code === 2154) && !searchSystems('', [2.35, 48.85], 5000).some((s) => s.code === 7855);
  console.log(`catalogo mondiale (proj4js): ${n} sistemi, scarto massimo ${(wworst * 1000).toFixed(3)} mm, errori ${wbad}; curati prima: ${curatedWins ? 'ok' : 'NO'}; ricerca: ${search ? 'ok' : 'NO'}`);
  if (wbad || n < 3000 || !curatedWins || !search) process.exit(1);
}

// Geoidi caricabili (GTX, ISG in gradi e in gradi-primi-secondi) contro PROJ.
{
  const data = (f: string) => readFileSync(new URL(`../../../crates/retrofield-geodesy/tests/data/${f}`, import.meta.url));
  const ab = (b: Buffer) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
  const gref = JSON.parse(data('geoid_reference.json').toString()) as [number, number, number][];
  const grids: [GeoidGrid, number][] = [
    [GeoidGrid.fromGtx('gtx', ab(data('egm2008_sample.gtx'))), 1e-5],
    [GeoidGrid.fromIsg('isg', data('egm2008_sample.isg').toString('latin1')), 1e-4],
    [GeoidGrid.fromBytes('dms', ab(data('egm2008_sample_dms.isg'))), 1e-4],
  ];
  let gbad = 0, gworst = 0;
  for (const [g, tol] of grids)
    for (const [lon, lat, nn] of gref) {
      const v = g.undulation(lon, lat);
      const d = v == null ? Infinity : Math.abs(v - nn); gworst = Math.max(gworst, d);
      if (d > tol) { gbad++; console.log('NO geoide', g.name, lon, lat, v, nn); }
    }
  // Il geoide caricato vale dove copre il punto; fuori resta EGM2008 sull'Italia.
  setUserGeoids([grids[0][0]]);
  const inside = geoidNameAt(12.5, 42.0) === 'gtx' && geoidNameAt(9.19, 45.46) === 'EGM2008 (Italy)';
  setUserGeoids([]);
  console.log(`geoidi caricabili: GTX e ISG entro ${(gworst * 1000).toFixed(3)} mm da PROJ, errori ${gbad}; precedenza: ${inside ? 'ok' : 'NO'}`);
  if (gbad || !inside) process.exit(1);
}
