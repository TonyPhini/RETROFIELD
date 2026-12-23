// Punti in entrata e in uscita come li usano stazioni totali e controller GNSS:
// - CSV/TXT di punti (P,E,N,Z,D e varianti, con o senza intestazione, virgola, punto e virgola,
//   tabulazione o spazi; anche la virgola decimale);
// - CSV PENZD in uscita;
// - LandXML 1.2 (CgPoints) in uscita, letto da Civil 3D, GeoMax X-PAD Office, Leica Infinity,
//   Trimble Business Center.
// - CSV di scambio con la qualità di ogni punto (docs/FORMATO_CSV.md), in entrata e in uscita.
// Senza interfaccia: verificato da scripts/check-pointsio.ts.

import { QUALITY_FIELDS, qualityColumns, readQuality, type Quality } from './pointquality.ts';

export interface PointRecord {
  name: string;
  e: number;
  n: number;
  h: number | null;
  code: string;
  description: string;
  /// Precisione, soluzione, ora, base… se il file le ha (nomi in pointquality.ts).
  quality?: Quality;
}

/// Ordine delle colonne. P = nome, E = est, N = nord, Z = quota, D = codice (e descrizione dopo).
export type ColumnOrder = 'auto' | 'PENZD' | 'PNEZD' | 'PENZ' | 'PNEZ' | 'ENZ' | 'NEZ';
export const COLUMN_ORDERS: ColumnOrder[] = ['auto', 'PENZD', 'PNEZD', 'PENZ', 'PNEZ', 'ENZ', 'NEZ'];

export interface ParsedPoints {
  points: PointRecord[];
  /// Righe non lette (numero di riga, 1 = prima riga del file, e motivo).
  skipped: { line: number; reason: string }[];
  delimiter: string;
  /// Ordine usato: dall'intestazione («header») o quello scelto/riconosciuto.
  order: ColumnOrder | 'header';
  header: string[] | null;
  /// Il sistema scritto nella colonna `epsg`; «mixed» se le righe non sono d'accordo.
  epsg?: number | 'mixed';
  /// Valori di qualità non salvati, e perché.
  notes?: string[];
}

const NAMES: Record<'p' | 'e' | 'n' | 'z' | 'code' | 'desc', RegExp> = {
  p: /^(p|pt|pnt|point|name|id|nome|punto|numero|num|no|nr)$/,
  e: /^(e|east|easting|x|est|y_?est)$/,
  n: /^(n|north|northing|y|nord)$/,
  z: /^(z|h|elev|elevation|height|quota|q|alt|altitude|ortho)$/,
  code: /^(code|codice|cod|feature|fc|d)$/,
  // «descriptio» e «descrizion»: i nomi dei campi di uno Shapefile si fermano a 10 lettere.
  desc: /^(desc|description?|descrizione?|note|notes|remark|comment)$/,
};

/// Quale colonna è il nome, l'est, il nord, la quota, il codice (`d`) e la descrizione; -1 se manca.
export function headerColumns(names: string[]) {
  const lower = names.map((c) => c.toLowerCase().replace(/\(.*?\)/g, '').replace(/[^a-z_]/g, ''));
  const at = (r: RegExp) => lower.findIndex((c) => r.test(c));
  // Con «id» e «name» tutti e due, il nome del punto è «name».
  const name = at(/^(name|nome|point|punto)$/);
  return { p: name >= 0 ? name : at(NAMES.p), e: at(NAMES.e), n: at(NAMES.n), z: at(NAMES.z), d: at(NAMES.code), desc: at(NAMES.desc) };
}

/// Una riga che comincia così è un commento. Un nome come «#1» in testa alla riga va quindi tra
/// virgolette, altrimenti il punto sparisce quando il file si rilegge (qui, in Khimaira e altrove).
const COMMENT = /^\s*(#|\/\/)/;

function detectDelimiter(lines: string[]): string {
  const sample = lines.slice(0, 20);
  const score = (d: string) => sample.reduce((s, l) => s + (l.split(d).length - 1), 0);
  const cands = ['\t', ';', ','];
  const best = cands.map((d) => [d, score(d)] as const).sort((a, b) => b[1] - a[1])[0];
  return best[1] >= sample.length ? best[0] : ' ';
}

function split(line: string, d: string): string[] {
  if (d === ' ') return line.trim().split(/\s+/);
  // Campi tra virgolette con il separatore dentro (descrizioni).
  const out: string[] = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') {
      if (q && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else q = !q;
    } else if (c === d && !q) {
      out.push(cur.trim());
      cur = '';
    } else cur += c;
  }
  out.push(cur.trim());
  return out;
}

