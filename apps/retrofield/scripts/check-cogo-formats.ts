// Verifica src/cogo.ts e src/formats.ts: COGO, report qualità GNSS, LandXML, Leica GSI, Shapefile.
//   node scripts/check-cogo-formats.ts

import assert from 'node:assert/strict';
import {
  cogoBearingIntersection,
  cogoDistanceIntersection,
  cogoInverse,
  cogoLineIntersection,
  cogoOffsetPolyline,
  cogoPolar,
  cogoPolygonMetrics,
  cogoResection3Pt,
  cogoStationOffset,
  cogoSubdivide,
  cogoSubdivideByInterval,
  computeQualityReport,
  computeTraverse,
} from '../src/cogo.ts';
import { esriPrjWkt } from '../src/crs_tools.ts';
import { crsFromPrj, exportProjectShapefileZip, parseGsi, parseLandXml, parseProjectCsv, parseShapefile, parseShapefileSet, unpackZip } from '../src/formats.ts';
import { fromWgs84, SYSTEMS } from '../src/geodesy.ts';
import { nmeaWithChecksum, renderSkyplotSvg, renderSnrBarsSvg } from '../src/skyplot.ts';
import { newProject } from '../src/newproject.ts';
import { cameraToView, viewToCamera } from '../src/rgis.ts';

const near = (a: number, b: number, tol = 1e-6, what = '') =>
  assert.ok(Math.abs(a - b) <= tol, `${what}: ${a} ≠ ${b}`);

// 1. COGO Inverse & Polar
const inv = cogoInverse({ e: 100, n: 200, h: 50 }, { e: 103, n: 204, h: 51.5 });
near(inv.horizDist, 5, 1e-9, 'horiz');
near(inv.dH!, 1.5, 1e-9, 'dH');
near(inv.azimuthDeg, 36.8698976, 1e-4, 'az deg');
near(inv.azimuthGon, (inv.azimuthDeg * 400) / 360, 1e-6, 'az gon');

const pol = cogoPolar({ e: 100, n: 200, h: 50 }, inv.azimuthDeg, inv.horizDist, inv.dH);
near(pol.e, 103, 1e-6, 'polar E');
near(pol.n, 204, 1e-6, 'polar N');
near(pol.h!, 51.5, 1e-6, 'polar H');

// 2. Intersezione rette
const ix = cogoLineIntersection([0, 0], [10, 10], [0, 10], [10, 0])!;
near(ix[0], 5, 1e-9, 'ix E');
near(ix[1], 5, 1e-9, 'ix N');
assert.equal(cogoLineIntersection([0, 0], [10, 0], [0, 5], [10, 5]), null);

// 3. Progressiva / Offset & Suddivisione
const so = cogoStationOffset({ e: 0, n: 0, h: 10 }, { e: 10, n: 0, h: 12 }, 5, 2)!;
near(so.e, 5, 1e-9, 'so E');
near(so.n, -2, 1e-9, 'so N (destra = sud)');
near(so.h!, 11, 1e-9, 'so H');

const sub = cogoSubdivide({ e: 0, n: 0, h: 0 }, { e: 12, n: 0, h: 3 }, 3);
assert.equal(sub.length, 2);
near(sub[0].e, 4, 1e-9);
near(sub[1].e, 8, 1e-9);

// 3b. Suddivisione a passo fisso con offset
const subInt = cogoSubdivideByInterval({ e: 0, n: 0, h: 10 }, { e: 25, n: 0, h: 15 }, 10, 2, true);
assert.equal(subInt.length, 4); // stations 0, 10, 20, 25
near(subInt[1].station, 10, 1e-9);
near(subInt[1].point.e, 10, 1e-9);
near(subInt[1].point.n, -2, 1e-9);
near(subInt[1].point.h!, 12, 1e-9);

