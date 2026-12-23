// Rilievo topografico senza interfaccia: codici punto e linee automatiche (field-to-finish),
// picchettamento (vettore verso il punto, progressiva e scostamento da una linea),
// rototraslazione ai minimi quadrati (orientamento delle scansioni LiDAR su punti noti).
// Tutto in metri, in un sistema piano (Est, Nord). Controllo: node scripts/check-topo.ts

// --- codici punto ------------------------------------------------------------

/// Che cosa disegna un codice: un punto isolato, una linea, un'area (linea chiusa da sola).
export type CodeKind = 'point' | 'line' | 'area';

/// Comandi di linea sul punto: B inizia una linea nuova, C la chiude sul primo punto,
/// E la finisce (il punto dopo con lo stesso codice ne comincia un'altra).
export type Ctrl = '' | 'B' | 'C' | 'E';

export interface CodeEntry {
  code: string;
  line: string;
  ctrl: Ctrl;
}

/// «MU1», «MU 1 B», «ed2 c», «QT»: codice (lettere), numero di linea, comando.
export function parseCode(text: string): CodeEntry | null {
  const m = text.trim().match(/^([A-Za-z_][A-Za-z_]*?)\s*(\d*)\s*([BCEbce])?$/);
  if (!m) return null;
  return { code: m[1].toUpperCase(), line: m[2], ctrl: (m[3]?.toUpperCase() ?? '') as Ctrl };
}

export function formatCode(e: CodeEntry): string {
  return `${e.code}${e.line}${e.ctrl ? ` ${e.ctrl}` : ''}`;
}

/// Il nome del punto dopo `last`: «12» → «13», «P099» → «P100», «A» → «A1».
export function nextName(last: string | null): string {
  if (!last) return '1';
  const m = last.match(/^(.*?)(\d+)$/);
  if (!m) return `${last}1`;
  const n = String(Number(m[2]) + 1).padStart(m[2].length, '0');
  return `${m[1]}${n}`;
}

export interface CodedPoint<T = unknown> {
  /// Ordine di misura (id dell'elemento): le linee uniscono i punti in quest'ordine.
  order: number;
  name: string;
  code: string;
  line: string;
  ctrl: Ctrl;
  /// Chi l'ha misurato: due rilevatori che partono tutti e due da «MU 1» fanno due muri.
  by?: string;
  xy: [number, number];
  ref?: T;
}

export interface Linework {
  code: string;
  line: string;
  closed: boolean;
  coords: [number, number][];
  names: string[];
}

/// Le linee dai punti codificati. I codici «point» (o sconosciuti e senza numero di linea)
/// restano punti; per gli altri si uniscono i punti con stesso codice, stesso numero di linea e
/// stesso rilevatore.
export function buildLinework<T>(points: CodedPoint<T>[], kinds: Map<string, CodeKind>): Linework[] {
  const kindOf = (p: CodedPoint<T>): CodeKind => kinds.get(p.code) ?? (p.line || p.ctrl ? 'line' : 'point');
  const open = new Map<string, Linework & { area: boolean }>();
  const out: Linework[] = [];
  const finish = (key: string, close: boolean) => {
    const l = open.get(key);
    open.delete(key);
    if (!l) return;
    if (close && l.coords.length >= 3) {
      l.closed = true;
      l.coords.push(l.coords[0]);
    }
    if (l.coords.length >= 2) out.push({ code: l.code, line: l.line, closed: l.closed, coords: l.coords, names: l.names });
  };
  const sorted = [...points].sort((a, b) => a.order - b.order);
  for (const p of sorted) {
    const kind = kindOf(p);
    if (kind === 'point' || !p.code) continue;
    const key = `${p.code}\u0000${p.line}\u0000${p.by ?? ''}`;
    if (p.ctrl === 'B') finish(key, kind === 'area');
    let l = open.get(key);
    if (!l) {
      l = { code: p.code, line: p.line, closed: false, coords: [], names: [], area: kind === 'area' };
      open.set(key, l);
    }
    l.coords.push(p.xy);
    l.names.push(p.name);
    if (p.ctrl === 'C') finish(key, true);
    else if (p.ctrl === 'E') finish(key, kind === 'area');
  }
  // A fine elenco le aree si chiudono da sole, le linee restano aperte.
  for (const [key, l] of [...open]) finish(key, l.area);
  return out;
}

export function polylineLength(coords: [number, number][]): number {
  let s = 0;
  for (let i = 1; i < coords.length; i++) s += Math.hypot(coords[i][0] - coords[i - 1][0], coords[i][1] - coords[i - 1][1]);
  return s;
}

// --- picchettamento ----------------------------------------------------------

export interface StakeToPoint {
  dE: number;
  dN: number;
  distance: number;
  /// Azimut da nord, gradi in senso orario, da dove si è verso il punto.
  bearing: number;
  /// Quota del punto meno quota attuale (positivo: riporto, negativo: sterro).
  dH: number | null;
}

