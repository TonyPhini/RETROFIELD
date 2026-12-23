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
  headingRef: 'M',
  description: 'Città di Sutri – “P101”',
});
const gIt = parseExifGps(taggedIt);
near(gIt.lon!, 12.496365, 1e-6, 'IT lon');
near(gIt.lat!, 41.902782, 1e-6, 'IT lat');
near(gIt.altitude!, 142.35, 1e-3, 'IT alt');
near(gIt.headingDeg!, 217.5, 1e-2, 'IT heading');
assert.equal(gIt.headingRef, 'M');
assert.ok(new TextDecoder().decode(taggedIt).includes('Citta di Sutri - "P101"\0'), 'plain letters instead of random bytes');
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

// I dati della fotocamera restano, anche big-endian e su un'immagine ridisegnata senza EXIF.
const be: number[] = [0x4d, 0x4d, 0, 42, 0, 0, 0, 8];
const u16 = (v: number) => [v >> 8, v & 255];
const u32 = (v: number) => [0, 0, ...u16(v)];
// IFD0 a 8 (4 voci, 54 byte) → testi a 62 → EXIF a 74 (4 voci, 54 byte) → dati a 128
be.push(...u16(4), ...u16(0x010f), ...u16(2), ...u32(6), ...u32(62), ...u16(0x0110), ...u16(2), ...u32(6), ...u32(68));
be.push(...u16(0x0112), ...u16(3), ...u32(1), ...u16(6), 0, 0, ...u16(0x8769), ...u16(4), ...u32(1), ...u32(74), 0, 0, 0, 0);
be.push(...[...'Apple\0ip 14\0'].map((c) => c.charCodeAt(0)));
be.push(...u16(4), ...u16(0x8827), ...u16(3), ...u32(1), ...u16(400), 0, 0, ...u16(0x9003), ...u16(2), ...u32(20), ...u32(136));
be.push(...u16(0x9011), ...u16(2), ...u32(7), ...u32(156), ...u16(0x920a), ...u16(5), ...u32(1), ...u32(128), 0, 0, 0, 0);
be.push(...u32(6860), ...u32(1000), ...[...'2026:06:01 10:20:30\0+02:00\0'].map((c) => c.charCodeAt(0)));
const shot = new Uint8Array([0xff, 0xd8, 0xff, 0xe1, ...u16(be.length + 8), 0x45, 0x78, 0x69, 0x66, 0, 0, ...be, 0xff, 0xda, 0, 2, 0, 0xff, 0xd9]);
assert.equal(parseExifDateTime(shot), new Date(2026, 5, 1, 10, 20, 30).getTime());
const tags = (jpeg: Uint8Array) => {
  const v = new DataView(jpeg.buffer, jpeg.byteOffset);
  const out = new Map<number, string>();
  const read = (at: number) => {
    for (let i = 0; i < v.getUint16(at, true); i++) {
      const e = at + 2 + i * 12;
      const [tag, type, n] = [v.getUint16(e, true), v.getUint16(e + 2, true), v.getUint32(e + 4, true)];
      const from = (type === 5 ? 8 : type === 2 ? 1 : type === 3 ? 2 : 4) * n <= 4 ? e + 8 : 12 + v.getUint32(e + 8, true);
      if (tag === 0x8769) read(12 + v.getUint32(e + 8, true));
      else if (type === 2) out.set(tag, new TextDecoder().decode(jpeg.subarray(from, from + n - 1)));
      else if (type === 3) out.set(tag, String(v.getUint16(from, true)));
      else if (type === 5) out.set(tag, String(v.getUint32(from, true) / v.getUint32(from + 4, true)));
    }
  };
  read(12 + v.getUint32(16, true));
  return out;
};
const when = parseExifDateTime(shot)!;
const redrawn = tags(injectExifGps(minimalJpeg, { timestampMs: when, camera: shot, description: 'US 12' }));
assert.deepEqual([0x010f, 0x0110, 0x010e, 0x8827, 0x920a, 0x9003, 0x9011].map((t) => redrawn.get(t)), ['Apple', 'ip 14', 'US 12', '400', '6.86', '2026:06:01 10:20:30', '+02:00']);
assert.equal(redrawn.get(0x0112), undefined, 'the pixels of a redrawn photo are already turned');
assert.equal(tags(injectExifGps(shot, { timestampMs: when })).get(0x0112), '6', 'an untouched photo keeps its orientation');
const plain = tags(injectExifGps(minimalJpeg, { timestampMs: ts }));
assert.equal(plain.get(0x010f), undefined, 'no invented camera');
assert.match(plain.get(0x9011)!, /^[+-]\d\d:\d\d$/);
for (let cut = 4; cut < shot.length; cut += 3) injectExifGps(shot.subarray(0, cut), { timestampMs: ts });
if (process.env.EXIF_OUT) (await import('node:fs')).writeFileSync(process.env.EXIF_OUT, injectExifGps(shot, { timestampMs: when, description: 'Città', lon: 12.5, lat: 41.9, headingDeg: 33, headingRef: 'M' }));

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
