// Calcoli COGO per topografia (inverso, polare, intersezione rette, progressiva/offset,
// suddivisione linea) e report di qualità delle osservazioni GNSS (logica pura senza DOM).

export interface Point3 {
  e: number;
  n: number;
  h: number | null;
}

export interface InverseResult {
  dE: number;
  dN: number;
  dH: number | null;
  horizDist: number;
  slopeDist: number | null;
  azimuthDeg: number;
  azimuthGon: number;
  slopePct: number | null;
}

const RAD = Math.PI / 180;

/// Calcolo inverso tra due punti in coordinate piane (E, N, H).
export function cogoInverse(a: Point3, b: Point3): InverseResult {
  const dE = b.e - a.e;
  const dN = b.n - a.n;
  const dH = a.h != null && b.h != null ? b.h - a.h : null;
  const horizDist = Math.hypot(dE, dN);
  const slopeDist = dH != null ? Math.hypot(horizDist, dH) : null;
  const azimuthDeg = ((Math.atan2(dE, dN) / RAD) + 360) % 360;
  const azimuthGon = (azimuthDeg * 400) / 360;
  const slopePct = dH != null && horizDist > 1e-9 ? (dH / horizDist) * 100 : null;
  return { dE, dN, dH, horizDist, slopeDist, azimuthDeg, azimuthGon, slopePct };
}

/// Calcolo polare (irradiamento / poligonale): da origine + azimut (°) + distanza piana (+ dH opzionale).
export function cogoPolar(origin: Point3, azimuthDeg: number, distance: number, dH: number | null = 0): Point3 {
  const r = azimuthDeg * RAD;
  return {
    e: origin.e + distance * Math.sin(r),
    n: origin.n + distance * Math.cos(r),
    h: origin.h != null && dH != null ? origin.h + dH : origin.h,
  };
}

/// Intersezione piana tra la retta AB e la retta CD (null se parallele o degeneri).
export function cogoLineIntersection(
  a: [number, number],
  b: [number, number],
  c: [number, number],
  d: [number, number],
): [number, number] | null {
  const dx1 = b[0] - a[0];
  const dy1 = b[1] - a[1];
  const dx2 = d[0] - c[0];
  const dy2 = d[1] - c[1];
  const denom = dx1 * dy2 - dy1 * dx2;
  if (Math.abs(denom) < 1e-12) return null;
  const t = ((c[0] - a[0]) * dy2 - (c[1] - a[1]) * dx2) / denom;
  return [a[0] + t * dx1, a[1] + t * dy1];
}

/// Punto a data progressiva (`station` lungo AB) e scostamento laterale (`offset`: positivo a destra, negativo a sinistra).
export function cogoStationOffset(a: Point3, b: Point3, station: number, offset: number): Point3 | null {
  const len = Math.hypot(b.e - a.e, b.n - a.n);
  if (len < 1e-9) return null;
  const ux = (b.e - a.e) / len;
  const uy = (b.n - a.n) / len;
  // Destra rispetto alla direzione AB: (uy, -ux).
  const rx = uy;
  const ry = -ux;
  const h = a.h != null && b.h != null ? a.h + (station / len) * (b.h - a.h) : a.h;
  return {
    e: a.e + ux * station + rx * offset,
    n: a.n + uy * station + ry * offset,
    h,
  };
}

/// Suddivide il segmento AB in `parts` tratti uguali (restituisce i `parts - 1` punti interni).
export function cogoSubdivide(a: Point3, b: Point3, parts: number): Point3[] {
  const n = Math.floor(parts);
  if (n < 2) return [];
  const out: Point3[] = [];
  for (let i = 1; i < n; i++) {
    const t = i / n;
    out.push({
      e: a.e + (b.e - a.e) * t,
      n: a.n + (b.n - a.n) * t,
      h: a.h != null && b.h != null ? a.h + (b.h - a.h) * t : null,
    });
  }
  return out;
}

/// Genera punti lungo la base AB a passo fisso `interval` (m) con scostamento laterale opzionale.
export function cogoSubdivideByInterval(
  a: Point3,
  b: Point3,
  interval: number,
  offset = 0,
  includeEnds = false,
): { station: number; point: Point3 }[] {
  const len = Math.hypot(b.e - a.e, b.n - a.n);
  if (!(len > 1e-9) || !(interval > 1e-6)) return [];
  const out: { station: number; point: Point3 }[] = [];
  if (includeEnds) {
    const p0 = cogoStationOffset(a, b, 0, offset);
    if (p0) out.push({ station: 0, point: p0 });
  }
  for (let s = interval; s < len - 1e-6 && out.length < 500; s += interval) {
    const p = cogoStationOffset(a, b, s, offset);
    if (p) out.push({ station: s, point: p });
  }
  if (includeEnds) {
    const pEnd = cogoStationOffset(a, b, len, offset);
    if (pEnd) out.push({ station: len, point: pEnd });
  }
  return out;
}

