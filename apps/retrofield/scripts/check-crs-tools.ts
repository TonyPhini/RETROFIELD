// Verifica src/crs_tools.ts + nuovi CRS curati (Gauss-Boaga 3003/3004, RDN2008 7793/7794, Web Mercator 3857, PROJ custom):
//   node scripts/check-crs-tools.ts

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  convertPointAllSystems,
  esriPrjWkt,
  formatDms,
  geodeticFactors,
  mgrsToWgs84,
  parseLatLonString,
  wgs84ToMgrs,
} from '../src/crs_tools.ts';
import {
  addCustomCrs,
  canonicalCrs,
  crsSystem,
  fromWgs84,
  removeCustomCrs,
  setGeoidData,
  suggestCrs,
  toWgs84,
} from '../src/geodesy.ts';
import { exportProjectShapefileZip, parseGeoJson } from '../src/formats.ts';
import { exportPhotoGeoIndexCsv } from '../src/khimaira.ts';
import { newProject } from '../src/newproject.ts';
import { buildFieldReportHtml } from '../src/report_html.ts';

const near = (a: number, b: number, tol: number, what: string) =>
  assert.ok(Math.abs(a - b) <= tol, `${what}: ${a} ≠ ${b} (tol ${tol})`);

// Carica EGM2008 Italia
const bin = readFileSync(new URL('../../../crates/retrofield-geodesy/data/egm2008_italia.bin', import.meta.url));
setGeoidData(bin.buffer.slice(bin.byteOffset, bin.byteOffset + bin.byteLength));

// 1. Nuovi sistemi italiani curati & legacy_codes
assert.equal(canonicalCrs(6709), 7793);
assert.equal(canonicalCrs(6875), 7794);
assert.equal(suggestCrs(18.49, 40.14), 7793); // Otranto (UTM 34N)
assert.equal(crsSystem(3003)?.curated, true);
assert.equal(crsSystem(3004)?.curated, true);
assert.equal(crsSystem(7794)?.curated, true);
assert.equal(crsSystem(3857)?.curated, true);

// Monte Mario / Gauss-Boaga: verifica selezione 7-parametri onshore (±4 m) su Penisola, Sardegna e Sicilia
const gbRoma = fromWgs84(3004, 12.496365, 41.902782);
assert.equal(gbRoma.region, 'Mainland Italy');
assert.equal(gbRoma.accuracy, 4);
const gbRomaBack = toWgs84(3004, gbRoma.x, gbRoma.y);
near(gbRomaBack.x, 12.496365, 1e-8, 'GB Roma lon');
near(gbRomaBack.y, 41.902782, 1e-8, 'GB Roma lat');

const gbCagliari = fromWgs84(3003, 9.121661, 39.223841);
assert.equal(gbCagliari.region, 'Sardinia');
assert.equal(gbCagliari.accuracy, 4);

const gbPalermo = fromWgs84(3004, 13.361267, 38.115688);
assert.equal(gbPalermo.region, 'Sicily');
assert.equal(gbPalermo.accuracy, 4);

// RDN2008 Fuso Italia (7794) round-trip
const itZone = fromWgs84(7794, 12.496365, 41.902782);
assert.ok(itZone.x > 7_000_000 && itZone.y > 4_600_000);
const itZoneBack = toWgs84(7794, itZone.x, itZone.y);
near(itZoneBack.x, 12.496365, 1e-8, '7794 lon');
near(itZoneBack.y, 41.902782, 1e-8, '7794 lat');

// 2. Custom PROJ4 CRS
const custom = addCustomCrs({
  name: 'Local Site TM',
  proj: '+proj=tmerc +lat_0=42 +lon_0=12.5 +k=1 +x_0=1000 +y_0=2000 +ellps=GRS80 +units=m +no_defs',
});
const cp = fromWgs84(custom.code, 12.5, 42.0);
near(cp.x, 1000, 1e-4, 'custom x');
near(cp.y, 2000, 1e-4, 'custom y');
const cBack = toWgs84(custom.code, cp.x, cp.y);
near(cBack.x, 12.5, 1e-8, 'custom back lon');
near(cBack.y, 42.0, 1e-8, 'custom back lat');
removeCustomCrs(custom.code);

// 3. DMS formatting & parsing
assert.equal(formatDms(41.902782, 'lat', 2), `41° 54' 10.02" N`);
const p1 = parseLatLonString(`41° 54' 10.02" N, 12° 29' 46.91" E`)!;
near(p1.lat, 41.902783, 1e-5, 'parse DMS lat');
near(p1.lon, 12.496364, 1e-5, 'parse DMS lon');
const p2 = parseLatLonString('41.902782, 12.496365')!;
near(p2.lat, 41.902782, 1e-6, 'parse DD lat');
near(p2.lon, 12.496365, 1e-6, 'parse DD lon');

