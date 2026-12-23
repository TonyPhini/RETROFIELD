// Scrittura e lettura nativa di metadati EXIF (GPS WGS84, Quota, Direzione bussola, DateTimeOriginal)
// dentro file JPEG senza dipendenze esterne (verificata da scripts/check-exif.ts).

export interface PhotoExifMeta {
  lon?: number | null;
  lat?: number | null;
  altitude?: number | null;
  headingDeg?: number | null;
  /// Il nord di `headingDeg`: vero (T) o magnetico (M).
  headingRef?: 'T' | 'M';
  timestampMs?: number;
  software?: string;
  /// La fotocamera, se il file non la dice già.
  make?: string;
  model?: string;
  /// Che cosa si vede: il punto o l'elemento a cui è legata la foto.
  description?: string;
  /// Il JPEG da cui prendere i dati della fotocamera (o i suoi primi byte): serve quando
  /// l'immagine è stata ridisegnata e i suoi non li ha più. Di norma sono quelli del file stesso.
  camera?: Uint8Array;
}

export interface ParsedExifGps {
  lon: number | null;
  lat: number | null;
  altitude: number | null;
  headingDeg: number | null;
  headingRef?: 'T' | 'M';
}

function formatExifDate(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}:${p(d.getMonth() + 1)}:${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function degToDmsRationals(degAbs: number): [number, number][] {
  const d = Math.floor(degAbs);
  const mFloat = (degAbs - d) * 60;
  const m = Math.floor(mFloat);
  const s = Math.round((mFloat - m) * 60 * 10000);
  return [
    [d, 1],
    [m, 1],
    [s, 10000],
  ];
}

interface IfdEntry {
  tag: number;
  type: number; // 1=BYTE, 2=ASCII, 3=SHORT, 4=LONG, 5=RATIONAL
  count: number;
  data: Uint8Array;
}

/// I testi EXIF sono ASCII: «Città» diventa «Citta», non byte a caso.
const toAscii = (s: string) =>
  s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, '-').replace(/[^\x20-\x7e]/g, '?');

const text = (tag: number, s: string): IfdEntry => {
  const data = asciiBytes(toAscii(s));
  return { tag, type: 2, count: data.length, data };
};

// Dati della fotocamera da conservare. Restano fuori quelli che la riduzione della foto cambia
// (dimensioni, risoluzione sul sensore).
const KEEP_IFD0 = [0x010f, 0x0110];
const KEEP_EXIF = [
  0x829a, 0x829d, 0x8822, 0x8827, 0x9010, 0x9011, 0x9012, 0x9201, 0x9202, 0x9203, 0x9204, 0x9207, 0x9209, 0x920a, 0xa402, 0xa403, 0xa404,
  0xa405, 0xa432, 0xa433, 0xa434,
];
const TYPE_SIZE: Record<number, number> = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8 };

/// Le voci EXIF della fotocamera, riscritte little-endian. Un file rovinato non ne dà nessuna.
function cameraTags(jpeg: Uint8Array, keepIfd0 = KEEP_IFD0): { ifd0: IfdEntry[]; exif: IfdEntry[] } {
  const none = { ifd0: [], exif: [] };
  const t = tiffStart(jpeg);
  if (t < 0) return none;
  const dv = new DataView(jpeg.buffer, jpeg.byteOffset, jpeg.byteLength);
  const le = jpeg[t] === 0x49;
  const read = (at: number, keep: number[]): { entries: IfdEntry[]; exifAt: number } => {
    const entries: IfdEntry[] = [];
    let exifAt = -1;
    if (at < t || at + 2 > jpeg.byteLength) return { entries, exifAt };
    const n = dv.getUint16(at, le);
    for (let i = 0; i < n; i++) {
      const e = at + 2 + i * 12;
      if (e + 12 > jpeg.byteLength) break;
      const [tag, type, count] = [dv.getUint16(e, le), dv.getUint16(e + 2, le), dv.getUint32(e + 4, le)];
      if (tag === 0x8769) exifAt = t + dv.getUint32(e + 8, le);
      const len = (TYPE_SIZE[type] ?? 0) * count;
      if (!keep.includes(tag) || !len || len > 1024) continue;
      const from = len <= 4 ? e + 8 : t + dv.getUint32(e + 8, le);
      if (from + len > jpeg.byteLength) continue;
      const data = jpeg.slice(from, from + len);
      const word = type === 3 ? 2 : [4, 5, 9, 10].includes(type) ? 4 : 1;
      if (!le && word > 1) for (let k = 0; k < len; k += word) data.subarray(k, k + word).reverse();
      entries.push({ tag, type, count, data });
    }
    return { entries, exifAt };
  };
  const ifd0 = read(t + dv.getUint32(t + 4, le), keepIfd0);
  return { ifd0: ifd0.entries, exif: read(ifd0.exifAt, KEEP_EXIF).entries };
}

