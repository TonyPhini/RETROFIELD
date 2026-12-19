// Supporto Samsung Gear 360 (SM-C200) e foto panoramiche 360° (logica pura senza DOM):
// - Lettura EXIF DateTimeOriginal / DateTime dai JPEG della microSD
// - Riconoscimento panorami 2:1 (equirettangolare e dual-fisheye SM-C200 7776×3888)
// - Abbinamento per timestamp tra scatti 360° e tracce GPS/RTK con interpolazione e direzione.

import { bearingDeg, type TrackPoint } from './tracks.ts';

export interface PhotoTimestamp {
  name: string;
  timestampMs: number;
}

export interface MatchedPhoto {
  name: string;
  timestampMs: number;
  lon: number;
  lat: number;
  ele: number | null;
  headingDeg: number;
  deltaSec: number;
}

/// Riconosce immagini panoramiche 360° (rapporto 2:1 entro ±5%, larghezza >= 800 px).
export function isPanoramaSize(width: number, height: number): boolean {
  if (width < 800 || height < 400) return false;
  const ratio = width / height;
  return ratio >= 1.9 && ratio <= 2.1;
}

/// Riconosce le risoluzioni tipiche dual-fisheye della Samsung Gear 360 2016 (SM-C200).
export function isSmC200DualFisheye(width: number, height: number): boolean {
  return (
    (width === 7776 && height === 3888) ||
    (width === 5472 && height === 2736) ||
    (width === 4096 && height === 2048) ||
    (width === 3840 && height === 1920)
  );
}

/// Converte una stringa EXIF "YYYY:MM:DD HH:MM:SS" in timestamp ms (ora locale).
export function parseExifDateString(raw: string): number | null {
  const m = raw.trim().match(/^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
  if (!m) return null;
  const [, y, mo, d, h, mi, s] = m.map(Number);
  const t = new Date(y, mo - 1, d, h, mi, s).getTime();
  return Number.isFinite(t) ? t : null;
}

/// Estrae DateTimeOriginal (0x9003) o DateTime (0x0132) dall'header EXIF di un JPEG.
export function parseExifDateTime(bytes: Uint8Array): number | null {
  if (bytes.byteLength < 12 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 2;
  while (pos + 4 <= bytes.byteLength) {
    if (bytes[pos] !== 0xff) break;
    const marker = bytes[pos + 1];
    if (marker === 0xda || marker === 0xd9) break; // SOS / EOI
    const segLen = dv.getUint16(pos + 2, false);
    if (segLen < 2 || pos + 2 + segLen > bytes.byteLength) break;
    if (marker === 0xe1 && segLen >= 16) {
      // APP1 "Exif\0\0"
      const hdr = String.fromCharCode(
        bytes[pos + 4],
        bytes[pos + 5],
        bytes[pos + 6],
        bytes[pos + 7],
        bytes[pos + 8],
        bytes[pos + 9],
      );
      if (hdr === 'Exif\0\0') {
        const tiff = pos + 10;
        const le = bytes[tiff] === 0x49 && bytes[tiff + 1] === 0x49; // "II"
        const be = bytes[tiff] === 0x4d && bytes[tiff + 1] === 0x4d; // "MM"
        if (!le && !be) return null;
        const ifd0Off = dv.getUint32(tiff + 4, le);
        const readAscii = (valOff: number, count: number): string => {
          const start = tiff + valOff;
          if (start < 0 || start + count > bytes.byteLength) return '';
          let s = '';
          for (let i = 0; i < count; i++) {
            const c = bytes[start + i];
            if (c === 0) break;
            s += String.fromCharCode(c);
          }
          return s;
        };
        const scanIfd = (relOff: number): { dateTime?: string; exifPtr?: number; dateOrig?: string } => {
          const base = tiff + relOff;
          if (base + 2 > bytes.byteLength) return {};
          const count = dv.getUint16(base, le);
          const out: { dateTime?: string; exifPtr?: number; dateOrig?: string } = {};
          for (let i = 0; i < count; i++) {
            const e = base + 2 + i * 12;
            if (e + 12 > bytes.byteLength) break;
            const tag = dv.getUint16(e, le);
            const cnt = dv.getUint32(e + 4, le);
            const val = dv.getUint32(e + 8, le);
            if (tag === 0x0132 && cnt >= 19) out.dateTime = readAscii(val, cnt);
            else if (tag === 0x8769) out.exifPtr = val;
            else if (tag === 0x9003 && cnt >= 19) out.dateOrig = readAscii(val, cnt);
          }
          return out;
        };
        const ifd0 = scanIfd(ifd0Off);
        if (ifd0.exifPtr != null) {
          const exif = scanIfd(ifd0.exifPtr);
          if (exif.dateOrig) {
            const t = parseExifDateString(exif.dateOrig);
            if (t != null) return t;
          }
        }
        if (ifd0.dateTime) return parseExifDateString(ifd0.dateTime);
      }
    }
    pos += 2 + segLen;
  }
  return null;
}

/// Abbina una lista di foto (con timestamp) a una traccia GPS/RTK, interpolando posizione,
/// quota e direzione di marcia. `offsetSec` compensa eventuali differenze di orologio della Gear 360.
export function matchPhotosToTrack(
  photos: PhotoTimestamp[],
  track: TrackPoint[],
  offsetSec = 0,
  maxGapSec = 60,
): MatchedPhoto[] {
  const valid = track.filter((p) => p.t > 0).sort((a, b) => a.t - b.t);
  if (valid.length < 2) return [];
  const out: MatchedPhoto[] = [];

  for (const ph of photos) {
    const t = ph.timestampMs + offsetSec * 1000;
    // Trova il segmento [a, b] che contiene t (o il punto più vicino entro maxGapSec).
    let lo = 0;
    let hi = valid.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (valid[mid].t < t) lo = mid + 1;
      else hi = mid;
    }
    const idx = lo;
    if (idx === 0) {
      const dSec = Math.abs(valid[0].t - t) / 1000;
      if (dSec > maxGapSec) continue;
      out.push({
        name: ph.name,
        timestampMs: t,
        lon: valid[0].lon,
        lat: valid[0].lat,
        ele: valid[0].ele,
        headingDeg: bearingDeg(valid[0].lon, valid[0].lat, valid[1].lon, valid[1].lat),
        deltaSec: dSec,
      });
      continue;
    }
    const a = valid[idx - 1];
    const b = valid[idx];
    const dToClosest = Math.min(Math.abs(t - a.t), Math.abs(b.t - t)) / 1000;
    if (t > b.t) {
      if (dToClosest > maxGapSec) continue;
      out.push({
        name: ph.name,
        timestampMs: t,
        lon: b.lon,
        lat: b.lat,
        ele: b.ele,
        headingDeg: bearingDeg(a.lon, a.lat, b.lon, b.lat),
        deltaSec: dToClosest,
      });
      continue;
    }
    const span = b.t - a.t;
    if (span / 1000 > maxGapSec * 2 && dToClosest > maxGapSec) continue;
    const f = span > 0 ? Math.max(0, Math.min(1, (t - a.t) / span)) : 0;
    const lon = a.lon + (b.lon - a.lon) * f;
    const lat = a.lat + (b.lat - a.lat) * f;
    const ele = a.ele != null && b.ele != null ? a.ele + (b.ele - a.ele) * f : (a.ele ?? b.ele);
    out.push({
      name: ph.name,
      timestampMs: t,
      lon,
      lat,
      ele,
      headingDeg: bearingDeg(a.lon, a.lat, b.lon, b.lat),
      deltaSec: dToClosest,
    });
  }
  return out;
}