// 3c. Trilaterazione (Dist-Dist)
const tri = cogoDistanceIntersection({ e: 0, n: 0, h: 10 }, 5, { e: 6, n: 0, h: 12 }, 5)!;
assert.ok(tri);
near(tri.left.e, 3, 1e-9, 'tri left E');
near(tri.left.n, 4, 1e-9, 'tri left N');
near(tri.right.e, 3, 1e-9, 'tri right E');
near(tri.right.n, -4, 1e-9, 'tri right N');
assert.equal(cogoDistanceIntersection({ e: 0, n: 0, h: null }, 2, { e: 10, n: 0, h: null }, 2), null);

// 3d. Intersezione in avanti (Azimut-Azimut)
const fwd = cogoBearingIntersection({ e: 0, n: 0, h: null }, 45, { e: 10, n: 0, h: null }, 315)!;
assert.ok(fwd && fwd.forward);
near(fwd.point.e, 5, 1e-9, 'fwd E');
near(fwd.point.n, 5, 1e-9, 'fwd N');
assert.equal(cogoBearingIntersection({ e: 0, n: 0, h: null }, 30, { e: 10, n: 0, h: null }, 30), null);

// 3e. Stazione libera a 3 punti (Pothenot) + rilevamento cerchio pericoloso
{
  const A = { e: 0, n: 100, h: null };
  const B = { e: 60, n: 140, h: null };
  const C = { e: 130, n: 90, h: null };
  const trueP = { e: 55, n: 25, h: null };
  const az = (t: { e: number; n: number }) => ((Math.atan2(t.e - trueP.e, t.n - trueP.n) * 180) / Math.PI + 360) % 360;
  const al = (az(B) - az(A) + 360) % 360;
  const be = (az(C) - az(B) + 360) % 360;
  const res = cogoResection3Pt(A, B, C, al, be)!;
  assert.ok(res, 'Pothenot solution missing');
  near(res.point.e, trueP.e, 1e-6, 'Pothenot E');
  near(res.point.n, trueP.n, 1e-6, 'Pothenot N');
  assert.ok(res.residualDeg < 1e-6, 'Pothenot residual');

  // Cerchio pericoloso: P, A, B, C sul medesimo cerchio di raggio 50 centrato in (0,0)
  const dA = { e: -50, n: 0, h: null };
  const dB = { e: 0, n: 50, h: null };
  const dC = { e: 50, n: 0, h: null };
  const dP = { e: 0, n: -50, h: null };
  const daz = (t: { e: number; n: number }) => ((Math.atan2(t.e - dP.e, t.n - dP.n) * 180) / Math.PI + 360) % 360;
  assert.equal(cogoResection3Pt(dA, dB, dC, (daz(dB) - daz(dA) + 360) % 360, (daz(dC) - daz(dB) + 360) % 360), null);
}

// 3f. Poligonale chiusa con compensazione Bowditch
const trav = computeTraverse(
  { e: 1000, n: 2000, h: 50 },
  [
    { label: 'T1', azimuthDeg: 90, distance: 100, dH: 1.0 },
    { label: 'T2', azimuthDeg: 180, distance: 100, dH: -0.5 },
    { label: 'T3', azimuthDeg: 270, distance: 100.04, dH: -0.5 },
    { label: 'T4', azimuthDeg: 0, distance: 100.03, dH: 0.04 },
  ],
  { e: 1000, n: 2000, h: 50 },
);
assert.equal(trav.closed, true);
near(trav.misclosureE!, -0.04, 1e-6, 'trav fE');
near(trav.misclosureN!, 0.03, 1e-6, 'trav fN');
near(trav.linearMisclosure!, 0.05, 1e-6, 'trav fL');
near(trav.misclosureH!, 0.04, 1e-6, 'trav fH');
assert.ok(trav.precisionDenom! > 8000, `trav precision: ${trav.precisionDenom}`);
// Il punto finale compensato chiude esattamente sullo start
const lastStn = trav.stations[trav.stations.length - 1];
near(lastStn.adjusted.e, 1000, 1e-9, 'trav close E');
near(lastStn.adjusted.n, 2000, 1e-9, 'trav close N');
near(lastStn.adjusted.h!, 50, 1e-9, 'trav close H');

