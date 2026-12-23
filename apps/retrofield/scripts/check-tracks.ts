// Verifica src/tracks.ts: Haversine, statistiche, profilo altimetrico, guida su traccia, GPX e KML.
//   node scripts/check-tracks.ts

import assert from 'node:assert/strict';
import {
  bearingDeg,
  computeTrackStats,
  elevationProfileSvg,
  exportGpx,
  exportKml,
  formatArea,
  formatLength,
  haversineM,
  parseGpx,
  parseKml,
  routeProgress,
  type TrackPoint,
} from '../src/tracks.ts';

const near = (a: number, b: number, tol = 1e-3, what = '') =>
  assert.ok(Math.abs(a - b) <= tol, `${what}: ${a} ≠ ${b}`);

// 1 grado di latitudine ≈ 111.195 km
const degLat = haversineM(12.5, 42.0, 12.5, 43.0);
near(degLat, 111195, 100, '1 deg lat');
near(bearingDeg(12.5, 42.0, 12.5, 43.0), 0, 1e-3, 'north bearing');
near(bearingDeg(12.5, 42.0, 13.5, 42.0), 89.66, 0.2, 'east bearing');

// Misure prese sulla mappa: al centimetro, non al metro come i percorsi.
assert.deepEqual([0.4, 2.48, 999.994, 1234.56].map(formatLength), ['0.40 m', '2.48 m', '999.99 m', '1.2346 km']);
assert.deepEqual([0.25, 12.345, 25_000].map(formatArea), ['0.2500 m²', '12.35 m²', '2.5000 ha (25000.0 m²)']);

const t0 = Date.UTC(2026, 10, 10, 8, 0, 0);
const pts: TrackPoint[] = [
  { lon: 12.500, lat: 42.000, ele: 100, t: t0 },
  { lon: 12.500, lat: 42.001, ele: 100.6, t: t0 + 60_000 }, // sotto deadband 1.5 m -> ignorato
  { lon: 12.500, lat: 42.002, ele: 112.0, t: t0 + 120_000 }, // +12 m
  { lon: 12.500, lat: 42.003, ele: 107.0, t: t0 + 180_000 }, // -5 m
];
const st = computeTrackStats(pts);
assert.equal(st.points, 4);
near(st.distanceM, 333.6, 2, 'distance');
near(st.gainM, 12, 0.1, 'gain');
near(st.lossM, 5, 0.1, 'loss');
assert.equal(st.minEle, 100);
assert.equal(st.maxEle, 112);
assert.equal(st.elapsedMs, 180_000);
assert.ok(st.movingMs > 0);

// Profilo altimetrico 1-bit SVG
const svg = elevationProfileSvg(pts);
assert.ok(svg.includes('<svg') && svg.includes('#e3001b') && svg.includes('112m') && svg.includes('100m'));

// Guida su traccia (follow route)
const route: [number, number][] = [[12.5, 42.0], [12.5, 42.01]];
const onTrack = routeProgress(12.5, 42.005, route, 25)!;
near(onTrack.distanceM, 0, 0.5, 'on track');
assert.equal(onTrack.offTrack, false);
const offTrack = routeProgress(12.501, 42.005, route, 25)!;
assert.ok(offTrack.distanceM > 70);
assert.equal(offTrack.offTrack, true);

// Round-trip GPX 1.1
const gpx = exportGpx('Test Survey', [{ name: 'T1', points: pts }], [{ name: 'WP1', description: 'Caposaldo', lon: 12.5, lat: 42.0, ele: 100 }]);
const pg = parseGpx(gpx);
assert.equal(pg.tracks.length, 1);
assert.equal(pg.tracks[0].name, 'Test Survey' ? 'T1' : '');
assert.equal(pg.tracks[0].points.length, 4);
near(pg.tracks[0].points[2].ele!, 112, 0.05);
assert.equal(pg.waypoints.length, 1);
assert.equal(pg.waypoints[0].name, 'WP1');
assert.equal(pg.waypoints[0].description, 'Caposaldo');

// Round-trip KML 2.2
const kml = exportKml('Test Survey', [{ name: 'T1', points: pts }], [{ name: 'WP1', description: 'Punto', lon: 12.5, lat: 42.0, ele: 100 }]);
const pk = parseKml(kml);
assert.equal(pk.tracks.length, 1);
assert.equal(pk.tracks[0].points.length, 4);
assert.equal(pk.waypoints.length, 1);
assert.equal(pk.waypoints[0].name, 'WP1');

console.log('tracks: stats, elevation SVG, follow-route, GPX/KML OK');