function num(s: string | undefined, d: string): number | null {
  if (s == null) return null;
  let t = s.trim().replace(/\s/g, '');
  if (!t) return null;
  // Virgola decimale (CSV italiani con «;»): 1234,567 → 1234.567.
  if (d !== ',' && /^-?\d+,\d+$/.test(t)) t = t.replace(',', '.');
  if (!/^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(t)) return null;
  return Number(t);
}

/// Colonne per un ordine senza intestazione.
function columnsFor(order: Exclude<ColumnOrder, 'auto'>) {
  const idx = (ch: string) => order.indexOf(ch);
  return { p: idx('P'), e: idx('E'), n: idx('N'), z: idx('Z'), d: idx('D') };
}

/// Legge un file di punti. Con `order` «auto» usa l'intestazione se c'è, altrimenti PENZD
/// (o ENZ se le righe hanno solo numeri e tre colonne).
export function parsePoints(text: string, order: ColumnOrder = 'auto'): ParsedPoints {
  const raw = text.replace(/^﻿/, '').split(/\r\n|\r|\n/);
  const all = raw.map((l, i) => ({ l, i: i + 1 })).filter(({ l }) => l.trim());
  const lines = all.filter(({ l }) => !COMMENT.test(l));
  const delimiter = detectDelimiter(lines.map((x) => x.l));
  const skipped: ParsedPoints['skipped'] = [];
  const points: PointRecord[] = [];
  if (!lines.length) return { points, skipped, delimiter, order: order === 'auto' ? 'PENZD' : order, header: null };

  const first = split(lines[0].l, delimiter);
  const headerCols = headerColumns(first);
  const isHeader = first.every((c) => num(c, delimiter) == null) && headerCols.e >= 0 && headerCols.n >= 0;
  let cols: { p: number; e: number; n: number; z: number; d: number; desc?: number };
  let used: ParsedPoints['order'];
  let body = lines;
  if (isHeader && order === 'auto') {
    cols = headerCols;
    used = 'header';
    body = lines.slice(1);
  } else {
    if (isHeader) body = lines.slice(1);
    let o = order;
    if (o === 'auto') {
      const allNum = split(body[0]?.l ?? '', delimiter).every((c) => num(c, delimiter) != null);
      const width = split(body[0]?.l ?? '', delimiter).length;
      o = allNum && width === 3 ? 'ENZ' : 'PENZD';
    }
    cols = columnsFor(o as Exclude<ColumnOrder, 'auto'>);
    used = o;
  }

  const quality = used === 'header' ? qualityColumns(first) : [];
  const epsgAt = used === 'header' ? first.findIndex((c) => /^epsg$/i.test(c)) : -1;
  const systems = new Set<number>();
  const left = new Map<string, number>();
  let auto = 0;
  for (const { l, i } of body) {
    const c = split(l, delimiter);
    const e = num(c[cols.e], delimiter);
    const n = num(c[cols.n], delimiter);
    if (e == null || n == null) {
      skipped.push({ line: i, reason: 'no easting/northing' });
      continue;
    }
    const h = cols.z >= 0 ? num(c[cols.z], delimiter) : null;
    const name = (cols.p >= 0 ? c[cols.p] : '') || String(++auto);
    let code = cols.d >= 0 ? (c[cols.d] ?? '') : '';
    let description = cols.desc != null && cols.desc >= 0 ? (c[cols.desc] ?? '') : '';
    // Senza intestazione le colonne dopo il codice sono la descrizione.
    if (used !== 'header' && cols.d >= 0 && c.length > cols.d + 1) description = c.slice(cols.d + 1).join(' ').trim();
    // «D» con spazi («QT spot near wall»): la prima parola è il codice, il resto la descrizione.
    const m = code.trim().match(/^([A-Za-z][\w-]{0,9})\s+(.+)$/);
    if (used !== 'header' && m) {
      code = m[1];
      description = [m[2], description].filter(Boolean).join(' ');
    }
    const point: PointRecord = { name: name.trim(), e, n, h, code: code.trim(), description: description.trim() };
    if (quality.length) {
      const q = readQuality(c, quality, (s) => num(s, delimiter));
      if (Object.keys(q.quality).length) point.quality = q.quality;
      for (const why of q.left) left.set(why, (left.get(why) ?? 0) + 1);
    }
    if (epsgAt >= 0) systems.add(num(c[epsgAt], delimiter) ?? 0);
    points.push(point);
  }
  const notes = [...left].map(([why, n]) => `${why} (${n} point${n === 1 ? '' : 's'}, value left out)`);
  // Un commento con est e nord al loro posto potrebbe essere un punto: non si indovina, si dice.
  const doubtful = all.filter(({ l }) => {
    if (!COMMENT.test(l)) return false;
    const c = split(l, delimiter);
    return num(c[cols.e], delimiter) != null && num(c[cols.n], delimiter) != null;
  });
  if (doubtful.length)
    notes.push(
      `Not imported, read as comments because they start with # or //: ${doubtful.length} line${doubtful.length === 1 ? '' : 's'} with coordinates (first: line ${doubtful[0].i}, ${split(doubtful[0].l, delimiter)[Math.max(cols.p, 0)]}). To import a point with such a name, put the name in quotes in the file`,
    );
  const flat = onlyEllipsoidal(points);
  if (flat.length)
    notes.push(
      flat[0].h == null
        ? `${flat.length === 1 ? '1 point has' : `${flat.length} points have`} no elevation above sea level, only the ellipsoidal height`
        : 'elevation and h_ell are the same: these heights are ellipsoidal, not above sea level',
    );
  const out: ParsedPoints = { points, skipped, delimiter, order: used, header: isHeader ? first : null };
  if (notes.length) out.notes = notes;
  if (systems.size > 1) out.epsg = 'mixed';
  else if (systems.size === 1 && !systems.has(0)) out.epsg = [...systems][0];
  return out;
}

