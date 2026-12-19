// Verifica src/pano360.ts: EXIF DateTimeOriginal JPEG, riconoscimento SM-C200 e match su traccia GPS.
//   node scripts/check-pano360.ts

import assert from 'node:assert/strict';
import {
  isPanoramaSize,
  isSmC200DualFisheye,
  matchPhotosToTrack,
  parseExifDateTime,
} from '../src/pano360.ts';
import type { TrackPoint } from '../src/tracks.ts';

const near = (a: number, b: number, tol = 1e-5, what = '') =>
  assert.ok(Math.abs(a - b) <= tol, `${what}: ${a} ≠ ${b}`);

assert.equal(isPanoramaSize(7776, 3888), true);
assert.equal(isPanoramaSize(4000, 3000), false);
assert.equal(isSmC200DualFisheye(7776, 3888), true);
assert.equal(isSmC200DualFisheye(5472, 2736), true);
assert.equal(isSmC200DualFisheye(1920, 1080), false);

// Costruisci un JPEG minimo con APP1 EXIF (little endian) contenente DateTimeOriginal = "2026:12:11 14:05:30\0"
const dateStr = '2026:12:11 14:05:30\0';
const tiffLen = 8 + (2 + 12 + 4) + (2 + 12 + 4) + dateStr.length;
const segLen = 2 + 6 + tiffLen;
const jpeg = new Uint8Array(2 + 2 + segLen + 2);
const dv = new DataView(jpeg.buffer);
jpeg[0] = 0xff; jpeg[1] = 0xd8; // SOI
jpeg[2] = 0xff; jpeg[3] = 0xe1; // APP1
dv.setUint16(4, segLen, false);
jpeg.set(new TextEncoder().encode('Exif\0\0'), 6);
const t = 12;
jpeg[t] = 0x49; jpeg[t + 1] = 0x49; // "II" little-endian
dv.setUint16(t + 2, 42, true);
dv.setUint32(t + 4, 8, true); // IFD0 offset
// IFD0: 1 entry -> ExifIFDPointer (0x8769) pointing to offset 26
dv.setUint16(t + 8, 1, true);
dv.setUint16(t + 10, 0x8769, true);
dv.setUint16(t + 12, 4, true);
dv.setUint32(t + 14, 1, true);
dv.setUint32(t + 18, 26, true);
// ExifIFD at offset 26: 1 entry -> DateTimeOriginal (0x9003) at offset 44
dv.setUint16(t + 26, 1, true);
dv.setUint16(t + 28, 0x9003, true);
dv.setUint16(t + 30, 2, true);
dv.setUint32(t + 32, dateStr.length, true);
dv.setUint32(t + 36, 44, true);
jpeg.set(new TextEncoder().encode(dateStr), t + 44);
jpeg[jpeg.length - 2] = 0xff; jpeg[jpeg.length - 1] = 0xd9; // EOI

const parsed = parseExifDateTime(jpeg);
assert.equal(parsed, new Date(2026, 11, 11, 14, 5, 30).getTime());

// Abbinamento foto 360° su traccia GPS/RTK con interpolazione lineare e offset orologio
const t0 = Date.UTC(2026, 11, 11, 10, 0, 0);
const track: TrackPoint[] = [
  { lon: 12.500, lat: 42.000, ele: 100, t: t0 },
  { lon: 12.500, lat: 42.002, ele: 120, t: t0 + 20_000 },
];
const matched = matchPhotosToTrack(
  [
    { name: '360_0001.JPG', timestampMs: t0 + 10_000 }, // esattamente a metà -> lat 42.001, ele 110, heading 0° (Nord)
    { name: '360_0002.JPG', timestampMs: t0 + 500_000 }, // troppo lontana -> scartata
  ],
  track,
  0,
  60,
);
assert.equal(matched.length, 1);
near(matched[0].lon, 12.500, 1e-6, 'lon');
near(matched[0].lat, 42.001, 1e-6, 'lat');
near(matched[0].ele!, 110, 1e-3, 'ele');
near(matched[0].headingDeg, 0, 0.2, 'heading north');

console.log('pano360: EXIF DateTime, SM-C200 detection, track geotag interpolation OK');