export interface DistanceIntersectionResult {
  left: Point3;
  right: Point3;
  baseline: number;
  tangent: boolean;
}

/// Trilaterazione piana (intersezione cerchio–cerchio): da due punti noti A e B e due distanze
/// orizzontali rA e rB. Restituisce le soluzioni a sinistra e a destra rispetto alla direzione A→B.
export function cogoDistanceIntersection(
  a: Point3,
  rA: number,
  b: Point3,
  rB: number,
): DistanceIntersectionResult | null {
  if (!(rA > 0) || !(rB > 0)) return null;
  const dx = b.e - a.e;
  const dy = b.n - a.n;
  const d = Math.hypot(dx, dy);
  if (!(d > 1e-9)) return null;
  if (d > rA + rB + 1e-6 || d < Math.abs(rA - rB) - 1e-6) return null;
  const distAlong = (rA * rA - rB * rB + d * d) / (2 * d);
  const hSq = Math.max(0, rA * rA - distAlong * distAlong);
  const h = Math.sqrt(hSq);
  const ux = dx / d;
  const uy = dy / d;
  const mx = a.e + distAlong * ux;
  const my = a.n + distAlong * uy;
  const elev = a.h != null && b.h != null ? (a.h + b.h) / 2 : (a.h ?? b.h ?? null);
  return {
    left: { e: mx - h * uy, n: my + h * ux, h: elev },
    right: { e: mx + h * uy, n: my - h * ux, h: elev },
    baseline: d,
    tangent: h < 1e-5,
  };
}

export interface BearingIntersectionResult {
  point: Point3;
  distA: number;
  distB: number;
  forward: boolean;
}

/// Intersezione in avanti (azimut–azimut): da due stazioni A e B e rispettivi azimut (° da Nord).
export function cogoBearingIntersection(
  a: Point3,
  azADeg: number,
  b: Point3,
  azBDeg: number,
): BearingIntersectionResult | null {
  const r1 = azADeg * RAD;
  const r2 = azBDeg * RAD;
  const d1x = Math.sin(r1);
  const d1y = Math.cos(r1);
  const d2x = Math.sin(r2);
  const d2y = Math.cos(r2);
  const denom = d1x * d2y - d1y * d2x;
  if (Math.abs(denom) < 1e-9) return null;
  const ex = b.e - a.e;
  const ey = b.n - a.n;
  const t1 = (ex * d2y - ey * d2x) / denom;
  const t2 = (ex * d1y - ey * d1x) / denom;
  return {
    point: { e: a.e + t1 * d1x, n: a.n + t1 * d1y, h: null },
    distA: t1,
    distB: t2,
    forward: t1 > 0 && t2 > 0,
  };
}

export interface ResectionResult {
  point: Point3;
  dangerRatio: number;
  residualDeg: number;
}