// 3g. Area piana, perimetro e baricentro
const pm = cogoPolygonMetrics([
  { e: 0, n: 0, h: 10 },
  { e: 10, n: 0, h: 12 },
  { e: 10, n: 20, h: 14 },
  { e: 0, n: 20, h: 12 },
])!;
near(pm.areaM2, 200, 1e-9, 'poly area');
near(pm.perimeterM, 60, 1e-9, 'poly perim');
near(pm.centroid.e, 5, 1e-9, 'poly cx');
near(pm.centroid.n, 10, 1e-9, 'poly cy');
near(pm.centroid.h!, 12, 1e-9, 'poly ch');
// Le stesse aree con coordinate vere (UTM 33N): anche un'area di un metro ha il baricentro al suo posto.
for (const side of [0.5, 1, 5, 20, 100]) {
  const [e0, n0] = [366_512.437, 4_692_118.262];
  const c = cogoPolygonMetrics([{ e: e0, n: n0 }, { e: e0 + side, n: n0 }, { e: e0 + side, n: n0 + side }, { e: e0, n: n0 + side }])!;
  near(c.centroid.e, e0 + side / 2, 1e-6, `centroid E, ${side} m`);
  near(c.centroid.n, n0 + side / 2, 1e-6, `centroid N, ${side} m`);
  near(c.areaM2, side * side, 1e-5, `area, ${side} m`);
  const t = cogoPolygonMetrics([{ e: e0, n: n0 }, { e: e0, n: n0 + 3 * side }, { e: e0 + 3 * side, n: n0 }])!;
  near(t.centroid.e, e0 + side, 1e-6, `clockwise triangle E, ${side} m`);
  near(t.centroid.n, n0 + side, 1e-6, `clockwise triangle N, ${side} m`);
}

// 3h. Camera bookmark round-trip (viewToCamera ↔ cameraToView)
const cam = viewToCamera([12.4964, 41.9028], 16.5);
const vw = cameraToView(cam);
near(vw.center[0], 12.4964, 1e-6, 'cam lon');
near(vw.center[1], 41.9028, 1e-6, 'cam lat');
near(vw.zoom, 16.5, 1e-6, 'cam zoom');

// 3i. CAD polilinea parallela (angoli retti mitrati a destra e sinistra)
const corner = [
  { e: 0, n: 0, h: 10 },
  { e: 10, n: 0, h: 10 },
  { e: 10, n: 10, h: 10 },
];
const offRight = cogoOffsetPolyline(corner, 2);
assert.equal(offRight.length, 3);
near(offRight[0].e, 0, 1e-6);
near(offRight[0].n, -2, 1e-6);
near(offRight[1].e, 12, 1e-6);
near(offRight[1].n, -2, 1e-6);
near(offRight[2].e, 12, 1e-6);
near(offRight[2].n, 10, 1e-6);

// 3j. Skyplot SVG, SNR bars & NMEA checksum
const sentence = nmeaWithChecksum('GPGGA,120000.00,4200.0000,N,01200.0000,E,4,12,0.8,50.0,M,48.0,M,1.0,0000');
assert.ok(sentence.startsWith('$GPGGA,') && /\*[0-9A-F]{2}$/.test(sentence));
const sampleSky = [
  { constellation: 'GPS', prn: 3, elevation: 65, azimuth: 120, snr: 44, used: true },
  { constellation: 'GAL', prn: 5, elevation: 52, azimuth: 75, snr: 41, used: true },
  { constellation: 'BDS', prn: 21, elevation: 22, azimuth: 300, snr: 25, used: false },
];
const skySvg = renderSkyplotSvg(sampleSky);
assert.ok(skySvg.includes('<svg') && skySvg.includes('G3') && skySvg.includes('E5') && skySvg.includes('C21'));
const snrSvg = renderSnrBarsSvg(sampleSky);
assert.ok(snrSvg.includes('<rect') && snrSvg.includes('G3'));