export function stakeToPoint(here: [number, number], hereH: number | null, target: [number, number], targetH: number | null): StakeToPoint {
  const dE = target[0] - here[0];
  const dN = target[1] - here[1];
  const bearing = ((Math.atan2(dE, dN) * 180) / Math.PI + 360) % 360;
  return { dE, dN, distance: Math.hypot(dE, dN), bearing, dH: hereH != null && targetH != null ? targetH - hereH : null };
}

export interface StakeToLine {
  /// Progressiva lungo la linea dal primo vertice al piede della perpendicolare, m.
  station: number;
  /// Scostamento: positivo a destra della linea (guardando verso la fine), m.
  offset: number;
  /// Il piede della perpendicolare sulla linea.
  foot: [number, number];
  /// Prima dell'inizio o dopo la fine della linea (scostamento misurato dall'estremo).
  beyond: 'start' | 'end' | null;
  length: number;
}

export function stakeToLine(here: [number, number], line: [number, number][]): StakeToLine | null {
  if (line.length < 2) return null;
  let best: StakeToLine | null = null;
  let bestD = Infinity;
  let run = 0;
  const length = polylineLength(line);
  for (let i = 1; i < line.length; i++) {
    const [a, b] = [line[i - 1], line[i]];
    const vx = b[0] - a[0], vy = b[1] - a[1];
    const len = Math.hypot(vx, vy);
    if (len === 0) continue;
    const t = ((here[0] - a[0]) * vx + (here[1] - a[1]) * vy) / len ** 2;
    const tc = Math.min(1, Math.max(0, t));
    const foot: [number, number] = [a[0] + vx * tc, a[1] + vy * tc];
    const d = Math.hypot(here[0] - foot[0], here[1] - foot[1]);
    if (d < bestD - 1e-9) {
      bestD = d;
      // Prodotto vettoriale: negativo se il punto è a destra della direzione della linea.
      const cross = vx * (here[1] - a[1]) - vy * (here[0] - a[0]);
      const beyond = i === 1 && t < 0 ? 'start' : i === line.length - 1 && t > 1 ? 'end' : null;
      best = { station: run + len * tc, offset: cross <= 0 ? d : -d, foot, beyond, length };
    }
    run += len;
  }
  return best;
}

// --- rototraslazione piana ---------------------------------------------------

export interface Rigid2D {
  /// Rotazione in senso antiorario, radianti: to = R(theta)·from + t.
  theta: number;
  tx: number;
  ty: number;
  /// Scarti (calcolato meno noto) per coppia, m.
  residuals: [number, number][];
  /// Scarto quadratico medio orizzontale, m (0 con meno di 3 coppie: nessuna ridondanza).
  rms: number;
}

/// Rotazione e traslazione (senza scala) che portano i punti `from` sui `to` ai minimi
/// quadrati. Con una sola coppia: solo traslazione (`keepTheta` resta com'è).
export function rigid2d(pairs: { from: [number, number]; to: [number, number] }[], keepTheta = 0): Rigid2D | null {
  const n = pairs.length;
  if (!n) return null;
  const mean = (k: 'from' | 'to', i: 0 | 1) => pairs.reduce((s, p) => s + p[k][i], 0) / n;
  const [fx, fy, tx0, ty0] = [mean('from', 0), mean('from', 1), mean('to', 0), mean('to', 1)];
  let theta = keepTheta;
  if (n >= 2) {
    let sxx = 0, sxy = 0;
    for (const p of pairs) {
      const ax = p.from[0] - fx, ay = p.from[1] - fy;
      const bx = p.to[0] - tx0, by = p.to[1] - ty0;
      sxx += ax * bx + ay * by;
      sxy += ax * by - ay * bx;
    }
    theta = Math.atan2(sxy, sxx);
  }
  const c = Math.cos(theta), s = Math.sin(theta);
  const tx = tx0 - (c * fx - s * fy);
  const ty = ty0 - (s * fx + c * fy);
  const residuals = pairs.map((p): [number, number] => [c * p.from[0] - s * p.from[1] + tx - p.to[0], s * p.from[0] + c * p.from[1] + ty - p.to[1]]);
  const rms = n >= 3 ? Math.sqrt(residuals.reduce((a, [x, y]) => a + x * x + y * y, 0) / (n - 1.5)) : 0;
  return { theta, tx, ty, residuals, rms };
}

/// Orientamento di una scansione: rotazione oraria (gradi, come una correzione della bussola)
/// attorno all'origine della scansione, poi spostamento Est/Nord/Quota in metri.
export interface ScanPose {
  rotation: number;
  shiftE: number;
  shiftN: number;
  shiftUp: number;
}