/// Stazione libera a 3 punti (Pothenot / Snellius): dati tre vertici noti A, B, C e i due angoli
/// orizzontali orari misurati da P (alpha = Az(P,B) - Az(P,A), beta = Az(P,C) - Az(P,B) in gradi).
/// Restituisce `null` se la geometria è degenere o prossima al cerchio pericoloso.
export function cogoResection3Pt(
  a: Point3,
  b: Point3,
  c: Point3,
  alphaDeg: number,
  betaDeg: number,
): ResectionResult | null {
  const normAngle = (deg: number) => ((deg % 360) + 360) % 360;
  const al = normAngle(alphaDeg);
  const be = normAngle(betaDeg);
  if (al < 1e-3 || al > 359.999 || be < 1e-3 || be > 359.999) return null;
  const sinA = Math.sin(al * RAD);
  const sinB = Math.sin(be * RAD);
  const ab = Math.hypot(b.e - a.e, b.n - a.n);
  const bc = Math.hypot(c.e - b.e, c.n - b.n);
  if (ab < 1e-6 || bc < 1e-6) return null;

  let pe: number;
  let pn: number;
  let dangerRatio = 1;

  const circleCenter = (p1: Point3, p2: Point3, angleRad: number): [number, number] => {
    const cot = Math.cos(angleRad) / Math.sin(angleRad);
    return [
      (p1.e + p2.e) / 2 + ((p2.n - p1.n) / 2) * cot,
      (p1.n + p2.n) / 2 - ((p2.e - p1.e) / 2) * cot,
    ];
  };

  if (Math.abs(sinA) < 1e-6 && Math.abs(sinB) < 1e-6) {
    return null;
  } else if (Math.abs(sinA) < 1e-6) {
    // P sta sulla retta AB e sul cerchio BC (O2)
    const o2 = circleCenter(b, c, be * RAD);
    const ux = (b.e - a.e) / ab;
    const uy = (b.n - a.n) / ab;
    const proj = (o2[0] - b.e) * ux + (o2[1] - b.n) * uy;
    const fx = b.e + proj * ux;
    const fy = b.n + proj * uy;
    pe = 2 * fx - b.e;
    pn = 2 * fy - b.n;
  } else if (Math.abs(sinB) < 1e-6) {
    // P sta sulla retta BC e sul cerchio AB (O1)
    const o1 = circleCenter(a, b, al * RAD);
    const ux = (c.e - b.e) / bc;
    const uy = (c.n - b.n) / bc;
    const proj = (o1[0] - b.e) * ux + (o1[1] - b.n) * uy;
    const fx = b.e + proj * ux;
    const fy = b.n + proj * uy;
    pe = 2 * fx - b.e;
    pn = 2 * fy - b.n;
  } else {
    const o1 = circleCenter(a, b, al * RAD);
    const o2 = circleCenter(b, c, be * RAD);
    const dx = o2[0] - o1[0];
    const dy = o2[1] - o1[1];
    const sep = Math.hypot(dx, dy);
    const rMean = (Math.hypot(b.e - o1[0], b.n - o1[1]) + Math.hypot(b.e - o2[0], b.n - o2[1])) / 2;
    dangerRatio = rMean > 1e-9 ? sep / rMean : 0;
    // Cerchio pericoloso: i due centri quasi coincidono
    if (sep < 1e-4 * Math.max(ab, bc) || dangerRatio < 1e-3) return null;
    const ux = dx / sep;
    const uy = dy / sep;
    const proj = (b.e - o1[0]) * ux + (b.n - o1[1]) * uy;
    const fx = o1[0] + proj * ux;
    const fy = o1[1] + proj * uy;
    pe = 2 * fx - b.e;
    pn = 2 * fy - b.n;
  }

  // Verifica residuo angolare per escludere soluzioni spurie sugli archi opposti
  const az = (t: Point3) => normAngle(Math.atan2(t.e - pe, t.n - pn) / RAD);
  const obsAl = normAngle(az(b) - az(a));
  const obsBe = normAngle(az(c) - az(b));
  const angDiff = (x: number, y: number) => {
    const d = Math.abs(x - y) % 360;
    return d > 180 ? 360 - d : d;
  };
  const residualDeg = Math.max(angDiff(obsAl, al), angDiff(obsBe, be));
  if (!Number.isFinite(pe) || !Number.isFinite(pn) || residualDeg > 0.1) return null;
  return { point: { e: pe, n: pn, h: null }, dangerRatio, residualDeg };
}

export interface TraverseLeg {
  label: string;
  azimuthDeg: number;
  distance: number;
  dH?: number | null;
}

export interface TraverseStation {
  label: string;
  raw: Point3;
  adjusted: Point3;
  cumDist: number;
}

export interface TraverseResult {
  stations: TraverseStation[];
  totalLength: number;
  closed: boolean;
  misclosureE: number | null;
  misclosureN: number | null;
  linearMisclosure: number | null;
  misclosureH: number | null;
  precisionDenom: number | null;
}