const ellipsoidal = (p: PointRecord) => (typeof p.quality?.h_ell === 'number' ? p.quality.h_ell : null);

/// I punti che hanno solo la quota ellissoidica: la quota sul mare manca, oppure (senza geoide
/// certi programmi fanno così) è la stessa in tutto il file.
export function onlyEllipsoidal(points: PointRecord[]): PointRecord[] {
  const both = points.filter((p) => p.h != null && ellipsoidal(p) != null);
  const copied = both.length > 0 && both.every((p) => Math.abs(p.h! - ellipsoidal(p)!) < 0.001);
  return points.filter((p) => ellipsoidal(p) != null && (p.h == null || copied));
}

/// La quota sul mare dei punti che hanno solo l'ellissoidica: h − N, al millimetro come i punti
/// misurati col ricevitore. `undulation` dà N nel punto (null = nessun geoide: resta com'è).
export function seaLevelHeights(points: PointRecord[], undulation: (p: PointRecord) => number | null) {
  const flat = new Set(onlyEllipsoidal(points));
  let computed = 0;
  let min = Infinity;
  let max = -Infinity;
  const out = points.map((p) => {
    const n = flat.has(p) ? undulation(p) : null;
    if (n == null) return p;
    computed++;
    min = Math.min(min, n);
    max = Math.max(max, n);
    return { ...p, h: Math.round((ellipsoidal(p)! - n) * 1000) / 1000 };
  });
  return { points: out, computed, missing: flat.size - computed, min, max };
}

/// Quanti punti hanno l'est più grande del nord: in UTM (emisfero nord) vuol dire quasi sempre
/// colonne E/N scambiate.
export function swappedShare(points: PointRecord[]): number {
  if (!points.length) return 0;
  return points.filter((p) => p.e > p.n).length / points.length;
}

const f3 = (v: number) => v.toFixed(3);
const quoted = (s: string) => `"${s.replace(/"/g, '""')}"`;
/// Un testo del CSV. Un punto sta su una riga sola: un a capo in una descrizione diventa uno spazio.
const csvField = (s: string) => {
  const line = s.replace(/\s*[\r\n]+\s*/g, ' ');
  return /[",]/.test(line) ? quoted(line) : line;
};
/// Il testo che apre la riga (il nome): tra virgolette anche se sembrerebbe un commento.
export const csvFirst = (s: string) => (COMMENT.test(s) ? quoted(s.replace(/\s*[\r\n]+\s*/g, ' ')) : csvField(s));

/// CSV P,E,N,Z,D (con descrizione in coda se c'è), il formato più diffuso fra i controller.
export function toPenzd(points: PointRecord[]): string {
  return (
    points
      .map((p) => [csvFirst(p.name), f3(p.e), f3(p.n), p.h == null ? '' : f3(p.h), csvField(p.code), ...(p.description ? [csvField(p.description)] : [])].join(','))
      .join('\r\n') + '\r\n'
  );
}

/// CSV di scambio: intestazione, coordinate, qualità di ogni punto e sistema (docs/FORMATO_CSV.md).
/// Le colonne ci sono sempre tutte; quello che non si sa resta vuoto.
export function toPointsCsv(points: PointRecord[], epsg: number): string {
  const header = ['name', 'easting', 'northing', 'elevation', 'code', 'description', ...QUALITY_FIELDS.map((f) => f.name), 'epsg'];
  const rows = points.map((p) => [
    csvFirst(p.name), f3(p.e), f3(p.n), p.h == null ? '' : f3(p.h), csvField(p.code), csvField(p.description),
    ...QUALITY_FIELDS.map((f) => (p.quality?.[f.name] == null ? '' : csvField(String(p.quality[f.name])))),
    String(epsg),
  ]);
  return [header, ...rows].map((r) => r.join(',')).join('\r\n') + '\r\n';
}

const xml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]!);