// 4. Report qualità GNSS
const qr = computeQualityReport([
  { name: 'CP1', e: 100.000, n: 200.000, h: 50.000, solution: 'fix', sigmaH: 0.012, sigmaV: 0.02, pdop: 1.4, epochs: 5, antenna: '2.00m', corrections: 'rtk/mount' },
  { name: 'CP1', e: 100.010, n: 200.000, h: 50.020, solution: 'fix', sigmaH: 0.014, sigmaV: 0.022, pdop: 1.6, epochs: 5, antenna: '2.00m', corrections: 'rtk/mount' },
  { name: 'P2', e: 110, n: 210, h: 51, solution: 'float', sigmaH: 0.15, sigmaV: 0.25, pdop: 2.1, epochs: 1, antenna: '2.00m', corrections: 'rtk/mount' },
]);
assert.equal(qr.total, 3);
assert.equal(qr.bySolution.fix, 2);
assert.equal(qr.bySolution.float, 1);
assert.equal(qr.repeated.length, 1);
near(qr.repeated[0].rmsH, 0.005, 1e-6, 'repeated rmsH');

// 5. LandXML 1.2 import
const lxml = parseLandXml(`<?xml version="1.0"?><LandXML><CgPoints>
  <CgPoint name="101" code="MU">4600100.250 300050.500 120.400</CgPoint>
  <CgPoint name="102" code="MU">4600110.250 300060.500 121.000</CgPoint>
</CgPoints><Breaklines><Breakline name="WALL"><PntRef pntRef="101"/><PntRef pntRef="102"/></Breakline></Breaklines></LandXML>`);
assert.equal(lxml.points.length, 2);
near(lxml.points[0].e, 300050.5, 1e-6);
near(lxml.points[0].n, 4600100.25, 1e-6);
assert.equal(lxml.lines.length, 1);
assert.equal(lxml.lines[0].coords.length, 2);

// 6. Leica GSI-8 import
const gsi = parseGsi(`110001+00000101 81..10+00300050500 82..10+04600100250 83..10+000120400 71....+00000MU1`);
assert.equal(gsi.points.length, 1);
assert.equal(gsi.points[0].name, '101');
assert.equal(gsi.points[0].code, 'MU1');
near(gsi.points[0].e, 300050.5, 1e-3);
near(gsi.points[0].n, 4600100.25, 1e-3);
near(gsi.points[0].h!, 120.4, 1e-3);

// 7. Shapefile ZIP export + .shp binary parse round-trip
const proj = newProject('ShpTest', 'topo', [12.5, 42.0], 7791);
const ptsLayer = proj.maps[0].layers.find((l) => l.dataset.geometry_type === 'Point')!;
ptsLayer.dataset.features.push({
  id: 1,
  geometry: { Point: { x: 12.5, y: 42.0 } },
  attrs: ptsLayer.dataset.fields.map(() => 'Null'),
});
const zip = exportProjectShapefileZip(proj);
assert.ok(zip.length > 200);
// Estrai il primo file .shp dallo ZIP (local header firma 0x04034b50) e verificalo con parseShapefile
const dv = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
assert.equal(dv.getUint32(0, true), 0x04034b50);
const nameLen = dv.getUint16(26, true);
const dataLen = dv.getUint32(18, true);
const shpBytes = zip.subarray(30 + nameLen, 30 + nameLen + dataLen);
const parsedShp = parseShapefile(shpBytes, 'Test');
assert.equal(parsedShp.points.length, 1);
near(parsedShp.points[0].e, 12.5, 1e-6);
near(parsedShp.points[0].n, 42.0, 1e-6);