/// Dove comincia il blocco TIFF dell'EXIF, o -1.
function tiffStart(jpeg: Uint8Array): number {
  if (jpeg.byteLength < 12 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return -1;
  for (let pos = 2; pos + 18 <= jpeg.byteLength && jpeg[pos] === 0xff; ) {
    const marker = jpeg[pos + 1];
    if (marker === 0xda || marker === 0xd9) return -1;
    if (marker === 0xe1 && String.fromCharCode(...jpeg.subarray(pos + 4, pos + 10)) === 'Exif\0\0') {
      const order = String.fromCharCode(jpeg[pos + 10], jpeg[pos + 11]);
      return order === 'II' || order === 'MM' ? pos + 10 : -1;
    }
    pos += 2 + ((jpeg[pos + 2] << 8) | jpeg[pos + 3]);
  }
  return -1;
}

/// Ora locale rispetto a UTC in quel momento, come la scrive l'EXIF: «+01:00».
function utcOffset(ms: number): string {
  const m = -new Date(ms).getTimezoneOffset();
  const p = (n: number) => String(Math.floor(n)).padStart(2, '0');
  return `${m < 0 ? '-' : '+'}${p(Math.abs(m) / 60)}:${p(Math.abs(m) % 60)}`;
}

function asciiBytes(s: string): Uint8Array {
  const out = new Uint8Array(s.length + 1);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0x7f;
  out[s.length] = 0;
  return out;
}

function u32Bytes(v: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, v >>> 0, true);
  return b;
}

function rationalsBytes(pairs: [number, number][]): Uint8Array {
  const b = new Uint8Array(pairs.length * 8);
  const dv = new DataView(b.buffer);
  pairs.forEach(([num, den], i) => {
    dv.setUint32(i * 8, Math.round(num) >>> 0, true);
    dv.setUint32(i * 8 + 4, Math.round(den) >>> 0, true);
  });
  return b;
}

function buildIfd(entries: IfdEntry[], startOffset: number): { bytes: Uint8Array; nextOffset: number } {
  const sorted = [...entries].sort((a, b) => a.tag - b.tag);
  const tableLen = 2 + sorted.length * 12 + 4;
  let dataOff = startOffset + tableLen;
  const extraChunks: Uint8Array[] = [];

  const table = new Uint8Array(tableLen);
  const dv = new DataView(table.buffer);
  dv.setUint16(0, sorted.length, true);

  sorted.forEach((e, i) => {
    const pos = 2 + i * 12;
    dv.setUint16(pos, e.tag, true);
    dv.setUint16(pos + 2, e.type, true);
    dv.setUint32(pos + 4, e.count, true);
    if (e.data.length <= 4) {
      table.set(e.data, pos + 8);
    } else {
      dv.setUint32(pos + 8, dataOff, true);
      extraChunks.push(e.data);
      dataOff += e.data.length;
    }
  });
  dv.setUint32(tableLen - 4, 0, true); // next IFD = 0

  const total = tableLen + extraChunks.reduce((s, c) => s + c.length, 0);
  const out = new Uint8Array(total);
  out.set(table, 0);
  let cur = tableLen;
  for (const c of extraChunks) {
    out.set(c, cur);
    cur += c.length;
  }
  return { bytes: out, nextOffset: startOffset + total };
}

