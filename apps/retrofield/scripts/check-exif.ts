// Verifica src/exif.ts: scrittura e lettura round-trip EXIF GPS (lat, lon, quota, bussola, DateTimeOriginal).
//   node scripts/check-exif.ts

import assert from 'node:assert/strict';
import { injectExifGps, parseExifGps } from '../src/exif.ts';
import { parseExifDateTime } from '../src/pano360.ts';

const near = (a: number, b: number, tol = 1e-5, what = '') =>
  assert.ok(Math.abs(a - b) <= tol, `${what}: ${a} ≠ ${b}`);

const minimalJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xda, 0x00, 0x02, 0x00, 0xff, 0xd9]);
const ts = new Date(2026, 11, 15, 16, 45, 12).getTime();

// Emisfero Nord-Est (Italia) + quota positiva + azimut
const taggedIt = injectExifGps(minimalJpeg, {
  lon: 12.496365,
  lat: 41.902782,
  altitude: 142.35,
  headingDeg: 217.5,
  timestampMs: ts,
  model: 'P101',
});
const gIt = parseExifGps(taggedIt);
near(gIt.lon!, 12.496365, 1e-6, 'IT lon');
near(gIt.lat!, 41.902782, 1e-6, 'IT lat');
near(gIt.altitude!, 142.35, 1e-3, 'IT alt');
near(gIt.headingDeg!, 217.5, 1e-2, 'IT heading');
assert.equal(parseExifDateTime(taggedIt), ts);

// Emisfero Sud-Ovest + quota negativa + sovrascrittura EXIF esistente
const taggedSw = injectExifGps(taggedIt, {
  lon: -70.64827,
  lat: -33.45694,
  altitude: -12.4,
  headingDeg: 15.25,
  timestampMs: ts,
});
const gSw = parseExifGps(taggedSw);
near(gSw.lon!, -70.64827, 1e-6, 'SW lon');
near(gSw.lat!, -33.45694, 1e-6, 'SW lat');
near(gSw.altitude!, -12.4, 1e-3, 'SW alt');
near(gSw.headingDeg!, 15.25, 1e-2, 'SW heading');

// Hardening su buffer EXIF troncati o malformati (nessun RangeError)
for (let cut = 4; cut < taggedIt.length; cut += 7) {
  const partial = taggedIt.subarray(0, cut);
  const res = parseExifGps(partial);
  assert.ok(res && typeof res === 'object');
}
const bogusPtr = taggedIt.slice();
bogusPtr[16] = 0xff;
bogusPtr[17] = 0xff;
assert.equal(parseExifGps(bogusPtr).lat, null);

console.log('exif: GPS WGS84, altitude, heading, DateTimeOriginal round-trip + malformed hardening OK');