export const IDENTITY_POSE: ScanPose = { rotation: 0, shiftE: 0, shiftN: 0, shiftUp: 0 };

export function applyPose(p: ScanPose, e: number, n: number): [number, number] {
  const r = (p.rotation * Math.PI) / 180;
  const c = Math.cos(r), s = Math.sin(r);
  // Rotazione oraria di r: (e, n) → (e cos r + n sin r, −e sin r + n cos r).
  return [c * e + s * n + p.shiftE, -s * e + c * n + p.shiftN];
}

export function invertPose(p: ScanPose, e: number, n: number): [number, number] {
  const r = (p.rotation * Math.PI) / 180;
  const c = Math.cos(r), s = Math.sin(r);
  const x = e - p.shiftE, y = n - p.shiftN;
  return [c * x - s * y, s * x + c * y];
}

/// La posa dalla rototraslazione (antioraria) di rigid2d.
export function poseFromRigid(r: Rigid2D, shiftUp: number): ScanPose {
  let rotation = (-r.theta * 180) / Math.PI;
  rotation = ((rotation + 540) % 360) - 180;
  return { rotation, shiftE: r.tx, shiftN: r.ty, shiftUp };
}

// --- localizzazione (calibrazione del sito) ----------------------------------------

/// Trasformazione dalle coordinate misurate (GNSS nel sistema del progetto) a quelle note dei
/// punti d'appoggio: Helmert piana a 4 parametri attorno al baricentro
///   E' = E0' + a·(E − E0) − b·(N − N0),   N' = N0' + b·(E − E0) + a·(N − N0)
/// con a = s·cos θ, b = s·sin θ; quota h' = h + c0 + c1·(E − E0) + c2·(N − N0) (piano
/// inclinato con tre o più punti con la quota, altrimenti solo spostamento).
export interface Localization {
  e0: number;
  n0: number;
  e1: number;
  n1: number;
  a: number;
  b: number;
  /// Fattore di scala e rotazione antioraria (radianti).
  scale: number;
  theta: number;
  c0: number;
  c1: number;
  c2: number;
  /// Scarti (trasformato meno noto) per punto, m; dh null se il punto non ha la quota.
  residuals: { de: number; dn: number; dh: number | null }[];
  /// Scarti quadratici medi (0 senza ridondanza).
  rmsH: number;
  rmsV: number;
  /// Parametri stimati: «rigid» (rotazione e spostamento) o «similarity» (anche la scala).
  model: 'translation' | 'rigid' | 'similarity';
  /// «line»: i punti sono (quasi) in fila, la pendenza è stimata solo lungo la fila.
  vertical: 'none' | 'shift' | 'line' | 'plane';
}

export interface ControlPair {
  from: [number, number, number | null];
  to: [number, number, number | null];
}

/// Localizzazione ai minimi quadrati. Scala libera con tre o più punti (con due la scala
/// non avrebbe controllo), piano verticale con tre o più quote.
export function localize(pairs: ControlPair[]): Localization | null {
  const n = pairs.length;
  if (!n) return null;
  const avg = (f: (p: ControlPair) => number) => pairs.reduce((s, p) => s + f(p), 0) / n;
  const e0 = avg((p) => p.from[0]), n0 = avg((p) => p.from[1]);
  const e1 = avg((p) => p.to[0]), n1 = avg((p) => p.to[1]);
  let a = 1, b = 0;
  let model: Localization['model'] = n === 1 ? 'translation' : n === 2 ? 'rigid' : 'similarity';
  if (n >= 2) {
    let sxx = 0, sab = 0, sba = 0;
    for (const p of pairs) {
      const ax = p.from[0] - e0, ay = p.from[1] - n0;
      const bx = p.to[0] - e1, by = p.to[1] - n1;
      sxx += ax * ax + ay * ay;
      sab += ax * bx + ay * by;
      sba += ax * by - ay * bx;
    }
    const s = Math.hypot(sab, sba) / sxx;
    // Punti misurati (o noti) tutti nello stesso posto, entro il millimetro: rotazione e scala
    // non si possono stimare (verrebbero NaN o zero e sposterebbero ogni punto misurato dopo).
    // Resta lo spostamento.
    if (!(sxx > 1e-6) || !(s > 1e-6) || !Number.isFinite(s)) model = 'translation';
    else {
      a = sab / sxx;
      b = sba / sxx;
      if (model === 'rigid') {
        a /= s;
        b /= s;
      }
    }
  }
  // Quota: differenze (nota − misurata) sui punti che hanno entrambe.
  const hs = pairs
    .map((p) => (p.from[2] != null && p.to[2] != null ? { x: p.from[0] - e0, y: p.from[1] - n0, d: p.to[2] - p.from[2] } : null))
    .filter((v): v is { x: number; y: number; d: number } => v != null);
  let c0 = 0, c1 = 0, c2 = 0;
  let vertical: Localization['vertical'] = 'none';
  if (hs.length >= 3) {
    const fit = fitSlope(hs);
    if (fit) {
      [c0, c1, c2] = fit.c;
      vertical = fit.kind;
    }
  }
  if (vertical === 'none' && hs.length) {
    c0 = hs.reduce((s, v) => s + v.d, 0) / hs.length;
    vertical = 'shift';
  }
  const L: Localization = {
    e0, n0, e1, n1, a, b, scale: Math.hypot(a, b), theta: Math.atan2(b, a), c0, c1, c2,
    residuals: [], rmsH: 0, rmsV: 0, model, vertical,
  };
  L.residuals = pairs.map((p) => {
    const [e, nn, h] = applyLocalization(L, p.from[0], p.from[1], p.from[2]);
    return { de: e - p.to[0], dn: nn - p.to[1], dh: h != null && p.to[2] != null ? h - p.to[2] : null };
  });
  const paramsH = model === 'similarity' ? 4 : model === 'rigid' ? 3 : 2;
  const dofH = 2 * n - paramsH;
  L.rmsH = dofH > 0 ? Math.sqrt(L.residuals.reduce((s, r) => s + r.de ** 2 + r.dn ** 2, 0) / dofH) : 0;
  const dofV = hs.length - (vertical === 'plane' ? 3 : vertical === 'line' ? 2 : vertical === 'shift' ? 1 : 0);
  L.rmsV = dofV > 0 ? Math.sqrt(L.residuals.reduce((s, r) => s + (r.dh ?? 0) ** 2, 0) / dofV) : 0;
  return L;
}