/// LandXML 1.2 con i punti (CgPoints: «nord est quota», l'ordine dello standard) e, se ci
/// sono, le linee come PlanFeatures. I vertici di una linea sono i punti stessi, non i loro nomi:
/// due rilevatori che numerano tutti e due da 1 hanno due punti «1».
export function toLandXml(
  project: string,
  points: PointRecord[],
  opts: { crsName?: string; epsg?: number | null; lines?: { name: string; code: string; points: PointRecord[]; closed: boolean }[]; date?: Date } = {},
): string {
  const d = opts.date ?? new Date();
  const date = d.toISOString().slice(0, 10);
  const time = d.toISOString().slice(11, 19);
  const used = new Set<string>();
  // I nomi dei CgPoint devono essere unici: i doppioni prendono un suffisso.
  const names = points.map((p) => {
    let n = p.name || 'P';
    for (let k = 2; used.has(n); k++) n = `${p.name}_${k}`;
    used.add(n);
    return n;
  });
  const cg = points
    .map((p, i) => {
      const attrs = [`name="${xml(names[i])}"`, p.code ? `code="${xml(p.code)}"` : '', p.description ? `desc="${xml(p.description)}"` : '']
        .filter(Boolean)
        .join(' ');
      return `    <CgPoint ${attrs}>${f3(p.n)} ${f3(p.e)}${p.h == null ? '' : ` ${f3(p.h)}`}</CgPoint>`;
    })
    .join('\n');
  // Il nome che ogni punto ha nel file; un vertice che non è un punto del rilievo non ne ha.
  const nameOf = new Map(points.map((p, i) => [p, names[i]]));
  const ref = (p: PointRecord) => (nameOf.has(p) ? ` pntRef="${xml(nameOf.get(p)!)}"` : '');
  const feats = (opts.lines ?? [])
    .filter((l) => l.points.length >= 2)
    .map((l, i) => {
      const seq = l.closed ? [...l.points, l.points[0]] : l.points;
      const is3d = seq.every((p) => p.h != null);
      const xyz = (p: PointRecord) => `${f3(p.n)} ${f3(p.e)}${is3d ? ` ${f3(p.h!)}` : ''}`;
      const first = l.points[0];
      const last = l.closed ? first : l.points[l.points.length - 1];
      const list = `<PntList${is3d ? '3D' : '2D'}>${seq.map(xyz).join(' ')}</PntList${is3d ? '3D' : '2D'}>`;
      return `    <PlanFeature name="${xml(l.name || `${l.code}${i + 1}`)}" desc="${xml(l.code)}"><CoordGeom><IrregularLine><Start${ref(first)}>${xyz(first)}</Start><End${ref(last)}>${xyz(last)}</End>${list}</IrregularLine></CoordGeom><Feature code="RETROFIELD"><Property label="code" value="${xml(l.code)}"/><Property label="points" value="${xml(l.points.map((p) => nameOf.get(p) ?? '').filter(Boolean).join(' '))}"/><Property label="closed" value="${l.closed}"/></Feature></PlanFeature>`;
    })
    .join('\n');
  const crs = opts.crsName || opts.epsg ? `  <CoordinateSystem${opts.crsName ? ` name="${xml(opts.crsName)}"` : ''}${opts.epsg ? ` epsgCode="${opts.epsg}"` : ''}/>\n` : '';
  return `<?xml version="1.0" encoding="UTF-8"?>
<LandXML xmlns="http://www.landxml.org/schema/LandXML-1.2" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="http://www.landxml.org/schema/LandXML-1.2 http://www.landxml.org/schema/LandXML-1.2/LandXML-1.2.xsd" version="1.2" date="${date}" time="${time}">
  <Units><Metric linearUnit="meter" areaUnit="squareMeter" volumeUnit="cubicMeter" angularUnit="decimal degrees" directionUnit="decimal degrees" temperatureUnit="celsius" pressureUnit="milliBars"/></Units>
${crs}  <Project name="${xml(project)}"/>
  <Application name="RETROFIELD" manufacturer="RETROFIELD"/>
  <CgPoints>
${cg}
  </CgPoints>
${feats ? `  <PlanFeatures name="Linework">\n${feats}\n  </PlanFeatures>\n` : ''}</LandXML>
`;
}