// 4. MGRS encode + decode round-trip across Italy, Europe, Southern Hemisphere
for (const [lon, lat, expectedPrefix] of [
  [12.496365, 41.902782, '33T TG'],
  [9.19, 45.4642, '32T NR'],
  [10.75, 59.91, '32V NM'], // Oslo (eccezione Norvegia 32V)
  [-70.6483, -33.4569, '19H CC'], // Santiago del Cile (emisfero sud)
] as const) {
  const m = wgs84ToMgrs(lon, lat, 5);
  assert.ok(m.startsWith(expectedPrefix), `MGRS ${m} expected ${expectedPrefix}`);
  const back = mgrsToWgs84(m)!;
  assert.ok(back, `MGRS decode failed for ${m}`);
  const errM = Math.hypot((back.lon - lon) * 111320 * Math.cos((lat * Math.PI) / 180), (back.lat - lat) * 110540);
  assert.ok(errM < 1.5, `MGRS round-trip error ${errM} m for ${m}`);
}

// 5. Fattori geodetici (convergenza al meridiano, fattore di scala k, CSF, deriva d'epoca)
const fCent = geodeticFactors(7792, 15.0, 42.0, 0, 2026.5); // Sul meridiano centrale UTM 33N (15°E)
near(fCent.convergenceDeg, 0, 1e-3, 'convergence at central meridian');
near(fCent.gridScaleFactor, 0.9996, 1e-5, 'UTM central meridian k0=0.9996');
near(fCent.combinedPpm, -400, 2, 'UTM central meridian ppm');
assert.ok(fCent.geoidN != null && fCent.geoidN > 35 && fCent.geoidN < 55, 'EGM2008 undulation');
assert.ok(Math.hypot(fCent.epochShiftE, fCent.epochShiftN) > 0.4, 'ITRF→ETRF2000 tectonic drift > 40 cm in 2026');

// Convergenza fuori dal meridiano centrale: a 12°E (Δλ = -3° rispetto a 15°E) γ ≈ Δλ * sin(φ) ≈ -2.0°
const fWest = geodeticFactors(7792, 12.0, 42.0, 1000, 2026.5);
near(fWest.convergenceDeg, -3 * Math.sin((42 * Math.PI) / 180), 0.05, 'convergence off central meridian');
assert.ok(fWest.elevationFactor < 1 && fWest.combinedFactor < fWest.gridScaleFactor, '1000 m elevation reduces CSF');

// 6. Snapshot multi-CRS & ESRI WKT .prj
const snap = convertPointAllSystems(12.496365, 41.902782, 7792, 45.2);
assert.equal(snap.project?.code, 7792);
assert.equal(snap.gaussBoaga.code, 3004);
assert.ok(snap.mgrs?.startsWith('33T TG'));
assert.equal(snap.catasto.originId, 'RM');

for (const c of [4326, 3857, 7791, 7792, 7793, 7794, 3003, 3004, 25832, 32633, 23032]) {
  const wkt = esriPrjWkt(c);
  assert.ok(wkt && (wkt.startsWith('PROJCS[') || wkt.startsWith('GEOGCS[')), `missing WKT for EPSG:${c}`);
}

// 7. Shapefile proiettato in Gauss-Boaga (3004) con .prj, GeoJSON import, Report HTML 1-bit, Photo Geo-Index CSV
const proj = newProject('Rilievo Test', 'points', [12.496365, 41.902782]);
proj.maps[0].layers[0].dataset.features.push({
  id: 1,
  geometry: { Point: { x: 12.496365, y: 41.902782 } },
  attrs: proj.maps[0].layers[0].dataset.fields.map((f) =>
    f.name === 'name' ? { Text: 'CS1' } : f.name === 'elevation' ? { Float: 45.5 } : 'Null',
  ),
});
const shpZip = exportProjectShapefileZip(proj, 3004);
const shpZipStr = Buffer.from(shpZip).toString('latin1');
assert.ok(shpZipStr.includes('Monte_Mario_Italy_2'), 'Shapefile .prj missing Monte Mario WKT');

const gjParsed = parseGeoJson(
  JSON.stringify({
    type: 'FeatureCollection',
    features: [
      { type: 'Feature', properties: { name: 'GJ1', elevation: 120.5 }, geometry: { type: 'Point', coordinates: [12.5, 42.0] } },
      {
        type: 'Feature',
        properties: { code: 'AREA' },
        geometry: {
          type: 'Polygon',
          coordinates: [[[12.5, 42.0], [12.501, 42.0], [12.501, 42.001], [12.5, 42.0]]],
        },
      },
    ],
  }),
  7792,
);
assert.equal(gjParsed.points.length, 1);
assert.equal(gjParsed.points[0].name, 'GJ1');
assert.equal(gjParsed.lines.length, 1);
assert.equal(gjParsed.lines[0].closed, true);

const html = buildFieldReportHtml(proj, 7792);
assert.ok(html.includes('<svg') && html.includes('Convergence') && html.includes('Combined CSF') && html.includes('CS1'), 'HTML report incomplete');

const photoCsv = exportPhotoGeoIndexCsv(
  [{ imageName: '360_1.jpg', layer: 'Panoramas 360', feature: 'S1', e: 292000, n: 4642000, h: 45.5, lon: 12.496, lat: 41.902, headingDeg: 180 }],
  7792,
);
assert.ok(photoCsv.includes('360_1.jpg') && photoCsv.includes('7792'), 'Photo Geo-Index CSV invalid');

console.log('crs_tools: Gauss-Boaga, RDN2008 7793/7794, custom PROJ, DMS, MGRS, factors, projected SHP, GeoJSON & Report OK');