/// Punti larghi meno di un quinto di quanto sono lunghi: un errore di 1 cm sulle quote note
/// inclinerebbe il piano di lato fino a sbagliare di decimetri o metri a pochi passi dalla fila.
const LINE_RATIO = 0.2;

/// Correzione della quota d = c0 + c1·x + c2·y ai minimi quadrati, con x e y dal baricentro
/// (o quasi). Punti quasi in fila: pendenza solo lungo la fila, zero di lato. Punti tutti nello
/// stesso posto: null.
function fitSlope(v: { x: number; y: number; d: number }[]): { c: [number, number, number]; kind: 'line' | 'plane' } | null {
  const n = v.length;
  const avg = (f: (p: { x: number; y: number; d: number }) => number) => v.reduce((s, p) => s + f(p), 0) / n;
  const [mx, my, md] = [avg((p) => p.x), avg((p) => p.y), avg((p) => p.d)];
  let sxx = 0, sxy = 0, syy = 0, sxd = 0, syd = 0;
  for (const p of v) {
    const [x, y, d] = [p.x - mx, p.y - my, p.d - md];
    sxx += x * x; sxy += x * y; syy += y * y; sxd += x * d; syd += y * d;
  }
  // Assi principali della disposizione dei punti: lungo la fila (u) e di traverso (w).
  const t = Math.atan2(2 * sxy, sxx - syy) / 2;
  const [ux, uy] = [Math.cos(t), Math.sin(t)];
  const suu = sxx * ux * ux + 2 * sxy * ux * uy + syy * uy * uy;
  const sww = Math.max(0, sxx + syy - suu);
  if (!(suu > 1e-6)) return null;
  const line = Math.sqrt(sww / suu) < LINE_RATIO;
  const ku = (sxd * ux + syd * uy) / suu;
  const kw = line ? 0 : (syd * ux - sxd * uy) / sww;
  const [c1, c2] = [ku * ux - kw * uy, ku * uy + kw * ux];
  return { c: [md - c1 * mx - c2 * my, c1, c2], kind: line ? 'line' : 'plane' };
}

/// Applica la localizzazione a un punto misurato (Est, Nord, quota nel sistema del progetto).
export function applyLocalization(L: Localization, e: number, n: number, h: number | null): [number, number, number | null] {
  const x = e - L.e0, y = n - L.n0;
  return [L.e1 + L.a * x - L.b * y, L.n1 + L.b * x + L.a * y, h == null ? null : h + L.c0 + L.c1 * x + L.c2 * y];
}

/// Metri per grado di latitudine e di longitudine alla latitudine `lat` (ellissoide GRS80/WGS84,
/// raggi di curvatura meridiano e primo verticale).
export function metresPerDegree(lat: number): { lat: number; lon: number } {
  const a = 6378137;
  const e2 = 0.00669438002290;
  const phi = (lat * Math.PI) / 180;
  const w = 1 - e2 * Math.sin(phi) ** 2;
  const m = (a * (1 - e2)) / w ** 1.5;
  const n = a / Math.sqrt(w);
  return { lat: (m * Math.PI) / 180, lon: (n * Math.cos(phi) * Math.PI) / 180 };
}