// 8. Shapefile: testi interi, nomi unici in 10 caratteri, tutti i campi, buchi nel verso giusto
const many = newProject('Shp2', 'topo', [12.5, 42.0], 7791);
const square = (x: number, y: number, d: number) => [[x, y], [x + d, y], [x + d, y + d], [x, y + d], [x, y]].map(([a, b]) => ({ x: a, y: b }));
const areaLayer = structuredClone(ptsLayer);
areaLayer.id = 90;
areaLayer.name = 'Aree';
areaLayer.dataset.geometry_type = 'Polygon';
areaLayer.dataset.fields = [
  { name: 'descrizione_breve', ty: 'Text' },
  { name: 'descrizione_lunga', ty: 'Text' },
  ...Array.from({ length: 38 }, (_, i) => ({ name: `campo${i}`, ty: 'Text' })),
] as any;
const longText = 'È così che la muratura prosegue verso nord. '.repeat(5);
areaLayer.dataset.features = [
  // Contorno e buco tutti e due antiorari, come può disegnarli chiunque.
  { id: 1, geometry: { Polygon: [[square(12.5, 42, 0.001), square(12.5003, 42.0003, 0.0002)]] }, attrs: [{ Text: longText }, { Text: 'è'.repeat(200) }, ...Array.from({ length: 38 }, (_, i) => ({ Text: `v${i}` }))] },
] as any;
many.maps[0].layers = [areaLayer];
const shpNotes: string[] = [];
const manyZip = exportProjectShapefileZip(many, 7791, shpNotes);
const entries = new Map<string, Uint8Array>();
for (let at = 0, v = new DataView(manyZip.buffer, manyZip.byteOffset); v.getUint32(at, true) === 0x04034b50; ) {
  const [nl, dl] = [v.getUint16(at + 26, true), v.getUint32(at + 18, true)];
  entries.set(new TextDecoder().decode(manyZip.subarray(at + 30, at + 30 + nl)), manyZip.subarray(at + 30 + nl, at + 30 + nl + dl));
  at += 30 + nl + dl;
}
assert.equal(new TextDecoder().decode(entries.get('Aree.cpg')), 'UTF-8');
const dbf = entries.get('Aree.dbf')!;
const header = new DataView(dbf.buffer, dbf.byteOffset).getUint16(8, true);
const cols = Array.from({ length: (header - 33) / 32 }, (_, i) => dbf.subarray(32 + i * 32, 64 + i * 32));
const colNames = cols.map((c) => new TextDecoder().decode(c.subarray(0, 11)).replace(/\0+$/, ''));
assert.equal(cols.length, 40);
assert.deepEqual(colNames.slice(0, 2), ['descrizion', 'descrizi_1']);
assert.equal(new Set(colNames).size, 40);
const cell = (i: number) => {
  const from = header + 1 + cols.slice(0, i).reduce((s, c) => s + c[16], 0);
  return new TextDecoder('utf-8', { fatal: true }).decode(dbf.subarray(from, from + cols[i][16])).trimEnd();
};
assert.equal(cell(0), longText.trimEnd());
assert.equal(cell(1), 'è'.repeat(127), 'cut between two letters');
assert.equal(cell(39), 'v37');
assert.equal(shpNotes.length, 1);
assert.match(shpNotes[0], /descrizione_lunga.*254/);
const shp2 = entries.get('Aree.shp')!;
const sv2 = new DataView(shp2.buffer, shp2.byteOffset);
const rings = [0, 1].map((k) => {
  const from = sv2.getInt32(108 + 44 + k * 4, true);
  const to = k ? sv2.getInt32(108 + 40, true) : sv2.getInt32(108 + 48, true);
  return Array.from({ length: to - from }, (_, i) => [0, 8].map((o) => sv2.getFloat64(108 + 52 + (from + i) * 16 + o, true)));
});
const signed = (r: number[][]) => r.slice(1).reduce((s, p, i) => s + (r[i][0] - r[0][0]) * (p[1] - r[0][1]) - (p[0] - r[0][0]) * (r[i][1] - r[0][1]), 0) / 2;
assert.ok(signed(rings[0]) < 0 && signed(rings[1]) > 0, 'outline clockwise, hole counter-clockwise');
if (process.env.SHP_OUT) (await import('node:fs')).writeFileSync(process.env.SHP_OUT, manyZip);