/// Costruisce un blocco APP1 `Exif\0\0` (TIFF little-endian) e lo inserisce nel JPEG subito dopo SOI.
/// Rimuove eventuali vecchi segmenti APP1 Exif duplicati mantenendo XMP / ICC / dati immagine intatti.
export function injectExifGps(jpeg: Uint8Array, meta: PhotoExifMeta): Uint8Array {
  if (jpeg.byteLength < 4 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) {
    return jpeg;
  }
  const dateStr = formatExifDate(meta.timestampMs ?? Date.now());
  const hasGps =
    meta.lat != null &&
    meta.lon != null &&
    Number.isFinite(meta.lat) &&
    Number.isFinite(meta.lon);

  const software = text(0x0131, meta.software || 'RETROFIELD');
  const date = (tag: number) => text(tag, dateStr);
  const camera = cameraTags(meta.camera ?? jpeg);
  const with_ = (list: IfdEntry[], more: IfdEntry[]) => [...list, ...more.filter((e) => !list.some((x) => x.tag === e.tag))];
  // L'orientamento vale per i pixel di questo file: chi ridisegna l'immagine li ha già girati.
  const orientation = cameraTags(jpeg, [0x0112]).ifd0;
  const ifd0Entries: IfdEntry[] = with_([...camera.ifd0, ...orientation], [
    ...(meta.make ? [text(0x010f, meta.make)] : []),
    ...(meta.model ? [text(0x0110, meta.model)] : []),
    ...(meta.description ? [text(0x010e, meta.description)] : []),
    software,
    date(0x0132),
    // Segnaposto per ExifIFD (0x8769) e GPSIFD (0x8825)
    { tag: 0x8769, type: 4, count: 1, data: u32Bytes(0) },
  ]);
  if (hasGps) ifd0Entries.push({ tag: 0x8825, type: 4, count: 1, data: u32Bytes(0) });

  // Senza il fuso orario l'ora di una foto non si confronta con quella del ricevitore.
  const zone = utcOffset(meta.timestampMs ?? Date.now());
  const exifEntries: IfdEntry[] = with_(camera.exif, [date(0x9003), date(0x9004), ...[0x9010, 0x9011, 0x9012].map((tag) => text(tag, zone))]);

  const gpsEntries: IfdEntry[] = [];
  if (hasGps) {
    const lat = meta.lat!;
    const lon = meta.lon!;
    gpsEntries.push(
      { tag: 0x0000, type: 1, count: 4, data: new Uint8Array([2, 3, 0, 0]) },
      { tag: 0x0001, type: 2, count: 2, data: asciiBytes(lat >= 0 ? 'N' : 'S') },
      { tag: 0x0002, type: 5, count: 3, data: rationalsBytes(degToDmsRationals(Math.abs(lat))) },
      { tag: 0x0003, type: 2, count: 2, data: asciiBytes(lon >= 0 ? 'E' : 'W') },
      { tag: 0x0004, type: 5, count: 3, data: rationalsBytes(degToDmsRationals(Math.abs(lon))) },
    );
    if (meta.altitude != null && Number.isFinite(meta.altitude)) {
      gpsEntries.push(
        { tag: 0x0005, type: 1, count: 1, data: new Uint8Array([meta.altitude >= 0 ? 0 : 1]) },
        { tag: 0x0006, type: 5, count: 1, data: rationalsBytes([[Math.round(Math.abs(meta.altitude) * 1000), 1000]]) },
      );
    }
    if (meta.headingDeg != null && Number.isFinite(meta.headingDeg)) {
      const norm = ((meta.headingDeg % 360) + 360) % 360;
      gpsEntries.push(
        { tag: 0x0010, type: 2, count: 2, data: asciiBytes(meta.headingRef ?? 'T') },
        { tag: 0x0011, type: 5, count: 1, data: rationalsBytes([[Math.round(norm * 100), 100]]) },
      );
    }
  }

  // Calcola gli offset esatti: TIFF header (8 B) + IFD0 + ExifIFD + GPSIFD
  const dryIfd0 = buildIfd(ifd0Entries, 8);
  const exifOff = dryIfd0.nextOffset;
  const exifBuilt = buildIfd(exifEntries, exifOff);
  const gpsOff = exifBuilt.nextOffset;
  const gpsBuilt = hasGps ? buildIfd(gpsEntries, gpsOff) : { bytes: new Uint8Array(0), nextOffset: gpsOff };

  // Aggiorna i puntatori ExifIFD e GPSIFD dentro ifd0Entries
  for (const e of ifd0Entries) {
    if (e.tag === 0x8769) e.data = u32Bytes(exifOff);
    if (e.tag === 0x8825) e.data = u32Bytes(gpsOff);
  }
  const ifd0Built = buildIfd(ifd0Entries, 8);

  const tiffLen = 8 + ifd0Built.bytes.length + exifBuilt.bytes.length + gpsBuilt.bytes.length;
  const app1Len = 2 + 6 + tiffLen;
  const app1 = new Uint8Array(2 + app1Len);
  const adv = new DataView(app1.buffer);
  app1[0] = 0xff;
  app1[1] = 0xe1;
  adv.setUint16(2, app1Len, false);
  app1.set([0x45, 0x78, 0x69, 0x66, 0x00, 0x00], 4); // "Exif\0\0"
  const t = 10;
  app1[t] = 0x49; app1[t + 1] = 0x49; // "II"
  adv.setUint16(t + 2, 42, true);
  adv.setUint32(t + 4, 8, true);
  app1.set(ifd0Built.bytes, t + 8);
  app1.set(exifBuilt.bytes, t + 8 + ifd0Built.bytes.length);
  app1.set(gpsBuilt.bytes, t + 8 + ifd0Built.bytes.length + exifBuilt.bytes.length);

  // Rimuovi un eventuale vecchio segmento APP1 "Exif\0\0" e mantieni tutto il resto del JPEG
  const chunks: Uint8Array[] = [jpeg.subarray(0, 2), app1];
  const jdv = new DataView(jpeg.buffer, jpeg.byteOffset, jpeg.byteLength);
  let pos = 2;
  while (pos + 4 <= jpeg.byteLength && jpeg[pos] === 0xff) {
    const marker = jpeg[pos + 1];
    if (marker === 0xda || marker === 0xd9) break;
    const len = jdv.getUint16(pos + 2, false);
    if (len < 2 || pos + 2 + len > jpeg.byteLength) break;
    const isOldExif =
      marker === 0xe1 &&
      len >= 8 &&
      jpeg[pos + 4] === 0x45 &&
      jpeg[pos + 5] === 0x78 &&
      jpeg[pos + 6] === 0x69 &&
      jpeg[pos + 7] === 0x66 &&
      jpeg[pos + 8] === 0x00 &&
      jpeg[pos + 9] === 0x00;
    if (!isOldExif) chunks.push(jpeg.subarray(pos, pos + 2 + len));
    pos += 2 + len;
  }
  chunks.push(jpeg.subarray(pos));

  const outLen = chunks.reduce((s, c) => s + c.length, 0);
  const out = new Uint8Array(outLen);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

/// Legge lat, lon, quota e direzione bussola dall'EXIF GPS di un JPEG (per verifica e import).
export function parseExifGps(jpeg: Uint8Array): ParsedExifGps {
  const empty: ParsedExifGps = { lon: null, lat: null, altitude: null, headingDeg: null };
  if (jpeg.byteLength < 12 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return empty;
  const dv = new DataView(jpeg.buffer, jpeg.byteOffset, jpeg.byteLength);
  let pos = 2;
  while (pos + 4 <= jpeg.byteLength && jpeg[pos] === 0xff) {
    const marker = jpeg[pos + 1];
    if (marker === 0xda || marker === 0xd9) break;
    const len = dv.getUint16(pos + 2, false);
    if (len < 2 || pos + 2 + len > jpeg.byteLength) break;
    if (
      marker === 0xe1 &&
      len >= 16 &&
      String.fromCharCode(...jpeg.subarray(pos + 4, pos + 10)) === 'Exif\0\0'
    ) {
      const t = pos + 10;
      if (t + 8 > jpeg.byteLength) return empty;
      const le = jpeg[t] === 0x49 && jpeg[t + 1] === 0x49;
      const be = jpeg[t] === 0x4d && jpeg[t + 1] === 0x4d;
      if (!le && !be) return empty;
      const ifd0 = t + dv.getUint32(t + 4, le);
      if (ifd0 < t || ifd0 + 2 > jpeg.byteLength) return empty;
      const count0 = dv.getUint16(ifd0, le);
      let gpsOff = -1;
      for (let i = 0; i < count0; i++) {
        const e = ifd0 + 2 + i * 12;
        if (e + 12 > jpeg.byteLength) break;
        if (dv.getUint16(e, le) === 0x8825) {
          gpsOff = t + dv.getUint32(e + 8, le);
          break;
        }
      }
      if (gpsOff < t || gpsOff + 2 > jpeg.byteLength) return empty;
      const rat = (off: number) =>
        off >= t && off + 8 <= jpeg.byteLength ? dv.getUint32(off, le) / Math.max(1, dv.getUint32(off + 4, le)) : 0;
      const dms = (off: number) =>
        off >= t && off + 24 <= jpeg.byteLength ? rat(off) + rat(off + 8) / 60 + rat(off + 16) / 3600 : null;
      let latRef = 'N', lonRef = 'E', altRef = 0, hdgRef: 'T' | 'M' = 'T';
      let lat: number | null = null, lon: number | null = null, alt: number | null = null, hdg: number | null = null;
      const countG = dv.getUint16(gpsOff, le);
      for (let i = 0; i < countG; i++) {
        const e = gpsOff + 2 + i * 12;
        if (e + 12 > jpeg.byteLength) break;
        const tag = dv.getUint16(e, le);
        const val = dv.getUint32(e + 8, le);
        if (tag === 0x0001) latRef = String.fromCharCode(jpeg[e + 8]);
        else if (tag === 0x0002) lat = dms(t + val);
        else if (tag === 0x0003) lonRef = String.fromCharCode(jpeg[e + 8]);
        else if (tag === 0x0004) lon = dms(t + val);
        else if (tag === 0x0005) altRef = jpeg[e + 8];
        else if (tag === 0x0006 && t + val + 8 <= jpeg.byteLength) alt = rat(t + val);
        else if (tag === 0x0010) hdgRef = jpeg[e + 8] === 0x4d ? 'M' : 'T';
        else if (tag === 0x0011 && t + val + 8 <= jpeg.byteLength) hdg = rat(t + val);
      }
      if (lat != null && latRef === 'S') lat = -lat;
      if (lon != null && lonRef === 'W') lon = -lon;
      if (alt != null && altRef === 1) alt = -alt;
      return { lon, lat, altitude: alt, headingDeg: hdg, ...(hdg == null ? {} : { headingRef: hdgRef }) };
    }
    pos += 2 + len;
  }
  return empty;
}