/// Poligonale aperta o chiusa con compensazione Bowditch (regola della bussola) proporzionale
/// alla lunghezza progressiva dei lati.
export function computeTraverse(
  start: Point3,
  legs: TraverseLeg[],
  closeTarget: Point3 | null = null,
): TraverseResult {
  const rawPts: { label: string; pt: Point3; cumDist: number }[] = [{ label: 'START', pt: { ...start }, cumDist: 0 }];
  let cur: Point3 = { ...start };
  let totalLength = 0;

  for (let i = 0; i < legs.length; i++) {
    const leg = legs[i];
    const next = cogoPolar(cur, leg.azimuthDeg, leg.distance, leg.dH ?? null);
    totalLength += Math.abs(leg.distance);
    rawPts.push({ label: leg.label || `T${i + 1}`, pt: next, cumDist: totalLength });
    cur = next;
  }

  if (!closeTarget || !legs.length || totalLength < 1e-9) {
    return {
      stations: rawPts.map((s) => ({ label: s.label, raw: s.pt, adjusted: { ...s.pt }, cumDist: s.cumDist })),
      totalLength,
      closed: false,
      misclosureE: null,
      misclosureN: null,
      linearMisclosure: null,
      misclosureH: null,
      precisionDenom: null,
    };
  }

  const fE = cur.e - closeTarget.e;
  const fN = cur.n - closeTarget.n;
  const fL = Math.hypot(fE, fN);
  const fH = cur.h != null && closeTarget.h != null ? cur.h - closeTarget.h : null;
  const precisionDenom = fL > 1e-9 ? totalLength / fL : Infinity;

  const stations: TraverseStation[] = rawPts.map((s) => {
    const w = s.cumDist / totalLength;
    const adjusted: Point3 = {
      e: s.pt.e - fE * w,
      n: s.pt.n - fN * w,
      h: s.pt.h != null && fH != null ? s.pt.h - fH * w : s.pt.h,
    };
    return { label: s.label, raw: s.pt, adjusted, cumDist: s.cumDist };
  });

  return {
    stations,
    totalLength,
    closed: true,
    misclosureE: fE,
    misclosureN: fN,
    linearMisclosure: fL,
    misclosureH: fH,
    precisionDenom,
  };
}

export interface PolygonMetrics {
  areaM2: number;
  areaHa: number;
  perimeterM: number;
  centroid: Point3;
}

/// Area piana (formula di Gauss/shoelace), perimetro e baricentro di un poligono in coordinate (E, N).
export function cogoPolygonMetrics(pts: Point3[]): PolygonMetrics | null {
  if (pts.length < 3) return null;
  let signed2 = 0;
  let cxSum = 0;
  let cySum = 0;
  let perim = 0;
  const o = pts[0];
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    // Dal primo vertice, non dall'origine del sistema: con Nord di milioni di metri i prodotti
    // perdono le cifre che servono e il baricentro di un'area piccola finisce lontano.
    const [ae, an, be, bn] = [a.e - o.e, a.n - o.n, b.e - o.e, b.n - o.n];
    const cross = ae * bn - be * an;
    signed2 += cross;
    cxSum += (ae + be) * cross;
    cySum += (an + bn) * cross;
    perim += Math.hypot(b.e - a.e, b.n - a.n);
  }
  const areaM2 = Math.abs(signed2) / 2;
  if (!(areaM2 > 1e-9)) return null;
  const hs = pts.map((p) => p.h).filter((h): h is number => h != null && Number.isFinite(h));
  const meanH = hs.length ? hs.reduce((s, x) => s + x, 0) / hs.length : null;
  return {
    areaM2,
    areaHa: areaM2 / 10_000,
    perimeterM: perim,
    centroid: { e: o.e + cxSum / (3 * signed2), n: o.n + cySum / (3 * signed2), h: meanH },
  };
}

/// Genera una polilinea parallela spostata lateralmente di `offset` metri (+ destra, − sinistra rispetto alla direzione A→B→…).
/// Usa giunti mitrati con limite di taglio (mitreLimit * |offset|) per evitare punte eccessive su angoli acuti.
export function cogoOffsetPolyline(pts: Point3[], offset: number, mitreLimit = 3): Point3[] {
  if (pts.length < 2 || !Number.isFinite(offset)) return [];
  if (Math.abs(offset) < 1e-9) return pts.map((p) => ({ ...p }));
  // Filtra vertici duplicati consecutivi
  const clean: Point3[] = [pts[0]];
  for (let i = 1; i < pts.length; i++) {
    const prev = clean[clean.length - 1];
    if (Math.hypot(pts[i].e - prev.e, pts[i].n - prev.n) > 1e-9) clean.push(pts[i]);
  }
  if (clean.length < 2) return [];

  // Normale destra per ogni segmento: (+dy/L, -dx/L) coerente con cogoStationOffset
  const normals: [number, number][] = [];
  for (let i = 0; i < clean.length - 1; i++) {
    const dx = clean[i + 1].e - clean[i].e;
    const dy = clean[i + 1].n - clean[i].n;
    const l = Math.hypot(dx, dy);
    normals.push([dy / l, -dx / l]);
  }

  const out: Point3[] = [];
  const n = clean.length;
  for (let i = 0; i < n; i++) {
    const p = clean[i];
    if (i === 0) {
      out.push({ e: p.e + offset * normals[0][0], n: p.n + offset * normals[0][1], h: p.h });
    } else if (i === n - 1) {
      const m = normals[normals.length - 1];
      out.push({ e: p.e + offset * m[0], n: p.n + offset * m[1], h: p.h });
    } else {
      const n1 = normals[i - 1];
      const n2 = normals[i];
      const bx = n1[0] + n2[0];
      const by = n1[1] + n2[1];
      const bLen = Math.hypot(bx, by);
      if (bLen < 1e-6) {
        out.push({ e: p.e + offset * n1[0], n: p.n + offset * n1[1], h: p.h });
      } else {
        const ux = bx / bLen;
        const uy = by / bLen;
        const cosHalf = Math.max(1 / mitreLimit, ux * n1[0] + uy * n1[1]);
        const scale = offset / cosHalf;
        out.push({ e: p.e + scale * ux, n: p.n + scale * uy, h: p.h });
      }
    }
  }
  return out;
}