// 9. L'app riapre quello che esporta: Shapefile (.zip) e CSV unico, con nomi, codici e quote
const back = newProject('Back', 'topo', [15.001, 42.0], 7792);
const survey = back.maps[0].layers.find((l) => l.name === 'Survey points')!;
const value: Record<string, unknown> = { name: { Text: 'M 1' }, code: { Text: 'MU' }, elevation: { Float: 950.125 }, description: { Text: 'È qui, "angolo"' } };
survey.dataset.features.push({ id: 7, geometry: { Point: { x: 15.001, y: 42.0 } }, attrs: survey.dataset.fields.map((f) => value[f.name] ?? 'Null') } as any);
const expected = fromWgs84(7792, 15.001, 42.0);
const same = (got: ReturnType<typeof parseShapefileSet>, what: string) => {
  assert.equal(got.crs, 7792, `${what}: system`);
  assert.equal(got.points.length, 1, what);
  const p = got.points[0];
  assert.deepEqual([p.name, p.code, p.h, p.description], ['M 1', 'MU', 950.125, 'È qui, "angolo"'], what);
  near(p.e, expected.x, 1e-3, `${what} E`);
  near(p.n, expected.y, 1e-3, `${what} N`);
};
same(parseShapefileSet(await unpackZip(exportProjectShapefileZip(back, 7792)), 32633), 'zip in the project system');
same(parseShapefileSet(await unpackZip(exportProjectShapefileZip(back, null)), 7792), 'zip in WGS84');
const csvText =
  '\uFEFFlayer,id,geometry,x_EPSG7792,y_EPSG7792,lon_WGS84,lat_WGS84,wkt_EPSG7792,Name,Code,Elevation (m a.s.l.),description\r\n' +
  `Survey points,7,Point,${expected.x},${expected.y},15.001,42,POINT (${expected.x} ${expected.y}),M 1,MU,950.125,"È qui, ""angolo"""\r\n` +
  'Point codes,1,Point,1,2,3,4,POINT (1 2),,MU,,Wall\r\n' +
  'Linework,1,Polyline,,,,,"LINESTRING (1 2, 3 4, 5 6)",,MU,,"due\nrighe"\r\n';
same({ ...parseProjectCsv(csvText, 32633)! }, 'CSV');
assert.deepEqual(parseProjectCsv(csvText, 7792)!.lines, [{ layer: 'MU', coords: [[1, 2, null], [3, 4, null], [5, 6, null]], closed: false }]);
assert.equal(parseProjectCsv('1,292948.962,4652799.806,231.450,CS\n', 7792), null);
for (const s of SYSTEMS.filter((s) => !s.geographic)) if (esriPrjWkt(s.code)) assert.equal(crsFromPrj(esriPrjWkt(s.code)!), s.code, `.prj of ${s.name}`);
assert.equal(crsFromPrj('PROJCS["Unknown_Grid",GEOGCS["x"],PARAMETER["Central_Meridian",11.0]]'), null);
await assert.rejects(unpackZip(new Uint8Array(100)), /valid ZIP/);
if (process.env.SHP_IN)
  for (const zipFile of process.env.SHP_IN.split(' ')) {
    const got = parseShapefileSet(await unpackZip(new Uint8Array((await import('node:fs')).readFileSync(zipFile))), 7792);
    console.log(zipFile.split('/').pop(), got.crs, got.note ?? '', JSON.stringify(got.points), got.lines.length ? JSON.stringify(got.lines) : '');
  }

console.log('cogo & formats: inverse, polar, intersect, offset, quality, LandXML, GSI, Shapefile OK');
