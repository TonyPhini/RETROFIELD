// Verifica src/dtm.ts e src/catasto.ts: TIN Delaunay, interpolazione, curve di livello,
// sezioni 1-bit, volumi sterro/riporto esatti, Cassini-Soldner e Pregeo .dat.
//   node scripts/check-dtm-catasto.ts

import assert from 'node:assert/strict';
import {
  computeSection,
  computeVolumeBetweenTins,
  computeVolumeToPlane,
  generateContours,
  sampleTinElevation,
  sectionProfileSvg,
  triangulateTin,
  type TinPoint,
} from '../src/dtm.ts';
import {
  CATASTO_ORIGINS,
  cassiniToWgs84,
  exportPregeoDat,
  nearestCatastoOrigin,
  parsePregeoDat,
  wgs84ToCassini,
} from '../src/catasto.ts';

const near = (a: number, b: number, tol = 1e-4, what = '') =>
  assert.ok(Math.abs(a - b) <= tol, `${what}: ${a} ≠ ${b}`);

// 1. Piano inclinato esatto h(E, N) = 10 + 0.1*E + 0.2*N su un quadrato 10×10 m
const planePts: TinPoint[] = [
  { e: 0, n: 0, h: 10 },
  { e: 10, n: 0, h: 11 },
  { e: 10, n: 10, h: 13 },
  { e: 0, n: 10, h: 12 },
  { e: 5, n: 5, h: 11.5 },
];
const tin = triangulateTin(planePts);
assert.equal(tin.triangles.length, 4);
near(tin.area2D, 100, 1e-6, 'TIN area 2D');
near(sampleTinElevation(tin, 3, 4)!, 10 + 0.3 + 0.8, 1e-9, 'barycentric interpolation');
assert.equal(sampleTinElevation(tin, 20, 20), null);

// 2. Curve di livello ogni 0.5 m (tra 10 e 13 -> 10.5, 11.0, 11.5, 12.0, 12.5)
const contours = generateContours(tin, 0.5, 2);
assert.ok(contours.length >= 5, `expected >=5 contours, got ${contours.length}`);
assert.ok(contours.some((c) => Math.abs(c.elevation - 11.0) < 1e-6 && c.isIndex));

// 3. Sezione topografica diagonale + SVG 1-bit
const sec = computeSection(tin, [[0, 0], [10, 10]], 1);
near(sec.lengthM, Math.hypot(10, 10), 1e-6, 'section length');
near(sec.minH, 10, 1e-6);
near(sec.maxH, 13, 1e-6);
const svg = sectionProfileSvg(sec);
assert.ok(svg.includes('<svg') && svg.includes('#e3001b') && svg.includes('13.00m'));

// 4. Volume esatto rispetto al piano medio z = 11.5 m (sterro = riporto per simmetria!)
const volMid = computeVolumeToPlane(tin, 11.5);
near(volMid.totalAreaM2, 100, 1e-6, 'vol total area');
near(volMid.netM3, 0, 1e-6, 'symmetric cut = fill');
assert.ok(volMid.cutM3 > 0 && volMid.fillM3 > 0);
near(volMid.cutM3, volMid.fillM3, 1e-6, 'cut == fill');

// Volume rispetto a z = 10 m: media quota = 11.5 -> volume = 100 * 1.5 = 150 m³ esatti!
const volBase = computeVolumeToPlane(tin, 10.0);
near(volBase.cutM3, 150, 1e-6, 'exact analytical cut volume');
near(volBase.fillM3, 0, 1e-9, 'zero fill');

// Volume tra due TIN (actual = planePts, design = piano piatto a z = 10 -> ~150 m³)
const flatTin = triangulateTin(planePts.map((p) => ({ ...p, h: 10 })));
const volDiff = computeVolumeBetweenTins(tin, flatTin, 0.25);
near(volDiff.cutM3, 150, 1.5, 'TIN vs TIN cut volume');

// 5. Catasto Cassini-Soldner round-trip (< 1 mm)
const roma = CATASTO_ORIGINS.find((o) => o.id === 'RM')!;
assert.equal(nearestCatastoOrigin(12.48, 41.90).id, 'RM');
const cs = wgs84ToCassini(12.60, 42.10, roma);
const back = cassiniToWgs84(cs.xNord, cs.yEst, roma);
near(back.lon, 12.60, 1e-7, 'Cassini lon roundtrip');
near(back.lat, 42.10, 1e-7, 'Cassini lat roundtrip');

// 6. Libretto Pregeo (.dat) export & import round-trip
const dat = exportPregeoDat(
  'Rilievo Test',
  [
    { name: 'PF01', lon: 12.46, lat: 41.93, h: 120.5, e: 290000, n: 4645000, code: 'PF' },
    { name: '101', lon: 12.461, lat: 41.931, h: 121.2, e: 290083, n: 4645110, code: 'SP' },
  ],
  { municipality: 'ROMA', sheet: '42', surveyor: 'A. Fini', origin: roma },
);
assert.ok(dat.includes('0|') && dat.includes('1|PF01|') && dat.includes('2|101|') && dat.includes('8|PF01|'));
const parsedDat = parsePregeoDat(dat);
assert.equal(parsedDat.length, 2);
assert.equal(parsedDat[0].name, 'PF01');
near(parsedDat[0].h!, 120.5, 1e-3);

console.log('dtm & catasto: TIN, contours, section SVG, exact volumes, Cassini-Soldner, Pregeo OK');
