// Lettura dei DXF dei controller e dei CAD (testo ASCII, R12–2018): punti e linee.
// - Punti come blocchi con attributi (GeoMax X-PAD, Leica, Trimble: POINT-NAME, POINT-CODE…):
//   gli attributi uguali al valore predefinito del blocco (ATTDEF: «Point code»…) sono vuoti.
// - Entità POINT, col nome dal testo più vicino (entro 1 m) se c'è.
// - LINE, LWPOLYLINE, POLYLINE (2D e 3D) come linee, col layer del DXF come codice.
// Il DXF non dice il sistema di riferimento: lo sceglie chi importa.
// Senza interfaccia: verificato da scripts/check-pointsio.ts.

import type { PointRecord } from './pointsio';

export interface LineRecord {
  layer: string;
  coords: [number, number, number | null][];
  closed: boolean;
}

export interface ParsedDxf {
  points: PointRecord[];
  lines: LineRecord[];
  /// Entità lette per tipo (anche quelle ignorate), per dire cosa c'era nel file.
  counts: Record<string, number>;
  version: string;
}

type Ent = { type: string; g: [number, string][] };

/// Decodifica: dal 2007 (AC1021) i DXF sono UTF-8, prima nella code page di Windows.
export function decodeDxf(bytes: Uint8Array): string {
  const head = new TextDecoder('latin1').decode(bytes.subarray(0, 4000));
  if (head.startsWith('AutoCAD Binary DXF')) throw new Error('Binary DXF: save it again as ASCII DXF');
  const ver = head.match(/\$ACADVER\s*\r?\n\s*1\s*\r?\n\s*(AC\d{4})/)?.[1] ?? 'AC1032';
  const utf8 = ver >= 'AC1021';
  // «\U+XXXX»: i caratteri che la code page del file non ha.
  return new TextDecoder(utf8 ? 'utf-8' : 'windows-1252').decode(bytes).replace(/\\U\+([0-9A-Fa-f]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

function pairsOf(text: string): [number, string][] {
  const lines = text.split(/\r\n|\r|\n/);
  const out: [number, string][] = [];
  for (let i = 0; i + 1 < lines.length; i += 2) {
    const code = Number(lines[i].trim());
    if (!Number.isFinite(code)) throw new Error(`Not a valid DXF (line ${i + 1})`);
    out.push([code, lines[i + 1]]);
  }
  return out;
}

/// Entità di una sezione (ENTITIES o BLOCKS), separate dai codici 0.
function section(pairs: [number, string][], name: string): Ent[] {
  const start = pairs.findIndex(([c, v], i) => c === 0 && v.trim() === 'SECTION' && pairs[i + 1]?.[0] === 2 && pairs[i + 1][1].trim() === name);
  if (start < 0) return [];
  const out: Ent[] = [];
  let cur: Ent | null = null;
  for (let i = start + 2; i < pairs.length; i++) {
    const [c, v] = pairs[i];
    if (c === 0) {
      if (cur) out.push(cur);
      if (v.trim() === 'ENDSEC') break;
      cur = { type: v.trim(), g: [] };
    } else cur?.g.push([c, v]);
  }
  return out;
}

const first = (e: Ent, code: number) => e.g.find(([c]) => c === code)?.[1];
const num = (e: Ent, code: number, dflt: number | null = null) => {
  const v = first(e, code);
  return v == null || v.trim() === '' ? dflt : Number(v);
};
const all = (e: Ent, code: number) => e.g.filter(([c]) => c === code).map(([, v]) => v);

/// Testo DXF ripulito dai codici di formattazione più comuni (\P, %%d, {\f…;}).
function cleanText(s: string): string {
  return s
    .replace(/\\P/g, ' ')
    .replace(/%%[dD]/g, '°')
    .replace(/%%[pP]/g, '±')
    .replace(/\\[A-Za-z][^;]*;/g, '')
    .replace(/[{}]/g, '')
    .trim();
}

/// Ruolo di un attributo dal nome (tag), come lo scrivono i controller più diffusi.
function role(tag: string): 'name' | 'code' | 'desc' | 'elev' | null {
  const t = tag.toUpperCase();
  if (/NAME|NOME|PTNUM|POINTNUM|PNT_?ID|^PT$|^ID$|NUMBER|NUMERO/.test(t)) return 'name';
  if (/CODE|CODICE|FEATURE/.test(t)) return 'code';
  if (/DESC|NOTE|REMARK/.test(t)) return 'desc';
  if (/ELEV|QUOTA|HEIGHT|^Z$|POINT-?Z/.test(t)) return 'elev';
  return null;
}

export function parseDxf(text: string): ParsedDxf {
  const pairs = pairsOf(text);
  const vi = pairs.findIndex(([c, v]) => c === 9 && v.trim() === '$ACADVER');
  const ver = vi >= 0 && pairs[vi + 1] ? pairs[vi + 1][1].trim() : '';

  // Valori predefiniti degli attributi per blocco: si riconoscono le etichette del modello.
  const defaults = new Map<string, Map<string, string>>();
  let block = '';
  for (const e of section(pairs, 'BLOCKS')) {
    if (e.type === 'BLOCK') block = (first(e, 2) ?? '').trim();
    if (e.type === 'ATTDEF') {
      const m = defaults.get(block) ?? new Map<string, string>();
      m.set((first(e, 2) ?? '').trim().toUpperCase(), (first(e, 1) ?? '').trim());
      defaults.set(block, m);
    }
  }

  const ents = section(pairs, 'ENTITIES').filter((e) => first(e, 67)?.trim() !== '1'); // solo spazio modello
  const counts: Record<string, number> = {};
  for (const e of ents) if (e.type !== 'ATTRIB' && e.type !== 'VERTEX' && e.type !== 'SEQEND') counts[e.type] = (counts[e.type] ?? 0) + 1;

  const points: PointRecord[] = [];
  const lines: LineRecord[] = [];
  const texts: { x: number; y: number; s: string }[] = [];
  const bare: { x: number; y: number; z: number | null; layer: string }[] = [];

  for (let i = 0; i < ents.length; i++) {
    const e = ents[i];
    const layer = (first(e, 8) ?? '0').trim();
    if (e.type === 'INSERT') {
      const blk = (first(e, 2) ?? '').trim();
      const x = num(e, 10)!;
      const y = num(e, 20)!;
      const z = num(e, 30);
      const attrs: Record<string, string> = {};
      // Gli ATTRIB seguono l'INSERT fino a SEQEND.
      let j = i + 1;
      if (first(e, 66)?.trim() === '1')
        for (; j < ents.length && ents[j].type !== 'SEQEND'; j++) {
          if (ents[j].type !== 'ATTRIB') continue;
          const tag = (first(ents[j], 2) ?? '').trim().toUpperCase();
          const val = cleanText(first(ents[j], 1) ?? '');
          if (val && val !== defaults.get(blk)?.get(tag)) attrs[tag] = val;
        }
      i = j < ents.length && ents[j]?.type === 'SEQEND' ? j : i;
      const by = (r: string) => Object.entries(attrs).find(([t]) => role(t) === r)?.[1] ?? '';
      const name = by('name');
      // Senza attributi riconoscibili è un simbolo qualsiasi (albero, tombino…), non un punto.
      if (!Object.keys(attrs).length && !/POINT|PUNTO|PT|CROSS/i.test(blk)) continue;
      const elevAttr = Number(by('elev').replace(',', '.').replace(/m$/i, ''));
      const h = z != null && z !== 0 ? z : Number.isFinite(elevAttr) && by('elev') ? elevAttr : z;
      points.push({ name, e: x, n: y, h, code: by('code'), description: by('desc') });
    } else if (e.type === 'POINT') {
      bare.push({ x: num(e, 10)!, y: num(e, 20)!, z: num(e, 30), layer });
    } else if (e.type === 'TEXT' || e.type === 'MTEXT') {
      texts.push({ x: num(e, 10)!, y: num(e, 20)!, s: cleanText(e.type === 'MTEXT' ? [...all(e, 3), ...all(e, 1)].join('') : (first(e, 1) ?? '')) });
    } else if (e.type === 'LINE') {
      lines.push({ layer, closed: false, coords: [[num(e, 10)!, num(e, 20)!, num(e, 30)], [num(e, 11)!, num(e, 21)!, num(e, 31)]] });
    } else if (e.type === 'LWPOLYLINE') {
      const xs = all(e, 10).map(Number);
      const ys = all(e, 20).map(Number);
      const elev = num(e, 38);
      lines.push({ layer, closed: (Number(first(e, 70) ?? 0) & 1) === 1, coords: xs.map((x, k) => [x, ys[k], elev]) });
    } else if (e.type === 'POLYLINE') {
      const flags = Number(first(e, 70) ?? 0);
      // Maglie e superfici (16, 64) non sono linee.
      const coords: [number, number, number | null][] = [];
      let j = i + 1;
      for (; j < ents.length && ents[j].type !== 'SEQEND'; j++) {
        const v = ents[j];
        if (v.type !== 'VERTEX') continue;
        const vf = Number(first(v, 70) ?? 0);
        if (vf & 16) continue; // punto di controllo di una spline
        coords.push([num(v, 10)!, num(v, 20)!, num(v, 30)]);
      }
      i = j;
      if (!(flags & (16 | 64)) && coords.length >= 2) lines.push({ layer, closed: (flags & 1) === 1, coords });
    }
  }

  // Entità POINT: il nome dal testo più vicino (entro 1 m), altrimenti P1, P2…
  let auto = 0;
  for (const p of bare) {
    let best: { d: number; s: string } | null = null;
    for (const t of texts) {
      const d = Math.hypot(t.x - p.x, t.y - p.y);
      if (d <= 1 && t.s && !/^-?\d+([.,]\d+)?\s*m?$/i.test(t.s) && (!best || d < best.d)) best = { d, s: t.s };
    }
    points.push({ name: best?.s ?? `P${++auto}`, e: p.x, n: p.y, h: p.z, code: p.layer === '0' ? '' : p.layer, description: '' });
  }
  // Punti dei blocchi senza nome.
  for (const p of points) if (!p.name) p.name = `P${++auto}`;

  // Coordinate mancanti o non numeriche (file rovinati): l'elemento si scarta.
  const ok = (v: number | null | undefined) => typeof v === 'number' && Number.isFinite(v);
  return {
    points: points.filter((p) => ok(p.e) && ok(p.n)).map((p) => (ok(p.h) ? p : { ...p, h: null })),
    lines: lines.filter((l) => l.coords.length >= 2 && l.coords.every(([x, y]) => ok(x) && ok(y))),
    counts,
    version: ver,
  };
}
