// Formati topografici e GIS aggiuntivi (senza dipendenze esterne, verificati da Node):
// - Import LandXML 1.2 (CgPoint + Breakline/PlanFeature)
// - Import Leica GSI-8 / GSI-16 (codici WI 11, 71, 81, 82, 83)
// - Export e Import Shapefile (.shp + .shx + .dbf + .prj dentro un .zip non compresso)

import { headerColumns, type PointRecord } from './pointsio.ts';
import type { LineRecord } from './dxfin.ts';
import { crsSystem, fromWgs84, SYSTEMS, toWgs84 } from './geodesy.ts';
import { esriPrjWkt, WGS84_ESRI_WKT } from './crs_tools.ts';
import { TOPO } from './newproject.ts';
import type { Layer, Project } from './rgis.ts';
import { attrToJs } from './rgis.ts';

export interface ParsedSurveyFile {
  format: 'LandXML' | 'Leica GSI' | 'Shapefile' | 'Pregeo' | 'GeoJSON' | 'RETROFIELD CSV';
  points: PointRecord[];
  lines: LineRecord[];
  /// Il sistema delle coordinate, se il file lo dice.
  crs?: number;
  /// Che cosa controllare prima di importare.
  note?: string;
}

// --- 1. Import LandXML 1.2 -------------------------------------------------

const XML_NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unescapeXml = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, e: string) =>
    e[0] === '#' ? String.fromCodePoint(/^#x/i.test(e) ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : XML_NAMED[e.toLowerCase()],
  );

export function parseLandXml(xml: string): ParsedSurveyFile {
  const points: PointRecord[] = [];
  const lines: LineRecord[] = [];
  const byName = new Map<string, [number, number, number | null]>();

  for (const m of xml.matchAll(/<CgPoint\b([^>]*)>([\s\S]*?)<\/CgPoint>/gi)) {
    const attr = (n: string) => {
      const v = m[1].match(new RegExp(`\\b${n}\\s*=\\s*"([^"]*)"`, 'i'))?.[1];
      return v == null ? null : unescapeXml(v);
    };
    const name = attr('name') ?? `P${points.length + 1}`;
    const code = attr('code') ?? '';
    const desc = attr('desc') ?? '';
    // LandXML 1.2 usa ordine «Northing Easting [Elevation]».
    const nums = m[2].trim().split(/\s+/).map(Number);
    if (nums.length >= 2 && Number.isFinite(nums[0]) && Number.isFinite(nums[1])) {
      const n = nums[0];
      const e = nums[1];
      const h = nums.length >= 3 && Number.isFinite(nums[2]) ? nums[2] : null;
      points.push({ name, e, n, h, code, description: desc });
      byName.set(name, [e, n, h]);
    }
  }

  for (const m of xml.matchAll(/<(?:Breakline|PlanFeature)\b([^>]*)>([\s\S]*?)<\/(?:Breakline|PlanFeature)>/gi)) {
    const layer = unescapeXml(m[1].match(/\bname\s*=\s*"([^"]*)"/i)?.[1] ?? 'LINE');
    const pntList = m[2].match(/<PntList(?:2D|3D)[^>]*>([\s\S]*?)<\/PntList(?:2D|3D)>/i);
    if (pntList) {
      const is3d = /PntList3D/i.test(pntList[0]);
      const nums = pntList[1].trim().split(/\s+/).map(Number).filter(Number.isFinite);
      const step = is3d ? 3 : 2;
      const coords: [number, number, number | null][] = [];
      for (let i = 0; i + 1 < nums.length; i += step) {
        coords.push([nums[i + 1], nums[i], is3d && i + 2 < nums.length ? nums[i + 2] : null]);
      }
      if (coords.length >= 2) lines.push({ layer, coords, closed: false });
      continue;
    }
    const refs = m[2].match(/<PntRef\b[^>]*>/gi);
    if (refs) {
      const coords: [number, number, number | null][] = [];
      for (const r of refs) {
        const ref = r.match(/\bpntRef\s*=\s*"([^"]*)"/i)?.[1];
        const pt = ref ? byName.get(unescapeXml(ref)) : undefined;
        if (pt) coords.push(pt);
      }
      if (coords.length >= 2) lines.push({ layer, coords, closed: false });
    }
  }

  const epsg = Number(xml.match(/<CoordinateSystem\b[^>]*\bepsgCode\s*=\s*"(\d+)"/i)?.[1]);
  const crs = epsg && crsSystem(epsg) && !crsSystem(epsg)!.geographic ? { crs: epsg } : {};
  return { format: 'LandXML', points, lines, ...crs };
}