// --- Report di qualità osservazioni GNSS -----------------------------------

export interface SurveyObservation {
  name: string;
  e: number | null;
  n: number | null;
  h: number | null;
  solution: string;
  sigmaH: number | null;
  sigmaV: number | null;
  pdop: number | null;
  epochs: number | null;
  antenna: string;
  corrections: string;
}

export interface RepeatedPointStat {
  name: string;
  count: number;
  rmsH: number;
  rmsV: number | null;
}

export interface QualityReport {
  total: number;
  bySolution: Record<string, number>;
  meanSigmaH: number | null;
  maxSigmaH: number | null;
  meanSigmaV: number | null;
  maxSigmaV: number | null;
  meanPdop: number | null;
  totalEpochs: number;
  antennas: string[];
  casters: string[];
  repeated: RepeatedPointStat[];
}

export function computeQualityReport(obs: SurveyObservation[]): QualityReport {
  const bySolution: Record<string, number> = {};
  const sh: number[] = [];
  const sv: number[] = [];
  const pd: number[] = [];
  let totalEpochs = 0;
  const antennas = new Set<string>();
  const casters = new Set<string>();
  const groups = new Map<string, SurveyObservation[]>();

  for (const o of obs) {
    const sol = (o.solution || 'unknown').toLowerCase();
    bySolution[sol] = (bySolution[sol] ?? 0) + 1;
    if (o.sigmaH != null && Number.isFinite(o.sigmaH)) sh.push(o.sigmaH);
    if (o.sigmaV != null && Number.isFinite(o.sigmaV)) sv.push(o.sigmaV);
    if (o.pdop != null && Number.isFinite(o.pdop)) pd.push(o.pdop);
    if (o.epochs != null && Number.isFinite(o.epochs)) totalEpochs += o.epochs;
    if (o.antenna) antennas.add(o.antenna);
    if (o.corrections) casters.add(o.corrections);
    const key = o.name.trim().toUpperCase();
    if (key && o.e != null && o.n != null) {
      const g = groups.get(key) ?? [];
      g.push(o);
      groups.set(key, g);
    }
  }

  const avg = (a: number[]) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : null);
  const repeated: RepeatedPointStat[] = [];
  for (const [, g] of groups) {
    if (g.length < 2) continue;
    const me = g.reduce((s, p) => s + p.e!, 0) / g.length;
    const mn = g.reduce((s, p) => s + p.n!, 0) / g.length;
    const rmsH = Math.sqrt(g.reduce((s, p) => s + (p.e! - me) ** 2 + (p.n! - mn) ** 2, 0) / g.length);
    const hs = g.map((p) => p.h).filter((h): h is number => h != null);
    let rmsV: number | null = null;
    if (hs.length >= 2) {
      const mh = hs.reduce((s, x) => s + x, 0) / hs.length;
      rmsV = Math.sqrt(hs.reduce((s, x) => s + (x - mh) ** 2, 0) / hs.length);
    }
    repeated.push({ name: g[0].name, count: g.length, rmsH, rmsV });
  }

  return {
    total: obs.length,
    bySolution,
    meanSigmaH: avg(sh),
    maxSigmaH: sh.length ? Math.max(...sh) : null,
    meanSigmaV: avg(sv),
    maxSigmaV: sv.length ? Math.max(...sv) : null,
    meanPdop: avg(pd),
    totalEpochs,
    antennas: [...antennas],
    casters: [...casters],
    repeated,
  };
}
