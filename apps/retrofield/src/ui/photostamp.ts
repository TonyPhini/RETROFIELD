// Timbro tecnico 1-bit stile Khimaira sulle foto di campo (progetto, codice/punto, coordinate
// E/N/H nel CRS, data/ora e azimut bussola) + iniezione automatica dei metadati EXIF GPS nei JPEG.

import { injectExifGps, parseExifGps, type PhotoExifMeta } from '../exif';
import { parseExifDateTime } from '../pano360';

const STAMP_KEY = 'retrofield.photostamp';

export function photoStampEnabled(): boolean {
  try {
    const v = localStorage.getItem(STAMP_KEY);
    return v == null ? true : v === '1';
  } catch {
    return true;
  }
}

export function setPhotoStampEnabled(on: boolean) {
  try {
    localStorage.setItem(STAMP_KEY, on ? '1' : '0');
  } catch {
    /* ignore */
  }
}

export interface PhotoStampInfo {
  project: string;
  label: string;
  crsShort: string;
  easting?: number | null;
  northing?: number | null;
  elevation?: number | null;
  lon?: number | null;
  lat?: number | null;
  headingDeg?: number | null;
  headingRef?: 'T' | 'M';
  timestampMs?: number;
  /// La foto com'era prima di essere ridotta: di lì vengono i dati della fotocamera.
  camera?: Uint8Array;
}

// L'EXIF sta all'inizio del file, in un segmento di 64 kB al massimo.
const HEAD = 256 * 1024;
const FRESH_MS = 5 * 60_000;

/// Data, direzione e dati della fotocamera della foto. Una foto presa dalla galleria non è stata
/// scattata adesso, e la bussola di adesso non dice dove guardava.
export async function withPhotoFacts(info: PhotoStampInfo, original: Blob): Promise<PhotoStampInfo> {
  const camera = new Uint8Array(await original.slice(0, HEAD).arrayBuffer());
  const now = info.timestampMs ?? Date.now();
  const modified = original instanceof File && original.lastModified > 0 ? original.lastModified : null;
  const takenMs = parseExifDateTime(camera) ?? modified;
  const fresh = original instanceof File && (takenMs == null || Math.abs(now - takenMs) < FRESH_MS);
  const own = parseExifGps(camera);
  return {
    ...info,
    camera,
    timestampMs: takenMs ?? now,
    headingDeg: own.headingDeg ?? (fresh ? info.headingDeg : null),
    headingRef: own.headingDeg != null ? own.headingRef : info.headingRef,
  };
}

export const exifOf = (info: PhotoStampInfo): PhotoExifMeta => ({
  lon: info.lon,
  lat: info.lat,
  altitude: info.elevation,
  headingDeg: info.headingDeg,
  headingRef: info.headingRef,
  timestampMs: info.timestampMs,
  description: [info.project, info.label].filter(Boolean).join(' - '),
  camera: info.camera,
});

/// Inserisce i metadati EXIF GPS/Quota/Bussola/Data in qualsiasi Blob JPEG senza alterare i pixel.
export async function applyPhotoExif(blob: Blob, meta: PhotoExifMeta): Promise<Blob> {
  if (blob.type && !/jpe?g/i.test(blob.type)) return blob;
  const raw = new Uint8Array(await blob.arrayBuffer());
  const tagged = injectExifGps(raw, meta);
  return new Blob([tagged.slice()], { type: 'image/jpeg' });
}

function fmtDate(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/// Applica la banda tecnica 1-bit in basso sulla foto e scrive i metadati EXIF GPS nel JPEG risultante.
export async function stampPhoto1Bit(source: Blob, info: PhotoStampInfo): Promise<Blob> {
  const ts = info.timestampMs ?? Date.now();
  const exifMeta = exifOf(info);

  const imgUrl = URL.createObjectURL(source);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = reject;
      el.src = imgUrl;
    });

    const w = img.naturalWidth;
    const h = img.naturalHeight;
    const barH = Math.max(54, Math.round(Math.min(w, h) * 0.085));
    const fontSize = Math.max(15, Math.round(barH * 0.31));
    const padX = Math.max(14, Math.round(barH * 0.28));

    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(img, 0, 0, w, h);

    // Banda inferiore 1-bit stile Khimaira: sfondo bianco, bordo superiore nero 3px, barra rossa a sinistra
    const y0 = h - barH;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, y0, w, barH);
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, y0, w, Math.max(3, Math.round(barH * 0.05)));
    ctx.fillStyle = '#e3001b';
    ctx.fillRect(0, y0, Math.max(8, Math.round(barH * 0.14)), barH);

    // Riga 1: RETROFIELD · Progetto · Etichetta   |   Data/Ora a destra
    ctx.fillStyle = '#000000';
    ctx.font = `bold ${fontSize}px ui-monospace, SFMono-Regular, Menlo, monospace`;
    ctx.textBaseline = 'middle';
    const leftX = padX + Math.max(8, Math.round(barH * 0.14));
    const line1Y = y0 + barH * 0.34;
    const line2Y = y0 + barH * 0.72;

    const headText = `RETROFIELD · ${info.project}${info.label ? ` · ${info.label}` : ''}`;
    const dateText = fmtDate(ts);
    ctx.textAlign = 'left';
    ctx.fillText(headText, leftX, line1Y, w - leftX - padX - fontSize * 12);
    ctx.textAlign = 'right';
    ctx.fillText(dateText, w - padX, line1Y);

    // Riga 2: Coordinate E/N/H (o WGS84) + CRS + Azimut bussola
    const parts: string[] = [];
    if (info.easting != null && info.northing != null) {
      parts.push(`E ${info.easting.toFixed(2)}  N ${info.northing.toFixed(2)}`);
    } else if (info.lat != null && info.lon != null) {
      parts.push(`${info.lat.toFixed(6)}°, ${info.lon.toFixed(6)}°`);
    }
    if (info.elevation != null) parts.push(`H ${info.elevation.toFixed(2)} m`);
    if (info.crsShort) parts.push(info.crsShort);
    if (info.headingDeg != null && Number.isFinite(info.headingDeg)) {
      const az = ((Math.round(info.headingDeg) % 360) + 360) % 360;
      parts.push(`Az ${String(az).padStart(3, '0')}°${info.headingRef === 'M' ? ' mag' : ''}`);
    }
    ctx.textAlign = 'left';
    ctx.font = `${Math.round(fontSize * 0.92)}px ui-monospace, SFMono-Regular, Menlo, monospace`;
    ctx.fillText(parts.join(' · ') || 'No GPS fix', leftX, line2Y, w - leftX - padX);

    const outBlob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('toBlob failed'))), 'image/jpeg', 0.88);
    });
    return applyPhotoExif(outBlob, exifMeta);
  } catch {
    return applyPhotoExif(source, exifMeta);
  } finally {
    URL.revokeObjectURL(imgUrl);
  }
}