// --- 2. Import Leica GSI-8 / GSI-16 ----------------------------------------

/// Converte il valore GSI in metri secondo il codice unità (0=mm, 6=0.1mm, 8=0.01mm).
function gsiScale(unitDigit: string): number {
  if (unitDigit === '6') return 1e-4;
  if (unitDigit === '8') return 1e-5;
  return 1e-3;
}

export function parseGsi(text: string): ParsedSurveyFile {
  const points: PointRecord[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim().replace(/^\*/, '');
    if (!line) continue;
    const words = line.split(/\s+/);
    let name = '';
    let code = '';
    let e: number | null = null;
    let n: number | null = null;
    let h: number | null = null;
    for (const w of words) {
      // Formato word GSI: <2 cifre WI><4 char info><+|-> <8 o 16 char dati>
      const m = w.match(/^(\d{2})([^\s+-]{4})([+-])(.+)$/);
      if (!m) continue;
      const wi = m[1];
      const info = m[2];
      const sign = m[3] === '-' ? -1 : 1;
      const valStr = m[4];
      if (wi === '11') name = valStr.replace(/^0+(?=\S)/, '') || '0';
      else if (wi === '71') code = valStr.replace(/^0+(?=\S)/, '');
      else if (wi === '81' || wi === '82' || wi === '83') {
        const num = Number(valStr);
        if (!Number.isFinite(num)) continue;
        const meters = sign * num * gsiScale(info[3] ?? '0');
        if (wi === '81') e = meters;
        else if (wi === '82') n = meters;
        else if (wi === '83') h = meters;
      }
    }
    if (e != null && n != null) {
      points.push({
        name: name || `P${points.length + 1}`,
        e,
        n,
        h,
        code,
        description: '',
      });
    }
  }
  return { format: 'Leica GSI', points, lines: [] };
}

// --- 3. Shapefile (.shp + .shx + .dbf + .prj) dentro un ZIP non compresso --

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export function packZip(entries: { name: string; data: Uint8Array }[]): Uint8Array {
  const enc = new TextEncoder();
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;

  for (const e of entries) {
    const nameBytes = enc.encode(e.name);
    const crc = crc32(e.data);
    const local = new Uint8Array(30 + nameBytes.length + e.data.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(8, 0, true); // STORE (no compression)
    lv.setUint32(14, crc, true);
    lv.setUint32(18, e.data.length, true);
    lv.setUint32(22, e.data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    local.set(e.data, 30 + nameBytes.length);
    locals.push(local);

    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(10, 0, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, e.data.length, true);
    cv.setUint32(24, e.data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    centrals.push(central);
    offset += local.length;
  }

  const centralSize = centrals.reduce((s, c) => s + c.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);

  const out = new Uint8Array(offset + centralSize + 22);
  let pos = 0;
  for (const l of locals) {
    out.set(l, pos);
    pos += l.length;
  }
  for (const c of centrals) {
    out.set(c, pos);
    pos += c.length;
  }
  out.set(eocd, pos);
  return out;
}

/// I nomi dei campi in un DBF hanno 10 caratteri: quelli che diventerebbero uguali prendono un numero.
function dbfNames(fields: { name: string }[]): string[] {
  const used = new Set<string>();
  return fields.map((f) => {
    const clean = f.name.replace(/[^A-Za-z0-9_]/g, '_') || 'FIELD';
    let name = clean.slice(0, 10);
    for (let k = 1; used.has(name.toUpperCase()); k++) name = `${clean.slice(0, 9 - String(k).length)}_${k}`;
    used.add(name.toUpperCase());
    return name;
  });
}

const DBF_TEXT = 254;
const DBF_FIELDS = 255;

/// Gli attributi (dBASE III). Ogni campo di testo è largo quanto il suo testo più lungo; quello che
/// il formato non può contenere si dice in `notes`.
function buildDbf(layer: Layer, notes: string[]): Uint8Array {
  const enc = new TextEncoder();
  const all = layer.dataset.fields;
  if (all.length > DBF_FIELDS) notes.push(`${layer.name}: only the first ${DBF_FIELDS} of ${all.length} fields`);
  const names = dbfNames(all);
  const fields = all.slice(0, DBF_FIELDS).map((f, i) => {
    const type = f.ty === 'Integer' || f.ty === 'Double' ? 'N' : f.ty === 'Boolean' ? 'L' : 'C';
    let len = type === 'L' ? 1 : type === 'N' ? 18 : 1;
    if (type === 'C') {
      for (const x of layer.dataset.features) len = Math.max(len, enc.encode(String(attrToJs(x.attrs[i]) ?? '')).length);
      if (len > DBF_TEXT) {
        notes.push(`${layer.name}: some texts in “${f.name}” cut to ${DBF_TEXT} bytes`);
        len = DBF_TEXT;
      }
    }
    const dec = f.ty === 'Double' ? 6 : 0;
    return { name: names[i], type, len, dec };
  });
  if (!fields.length) fields.push({ name: 'ID', type: 'N', len: 10, dec: 0 });
  const recLen = 1 + fields.reduce((s, f) => s + f.len, 0);
  const headerLen = 32 + fields.length * 32 + 1;
  const nRec = layer.dataset.features.length;
  const buf = new Uint8Array(headerLen + nRec * recLen + 1);
  const dv = new DataView(buf.buffer);
  buf[0] = 3; // dBASE III
  const now = new Date();
  buf[1] = now.getFullYear() - 1900;
  buf[2] = now.getMonth() + 1;
  buf[3] = now.getDate();
  dv.setUint32(4, nRec, true);
  dv.setUint16(8, headerLen, true);
  dv.setUint16(10, recLen, true);

  let off = 32;
  for (const f of fields) {
    buf.set(enc.encode(f.name).slice(0, 10), off);
    buf[off + 11] = f.type.charCodeAt(0);
    buf[off + 16] = f.len;
    buf[off + 17] = f.dec;
    off += 32;
  }
  buf[off] = 0x0d;

  let pos = headerLen;
  for (const feat of layer.dataset.features) {
    buf[pos++] = 0x20;
    for (let i = 0; i < fields.length; i++) {
      const f = fields[i];
      const raw = i < feat.attrs.length ? attrToJs(feat.attrs[i]) : feat.id;
      let str = '';
      if (f.type === 'L') str = raw === true ? 'T' : raw === false ? 'F' : ' ';
      else if (f.type === 'N') str = typeof raw === 'number' && Number.isFinite(raw) ? raw.toFixed(f.dec) : '';
      else str = raw == null ? '' : String(raw);
      if (f.type === 'N' && str.length > f.len) str = (raw as number).toPrecision(10);
      let b = enc.encode(str);
      if (b.length > f.len) {
        // Non a metà di una lettera accentata (i byte 10xxxxxx continuano quello prima).
        let end = f.len;
        while (end > 0 && (b[end] & 0xc0) === 0x80) end--;
        b = b.slice(0, end);
      }
      if (f.type === 'N') {
        buf.fill(0x20, pos, pos + f.len);
        buf.set(b, pos + Math.max(0, f.len - b.length));
      } else {
        buf.fill(0x20, pos, pos + f.len);
        buf.set(b, pos);
      }
      pos += f.len;
    }
  }
  buf[pos] = 0x1a;
  return buf;
}

/// Area con segno di un anello: positiva in senso antiorario.
function ringArea(r: [number, number][]): number {
  const [x0, y0] = r[0];
  let s = 0;
  for (let i = 0; i < r.length; i++) {
    const [ax, ay] = r[i];
    const [bx, by] = r[(i + 1) % r.length];
    s += (ax - x0) * (by - y0) - (bx - x0) * (ay - y0);
  }
  return s / 2;
}

function buildShpLayer(layer: Layer, projectPt: (x: number, y: number) => [number, number], notes: string[]): { shp: Uint8Array; shx: Uint8Array; dbf: Uint8Array } | null {
  const kind = layer.dataset.geometry_type;
  const shapeType = kind === 'Point' ? 1 : kind === 'Polyline' ? 3 : kind === 'Polygon' ? 5 : 0;
  if (!shapeType || !layer.dataset.features.length) return null;

  const records: Uint8Array[] = [];
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const grow = (x: number, y: number) => {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  };

  for (const f of layer.dataset.features) {
    const g = f.geometry as {
      Point?: { x: number; y: number };
      Line?: { x: number; y: number }[][];
      Polygon?: { x: number; y: number }[][][];
    };
    if (shapeType === 1 && g.Point) {
      const [px, py] = projectPt(g.Point.x, g.Point.y);
      grow(px, py);
      const rec = new Uint8Array(20);
      const dv = new DataView(rec.buffer);
      dv.setInt32(0, 1, true);
      dv.setFloat64(4, px, true);
      dv.setFloat64(12, py, true);
      records.push(rec);
    } else if ((shapeType === 3 && g.Line) || (shapeType === 5 && g.Polygon)) {
      // In un poligono il verso dice che cos'è un anello: orario il contorno, antiorario un buco.
      const parts: [number, number][][] = shapeType === 3
        ? g.Line!.map((part) => part.map((p) => projectPt(p.x, p.y)))
        : g.Polygon!.flatMap((poly) =>
            poly.filter((r) => r.length).map((r, i) => {
              const ring = r.map((p) => projectPt(p.x, p.y));
              const last = ring[ring.length - 1];
              if (ring[0][0] !== last[0] || ring[0][1] !== last[1]) ring.push([...ring[0]]);
              return ringArea(ring) > 0 === (i === 0) ? ring.reverse() : ring;
            }),
          );
      const flat: [number, number][] = [];
      const partIdx: number[] = [];
      let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity;
      for (const p of parts) {
        if (!p.length) continue;
        partIdx.push(flat.length);
        for (const [px, py] of p) {
          flat.push([px, py]);
          grow(px, py);
          if (px < bx0) bx0 = px;
          if (px > bx1) bx1 = px;
          if (py < by0) by0 = py;
          if (py > by1) by1 = py;
        }
      }
      if (!flat.length) {
        const rec = new Uint8Array(4);
        records.push(rec);
        continue;
      }
      const rec = new Uint8Array(44 + partIdx.length * 4 + flat.length * 16);
      const dv = new DataView(rec.buffer);
      dv.setInt32(0, shapeType, true);
      dv.setFloat64(4, bx0, true);
      dv.setFloat64(12, by0, true);
      dv.setFloat64(20, bx1, true);
      dv.setFloat64(28, by1, true);
      dv.setInt32(36, partIdx.length, true);
      dv.setInt32(40, flat.length, true);
      let off = 44;
      for (const idx of partIdx) {
        dv.setInt32(off, idx, true);
        off += 4;
      }
      for (const [px, py] of flat) {
        dv.setFloat64(off, px, true);
        dv.setFloat64(off + 8, py, true);
        off += 16;
      }
      records.push(rec);
    } else {
      records.push(new Uint8Array(4)); // Null shape
    }
  }

  if (!Number.isFinite(minX)) minX = minY = maxX = maxY = 0;
  const shpLen = 100 + records.reduce((s, r) => s + 8 + r.length, 0);
  const shxLen = 100 + records.length * 8;
  const shp = new Uint8Array(shpLen);
  const shx = new Uint8Array(shxLen);
  const writeHdr = (buf: Uint8Array, totalBytes: number) => {
    const dv = new DataView(buf.buffer);
    dv.setInt32(0, 9994, false);
    dv.setInt32(24, totalBytes / 2, false);
    dv.setInt32(28, 1000, true);
    dv.setInt32(32, shapeType, true);
    dv.setFloat64(36, minX, true);
    dv.setFloat64(44, minY, true);
    dv.setFloat64(52, maxX, true);
    dv.setFloat64(60, maxY, true);
  };
  writeHdr(shp, shpLen);
  writeHdr(shx, shxLen);

  const sv = new DataView(shp.buffer);
  const xv = new DataView(shx.buffer);
  let sPos = 100;
  let xPos = 100;
  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    xv.setInt32(xPos, sPos / 2, false);
    xv.setInt32(xPos + 4, rec.length / 2, false);
    xPos += 8;
    sv.setInt32(sPos, i + 1, false);
    sv.setInt32(sPos + 4, rec.length / 2, false);
    shp.set(rec, sPos + 8);
    sPos += 8 + rec.length;
  }

  return { shp, shx, dbf: buildDbf(layer, notes) };
}

/// Esporta tutti i layer geometrici non vuoti del progetto in un pacchetto ZIP di Shapefile.
/// Se `crsCode` è un CRS metrico con WKT ESRI supportato, proietta le geometrie e scrive il `.prj` corrispondente.
/// In `notes` finisce quello che nel formato non ci sta (testi troppo lunghi, troppi campi).
export function exportProjectShapefileZip(project: Project, crsCode: number | null = null, notes: string[] = []): Uint8Array {
  const m = project.maps[project.active_map ?? 0] ?? project.maps[0];
  const entries: { name: string; data: Uint8Array }[] = [];
  const prjWkt = crsCode != null && !crsSystem(crsCode)?.geographic ? esriPrjWkt(crsCode) : null;
  const projectPt =
    prjWkt && crsCode != null
      ? (x: number, y: number): [number, number] => {
          const p = fromWgs84(crsCode, x, y);
          return [p.x, p.y];
        }
      : (x: number, y: number): [number, number] => [x, y];
  const prjBytes = new TextEncoder().encode(prjWkt ?? WGS84_ESRI_WKT);
  const used = new Set<string>();
  for (const l of m.layers) {
    const built = buildShpLayer(l, projectPt, notes);
    if (!built) continue;
    let base = shapeName(l.name) || `layer_${l.id}`;
    while (used.has(base)) base += '_';
    used.add(base);
    entries.push({ name: `${base}.shp`, data: built.shp });
    entries.push({ name: `${base}.shx`, data: built.shx });
    entries.push({ name: `${base}.dbf`, data: built.dbf });
    entries.push({ name: `${base}.prj`, data: prjBytes });
    // Senza, GIS e CAD leggono i testi con la codifica del computer e gli accenti si rovinano.
    entries.push({ name: `${base}.cpg`, data: new TextEncoder().encode('UTF-8') });
  }
  if (!entries.length) throw new Error('No features to export');
  return packZip(entries);
}

/// Legge un file GeoJSON (FeatureCollection / Feature / Geometry) convertendo le coordinate WGS84 nel CRS target.
export function parseGeoJson(text: string, targetCrs: number, defaultLayer = 'GEOJSON'): ParsedSurveyFile {
  const doc = JSON.parse(text) as { type?: string; features?: any[]; geometry?: any; properties?: any };
  const rawFeatures: { geometry: any; properties: Record<string, unknown> }[] =
    doc.type === 'FeatureCollection' && Array.isArray(doc.features)
      ? doc.features
      : doc.type === 'Feature'
        ? [doc as any]
        : doc.type
          ? [{ geometry: doc, properties: {} }]
          : [];
  const points: PointRecord[] = [];
  const lines: LineRecord[] = [];
  const toMetric = (lon: number, lat: number): [number, number] => {
    if (crsSystem(targetCrs)?.geographic) return [lon, lat];
    const p = fromWgs84(targetCrs, lon, lat);
    return [p.x, p.y];
  };
  for (const f of rawFeatures) {
    const g = f?.geometry;
    const props = (f?.properties ?? {}) as Record<string, unknown>;
    const name = String(props.name ?? props.code ?? props.id ?? `G${points.length + lines.length + 1}`);
    const code = String(props.code ?? props.layer ?? defaultLayer);
    const desc = String(props.description ?? props.notes ?? '');
    if (!g?.type) continue;
    if (g.type === 'Point' && Array.isArray(g.coordinates) && g.coordinates.length >= 2) {
      const [e, n] = toMetric(Number(g.coordinates[0]), Number(g.coordinates[1]));
      const h = g.coordinates.length >= 3 && Number.isFinite(Number(g.coordinates[2])) ? Number(g.coordinates[2]) : (typeof props.elevation === 'number' ? props.elevation : null);
      points.push({ name, e, n, h, code, description: desc });
    } else if (g.type === 'LineString' && Array.isArray(g.coordinates) && g.coordinates.length >= 2) {
      const coords = g.coordinates.map((c: number[]) => {
        const [e, n] = toMetric(c[0], c[1]);
        return [e, n, c.length >= 3 && Number.isFinite(c[2]) ? c[2] : null] as [number, number, number | null];
      });
      lines.push({ layer: code || defaultLayer, coords, closed: false });
    } else if (g.type === 'MultiLineString' && Array.isArray(g.coordinates)) {
      for (const part of g.coordinates) {
        if (!Array.isArray(part) || part.length < 2) continue;
        const coords = part.map((c: number[]) => {
          const [e, n] = toMetric(c[0], c[1]);
          return [e, n, c.length >= 3 && Number.isFinite(c[2]) ? c[2] : null] as [number, number, number | null];
        });
        lines.push({ layer: code || defaultLayer, coords, closed: false });
      }
    } else if (g.type === 'Polygon' && Array.isArray(g.coordinates?.[0]) && g.coordinates[0].length >= 3) {
      const coords = g.coordinates[0].map((c: number[]) => {
        const [e, n] = toMetric(c[0], c[1]);
        return [e, n, c.length >= 3 && Number.isFinite(c[2]) ? c[2] : null] as [number, number, number | null];
      });
      lines.push({ layer: code || defaultLayer, coords, closed: true });
    } else if (g.type === 'MultiPolygon' && Array.isArray(g.coordinates)) {
      for (const poly of g.coordinates) {
        if (!Array.isArray(poly?.[0]) || poly[0].length < 3) continue;
        const coords = poly[0].map((c: number[]) => {
          const [e, n] = toMetric(c[0], c[1]);
          return [e, n, c.length >= 3 && Number.isFinite(c[2]) ? c[2] : null] as [number, number, number | null];
        });
        lines.push({ layer: code || defaultLayer, coords, closed: true });
      }
    }
  }
  return { format: 'GeoJSON', points, lines, ...(crsSystem(targetCrs)?.geographic ? {} : { crs: targetCrs }) };
}

/// I file dentro uno ZIP (non compressi o «deflate», come li fanno tutti i GIS).
export async function unpackZip(zip: Uint8Array): Promise<Map<string, Uint8Array>> {
  const dv = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  let end = zip.byteLength - 22;
  while (end >= 0 && dv.getUint32(end, true) !== 0x06054b50) end--;
  if (end < 0) throw new Error('Not a valid ZIP file');
  const out = new Map<string, Uint8Array>();
  let at = dv.getUint32(end + 16, true);
  for (let i = dv.getUint16(end + 10, true); i > 0; i--) {
    if (at + 46 > zip.byteLength || dv.getUint32(at, true) !== 0x02014b50) throw new Error('Damaged ZIP file');
    const [method, size, nameLen] = [dv.getUint16(at + 10, true), dv.getUint32(at + 20, true), dv.getUint16(at + 28, true)];
    const local = dv.getUint32(at + 42, true);
    const name = new TextDecoder().decode(zip.subarray(at + 46, at + 46 + nameLen));
    at += 46 + nameLen + dv.getUint16(at + 30, true) + dv.getUint16(at + 32, true);
    if (name.endsWith('/') || local + 30 > zip.byteLength) continue;
    const from = local + 30 + dv.getUint16(local + 26, true) + dv.getUint16(local + 28, true);
    const data = zip.slice(from, from + size);
    if (method === 0) out.set(name, data);
    else if (method === 8) {
      const plain = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
      out.set(name, new Uint8Array(await new Response(plain).arrayBuffer()));
    }
  }
  return out;
}

/// Le righe di un DBF: per ogni riga i testi delle colonne; `null` se la riga è cancellata.
function parseDbf(dbf: Uint8Array, encoding: string | null): { names: string[]; rows: (string[] | null)[] } {
  const dv = new DataView(dbf.buffer, dbf.byteOffset, dbf.byteLength);
  if (dbf.byteLength < 33) return { names: [], rows: [] };
  const [count, header, size] = [dv.getUint32(4, true), dv.getUint16(8, true), dv.getUint16(10, true)];
  // Senza `.cpg`: UTF-8 se lo è davvero, altrimenti la codifica di Windows.
  const decode = (b: Uint8Array): string => {
    try {
      return new TextDecoder(encoding ?? 'utf-8', { fatal: encoding == null }).decode(b);
    } catch {
      return new TextDecoder('windows-1252').decode(b);
    }
  };
  const cols: { name: string; from: number; len: number }[] = [];
  let from = 1;
  for (let at = 32; at + 32 <= Math.min(header, dbf.byteLength) && dbf[at] !== 0x0d; at += 32) {
    const raw = dbf.subarray(at, at + 11);
    const zero = raw.indexOf(0);
    cols.push({ name: decode(zero < 0 ? raw : raw.subarray(0, zero)), from, len: dbf[at + 16] });
    from += dbf[at + 16];
  }
  const rows: (string[] | null)[] = [];
  for (let i = 0; i < count && header + (i + 1) * size <= dbf.byteLength; i++) {
    const row = dbf.subarray(header + i * size, header + (i + 1) * size);
    rows.push(row[0] === 0x2a ? null : cols.map((c) => decode(row.subarray(c.from, c.from + c.len)).replace(/\0/g, '').trim()));
  }
  return { names: cols.map((c) => c.name), rows };
}

/// Il codice EPSG di un `.prj`: quello scritto nel file, o il sistema con lo stesso nome e gli
/// stessi parametri fra quelli che l'app sa scrivere. `null` se non lo riconosce.
export function crsFromPrj(wkt: string): number | null {
  const plain = wkt.replace(/\s+/g, ' ').trim();
  if (/^GEOGCS\["(GCS_WGS_1984|WGS 84)"/i.test(plain)) return 4326;
  const authority = plain.match(/AUTHORITY\["EPSG",\s*"?(\d+)"?\]\s*\]$/i);
  if (authority && crsSystem(Number(authority[1]))) return Number(authority[1]);
  // I nomi cambiano da un programma all'altro («RDN2008_UTM_zone_33N», «RDN2008 / UTM zone 33N»).
  const key = (w: string) => w.match(/^PROJCS\["([^"]+)"/i)?.[1].toLowerCase().replace(/[^a-z0-9]/g, '');
  const parameters = (w: string) =>
    Object.fromEntries([...w.matchAll(/PARAMETER\["([^"]+)",\s*([-+\d.eE]+)\]/gi)].map((m) => [m[1].toLowerCase(), Number(m[2])]));
  const [name, mine] = [key(plain), parameters(plain)];
  if (!name) return null;
  for (const s of SYSTEMS) {
    const known = esriPrjWkt(s.code);
    if (!known || key(known) !== name) continue;
    if (Object.entries(parameters(known)).every(([k, v]) => mine[k] == null || Math.abs(mine[k] - v) < 1e-6)) return s.code;
  }
  return null;
}

const withoutPath = (name: string) => name.split('/').pop()!;
const shapeName = (layer: string) => layer.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 32);
/// La legenda dei codici sta in un layer di punti, ma non sono punti del rilievo.
const LEGEND = TOPO.codes;

/// Uno o più Shapefile con i loro file accanto: `.shp` geometrie, `.dbf` nomi, codici, quote e
/// descrizioni, `.prj` sistema di coordinate. Le coordinate geografiche passano a `targetCrs`.
export function parseShapefileSet(files: Map<string, Uint8Array>, targetCrs: number): ParsedSurveyFile {
  const find = (stem: string, ext: string) => [...files].find(([n]) => n.toLowerCase() === `${stem}.${ext}`.toLowerCase())?.[1];
  const shapes = [...files.keys()].filter((n) => /\.shp$/i.test(n) && !/(^|\/)(__MACOSX|\.)/.test(n) && withoutPath(n) !== `${shapeName(LEGEND)}.shp`);
  if (!shapes.length) throw new Error('No Shapefile (.shp) in this file');
  const out: ParsedSurveyFile = { format: 'Shapefile', points: [], lines: [] };
  const unknown = new Set<string>();
  const read = shapes.map((shp) => {
    const stem = shp.replace(/\.shp$/i, '');
    const prj = find(stem, 'prj');
    const wkt = prj ? new TextDecoder().decode(prj) : null;
    const crs = wkt ? crsFromPrj(wkt) : null;
    if (crs == null) unknown.add(wkt?.match(/^\s*\w+\["([^"]+)"/)?.[1] ?? 'no .prj');
    const cpg = find(stem, 'cpg');
    const label = cpg ? new TextDecoder().decode(cpg).trim() : '';
    const encoding = /^(utf-?8|65001)$/i.test(label) ? 'utf-8' : /^(cp|ansi )?1252$|8859-?1$/i.test(label) ? 'windows-1252' : null;
    const dbf = find(stem, 'dbf');
    const table = dbf ? parseDbf(dbf, encoding) : null;
    return { crs, shape: parseShapefile(files.get(shp)!, withoutPath(stem), table) };
  });
  // Tutto in un sistema solo: quello del primo file che lo dichiara, se è metrico.
  const known = read.map((r) => r.crs).find((c) => c != null && !crsSystem(c)?.geographic);
  const target = known ?? targetCrs;
  for (const { crs, shape } of read) {
    const move = (e: number, n: number): [number, number] => {
      if (crs == null || crs === target) return [e, n];
      const ll = crsSystem(crs)?.geographic ? { x: e, y: n } : toWgs84(crs, e, n);
      const p = fromWgs84(target, ll.x, ll.y);
      return [p.x, p.y];
    };
    for (const p of shape.points) {
      const [e, n] = move(p.e, p.n);
      out.points.push({ ...p, e, n });
    }
    for (const l of shape.lines) out.lines.push({ ...l, coords: l.coords.map(([e, n, h]) => [...move(e, n), h]) });
  }
  if (read.some((r) => r.crs != null)) out.crs = target;
  if (unknown.size) out.note = `Coordinate system not recognised (${[...unknown].join(', ')}): choose it below`;
  return out;
}

/// Righe e celle di un CSV, anche con a capo e virgole fra virgolette.
function csvRows(text: string): string[][] {
  const rows: string[][] = [[]];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') cell += c;
      else if (text[i + 1] === '"') cell += text[++i];
      else quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === ',' || c === '\n') {
      rows[rows.length - 1].push(cell.replace(/\r$/, ''));
      cell = '';
      if (c === '\n') rows.push([]);
    } else cell += c;
  }
  if (cell || rows[rows.length - 1].length) rows[rows.length - 1].push(cell);
  return rows.filter((r) => r.length > 1);
}

/// Il CSV unico che l'app esporta (tutti i layer, geometrie in WKT). `null` se è un altro CSV.
export function parseProjectCsv(text: string, targetCrs: number): ParsedSurveyFile | null {
  if (!/^\uFEFF?layer,id,geometry,x_(EPSG\d+|WGS84),/.test(text)) return null;
  const [header, ...rows] = csvRows(text.replace(/^\uFEFF/, ''));
  const system = header[3].slice(2);
  const crs = system === 'WGS84' ? targetCrs : Number(system.slice(4));
  const wktAt = header.findIndex((h) => h.startsWith('wkt_'));
  const attributes = headerColumns(header.slice(wktAt + 1));
  const out: ParsedSurveyFile = { format: 'RETROFIELD CSV', points: [], lines: [], crs };
  const xy = (s: string): [number, number, null] => {
    const [x, y] = s.trim().split(/\s+/).map(Number);
    if (system !== 'WGS84') return [x, y, null];
    const p = fromWgs84(targetCrs, x, y);
    return [p.x, p.y, null];
  };
  for (const r of rows) {
    if (r[0] === LEGEND) continue;
    const get = (i: number) => (i >= 0 ? (r[wktAt + 1 + i] ?? '').trim() : '');
    const wkt = r[wktAt] ?? '';
    const code = get(attributes.d);
    if (wkt.startsWith('POINT')) {
      const [e, n] = xy(wkt.slice(wkt.indexOf('(') + 1, -1));
      const h = get(attributes.z);
      out.points.push({ name: get(attributes.p) || r[1], e, n, h: h && Number.isFinite(Number(h)) ? Number(h) : null, code, description: get(attributes.desc) });
    } else if (/^(MULTI)?(LINESTRING|POLYGON)/.test(wkt)) {
      for (const part of wkt.matchAll(/\(([^()]+)\)/g)) {
        const coords = part[1].split(',').map(xy);
        if (coords.length >= 2) out.lines.push({ layer: code || r[0], coords, closed: wkt.includes('POLYGON') });
      }
    }
  }
  return out;
}

/// Legge un singolo file `.shp` binario (Point/PointZ/Polyline/PolylineZ/Polygon) in punti e linee;
/// `table` sono gli attributi, riga per riga.
export function parseShapefile(
  bytes: Uint8Array,
  layerName = 'SHP',
  table: { names: string[]; rows: (string[] | null)[] } | null = null,
): ParsedSurveyFile {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.byteLength < 100 || dv.getInt32(0, false) !== 9994) {
    throw new Error('Not a valid ESRI Shapefile (.shp)');
  }
  const points: PointRecord[] = [];
  const lines: LineRecord[] = [];
  let pos = 100;
  let recNo = 0;
  const cols = headerColumns(table?.names ?? []);
  const cell = (i: number) => (i >= 0 ? (table?.rows[recNo - 1]?.[i] ?? '') : '');

  while (pos + 8 <= bytes.byteLength) {
    const contentLenBytes = dv.getInt32(pos + 4, false) * 2;
    pos += 8;
    if (contentLenBytes < 4 || pos + contentLenBytes > bytes.byteLength) break;
    recNo++;
    const st = dv.getInt32(pos, true);
    // Una riga cancellata nel DBF: l'elemento non c'è più.
    if (table?.rows[recNo - 1] === null) {
      pos += contentLenBytes;
      continue;
    }
    if (st === 1 || st === 11 || st === 21) {
      const e = dv.getFloat64(pos + 4, true);
      const n = dv.getFloat64(pos + 12, true);
      const written = cell(cols.z) ? Number(cell(cols.z).replace(',', '.')) : NaN;
      const h = st === 11 && contentLenBytes >= 28 ? dv.getFloat64(pos + 20, true) : Number.isFinite(written) ? written : null;
      points.push({ name: cell(cols.p) || `P${recNo}`, e, n, h, code: cell(cols.d) || layerName, description: cell(cols.desc) });
    } else if (st === 3 || st === 5 || st === 13 || st === 15) {
      const numParts = dv.getInt32(pos + 36, true);
      const numPts = dv.getInt32(pos + 40, true);
      const partStarts: number[] = [];
      let p = pos + 44;
      for (let i = 0; i < numParts; i++) {
        partStarts.push(dv.getInt32(p, true));
        p += 4;
      }
      const allPts: [number, number, number | null][] = [];
      for (let i = 0; i < numPts; i++) {
        allPts.push([dv.getFloat64(p, true), dv.getFloat64(p + 8, true), null]);
        p += 16;
      }
      // PolylineZ e PolygonZ: dopo i vertici, minimo e massimo e poi le quote.
      if ((st === 13 || st === 15) && p + 16 + numPts * 8 <= pos + contentLenBytes)
        for (let i = 0; i < numPts; i++) allPts[i][2] = dv.getFloat64(p + 16 + i * 8, true);
      for (let i = 0; i < numParts; i++) {
        const start = partStarts[i];
        const end = i + 1 < numParts ? partStarts[i + 1] : numPts;
        const coords = allPts.slice(start, end);
        if (coords.length >= 2) lines.push({ layer: cell(cols.d) || layerName, coords, closed: st === 5 || st === 15 });
      }
    }
    pos += contentLenBytes;
  }
  return { format: 'Shapefile', points, lines };
}
