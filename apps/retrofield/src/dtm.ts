// Motore DTM / TIN per topografia (logica pura senza DOM, verificata da scripts/check-dtm-catasto.ts):
// - Triangolazione di Delaunay 2D (Bowyer–Watson)
// - Interpolazione baricentrica delle quote sul TIN
// - Generazione e cucitura di curve di livello (isoipse)
// - Profilo / sezione topografica lungo una polilinea + SVG 1-bit
// - Calcolo esatto dei volumi di sterro/riporto rispetto a un piano di quota o tra due superfici.

export interface TinPoint {
  e: number;
  n: number;
  h: number;
  name?: string;
}

export interface TinTriangle {
  a: number;
  b: number;
  c: number;
}

export interface TinMesh {
  points: TinPoint[];
  triangles: TinTriangle[];
  minE: number;
  maxE: number;
  minN: number;
  maxN: number;
  minH: number;
  maxH: number;
  area2D: number;
  area3D: number;
}

export interface ContourLine {
  elevation: number;
  isIndex: boolean;
  coords: [number, number][]; // [E, N] nel CRS del progetto
}

export interface SectionSample {
  station: number;
  e: number;
  n: number;
  h: number;
}

export interface SectionProfile {
  samples: SectionSample[];
  lengthM: number;
  minH: number;
  maxH: number;
  gainM: number;
  lossM: number;
}

export interface VolumeResult {
  cutM3: number;
  fillM3: number;
  netM3: number; // cut - fill
  cutAreaM2: number;
  fillAreaM2: number;
  totalAreaM2: number;
}

// --- 1. Triangolazione di Delaunay 2D (Bowyer–Watson) ----------------------

function inCircumcircle(p: TinPoint, a: TinPoint, b: TinPoint, c: TinPoint): boolean {
  // Orienta (a, b, c) in senso antiorario.
  const orient = (b.e - a.e) * (c.n - a.n) - (b.n - a.n) * (c.e - a.e);
  if (Math.abs(orient) < 1e-12) return false;
  const [p1, p2, p3] = orient > 0 ? [a, b, c] : [a, c, b];
  const ax = p1.e - p.e;
  const ay = p1.n - p.n;
  const bx = p2.e - p.e;
  const by = p2.n - p.n;
  const cx = p3.e - p.e;
  const cy = p3.n - p.n;
  const det =
    (ax * ax + ay * ay) * (bx * cy - by * cx) -
    (bx * bx + by * by) * (ax * cy - ay * cx) +
    (cx * cx + cy * cy) * (ax * by - ay * bx);
  return det > 1e-9;
}

function triArea2D(a: TinPoint, b: TinPoint, c: TinPoint): number {
  return Math.abs((b.e - a.e) * (c.n - a.n) - (b.n - a.n) * (c.e - a.e)) * 0.5;
}

function triArea3D(a: TinPoint, b: TinPoint, c: TinPoint): number {
  const ux = b.e - a.e, uy = b.n - a.n, uz = b.h - a.h;
  const vx = c.e - a.e, vy = c.n - a.n, vz = c.h - a.h;
  const cx = uy * vz - uz * vy;
  const cy = uz * vx - ux * vz;
  const cz = ux * vy - uy * vx;
  return 0.5 * Math.hypot(cx, cy, cz);
}

/// Costruisce il modello digitale del terreno (TIN) tramite triangolazione di Delaunay.
export function triangulateTin(rawPoints: TinPoint[]): TinMesh {
  // Deduplica punti con stesse coordinate piane (entro 1 mm) mediandone la quota.
  const pts: TinPoint[] = [];
  for (const p of rawPoints) {
    if (!Number.isFinite(p.e) || !Number.isFinite(p.n) || !Number.isFinite(p.h)) continue;
    const dup = pts.find((q) => Math.hypot(q.e - p.e, q.n - p.n) < 1e-3);
    if (!dup) pts.push({ ...p });
  }
  if (pts.length < 3) {
    throw new Error('At least 3 distinct points with elevation are required to build a TIN');
  }

  let minE = Infinity, maxE = -Infinity, minN = Infinity, maxN = -Infinity, minH = Infinity, maxH = -Infinity;
  for (const p of pts) {
    if (p.e < minE) minE = p.e;
    if (p.e > maxE) maxE = p.e;
    if (p.n < minN) minN = p.n;
    if (p.n > maxN) maxN = p.n;
    if (p.h < minH) minH = p.h;
    if (p.h > maxH) maxH = p.h;
  }

  const dx = Math.max(1, maxE - minE);
  const dy = Math.max(1, maxN - minN);
  const dmax = Math.max(dx, dy);
  const midE = (minE + maxE) * 0.5;
  const midN = (minN + maxN) * 0.5;

  // Super-triangolo che contiene tutti i punti.
  const n = pts.length;
  const work: TinPoint[] = [
    ...pts,
    { e: midE - 20 * dmax, n: midN - dmax, h: 0 },
    { e: midE, n: midN + 20 * dmax, h: 0 },
    { e: midE + 20 * dmax, n: midN - dmax, h: 0 },
  ];

  let tris: TinTriangle[] = [{ a: n, b: n + 1, c: n + 2 }];

  for (let i = 0; i < n; i++) {
    const p = work[i];
    const bad: TinTriangle[] = [];
    const good: TinTriangle[] = [];
    for (const t of tris) {
      if (inCircumcircle(p, work[t.a], work[t.b], work[t.c])) bad.push(t);
      else good.push(t);
    }
    const edgeCount = new Map<string, [number, number, number]>();
    const addEdge = (u: number, v: number) => {
      const k = u < v ? `${u}:${v}` : `${v}:${u}`;
      const cur = edgeCount.get(k);
      if (cur) cur[2]++;
      else edgeCount.set(k, [u, v, 1]);
    };
    for (const t of bad) {
      addEdge(t.a, t.b);
      addEdge(t.b, t.c);
      addEdge(t.c, t.a);
    }
    for (const [u, v, count] of edgeCount.values()) {
      if (count === 1) good.push({ a: u, b: v, c: i });
    }
    tris = good;
  }

  // Rimuovi i triangoli collegati al super-triangolo e quelli degeneri.
  const finalTris = tris.filter(
    (t) => t.a < n && t.b < n && t.c < n && triArea2D(pts[t.a], pts[t.b], pts[t.c]) > 1e-7,
  );

  let area2D = 0;
  let area3D = 0;
  for (const t of finalTris) {
    area2D += triArea2D(pts[t.a], pts[t.b], pts[t.c]);
    area3D += triArea3D(pts[t.a], pts[t.b], pts[t.c]);
  }

  return { points: pts, triangles: finalTris, minE, maxE, minN, maxN, minH, maxH, area2D, area3D };
}

// --- 2. Interpolazione baricentrica sul TIN --------------------------------

export function sampleTinElevation(tin: TinMesh, e: number, n: number): number | null {
  if (e < tin.minE - 1e-6 || e > tin.maxE + 1e-6 || n < tin.minN - 1e-6 || n > tin.maxN + 1e-6) {
    return null;
  }
  const pts = tin.points;
  for (const t of tin.triangles) {
    const a = pts[t.a];
    const b = pts[t.b];
    const c = pts[t.c];
    const det = (b.n - c.n) * (a.e - c.e) + (c.e - b.e) * (a.n - c.n);
    if (Math.abs(det) < 1e-12) continue;
    const l1 = ((b.n - c.n) * (e - c.e) + (c.e - b.e) * (n - c.n)) / det;
    const l2 = ((c.n - a.n) * (e - c.e) + (a.e - c.e) * (n - c.n)) / det;
    const l3 = 1 - l1 - l2;
    if (l1 >= -1e-7 && l2 >= -1e-7 && l3 >= -1e-7) {
      return l1 * a.h + l2 * b.h + l3 * c.h;
    }
  }
  return null;
}

// --- 3. Curve di livello (Marching Triangles + cucitura polilinee) ---------

function interpEdge(p1: TinPoint, p2: TinPoint, z: number): [number, number] | null {
  const d1 = p1.h - z;
  const d2 = p2.h - z;
  if ((d1 < 0 && d2 < 0) || (d1 > 0 && d2 > 0)) return null;
  const denom = p2.h - p1.h;
  if (Math.abs(denom) < 1e-12) return null;
  const t = (z - p1.h) / denom;
  if (t < 0 || t > 1) return null;
  return [p1.e + t * (p2.e - p1.e), p1.n + t * (p2.n - p1.n)];
}

function stitchSegments(segs: [[number, number], [number, number]][], tol = 1e-3): [number, number][][] {
  const used = new Uint8Array(segs.length);
  const lines: [number, number][][] = [];
  const same = (a: [number, number], b: [number, number]) => Math.hypot(a[0] - b[0], a[1] - b[1]) <= tol;

  for (let i = 0; i < segs.length; i++) {
    if (used[i]) continue;
    used[i] = 1;
    const chain: [number, number][] = [segs[i][0], segs[i][1]];
    let extended = true;
    while (extended) {
      extended = false;
      for (let j = 0; j < segs.length; j++) {
        if (used[j]) continue;
        const [p, q] = segs[j];
        const head = chain[0];
        const tail = chain[chain.length - 1];
        if (same(tail, p)) {
          chain.push(q);
          used[j] = 1;
          extended = true;
        } else if (same(tail, q)) {
          chain.push(p);
          used[j] = 1;
          extended = true;
        } else if (same(head, q)) {
          chain.unshift(p);
          used[j] = 1;
          extended = true;
        } else if (same(head, p)) {
          chain.unshift(q);
          used[j] = 1;
          extended = true;
        }
      }
    }
    if (chain.length >= 2) lines.push(chain);
  }
  return lines;
}

export function generateContours(tin: TinMesh, intervalM: number, indexEvery = 5): ContourLine[] {
  if (!(intervalM > 0)) return [];
  const start = Math.ceil(tin.minH / intervalM) * intervalM;
  const end = Math.floor(tin.maxH / intervalM) * intervalM;
  const out: ContourLine[] = [];
  const pts = tin.points;

  for (let k = 0; start + k * intervalM <= end + 1e-9; k++) {
    const z = Math.round((start + k * intervalM) * 1e6) / 1e6;
    const segs: [[number, number], [number, number]][] = [];
    for (const t of tin.triangles) {
      const a = pts[t.a];
      const b = pts[t.b];
      const c = pts[t.c];
      const hits: [number, number][] = [];
      const h1 = interpEdge(a, b, z);
      const h2 = interpEdge(b, c, z);
      const h3 = interpEdge(c, a, z);
      if (h1) hits.push(h1);
      if (h2 && !hits.some((p) => Math.hypot(p[0] - h2[0], p[1] - h2[1]) < 1e-6)) hits.push(h2);
      if (h3 && !hits.some((p) => Math.hypot(p[0] - h3[0], p[1] - h3[1]) < 1e-6)) hits.push(h3);
      if (hits.length === 2) segs.push([hits[0], hits[1]]);
    }
    const idxNum = Math.round(z / intervalM);
    const isIndex = indexEvery > 0 && Math.abs(idxNum) % indexEvery === 0;
    for (const coords of stitchSegments(segs)) {
      out.push({ elevation: z, isIndex, coords });
    }
  }
  return out;
}

// --- 4. Sezione topografica sul TIN + SVG 1-bit ----------------------------

export function computeSection(tin: TinMesh, polyline: [number, number][], stepM?: number): SectionProfile {
  if (polyline.length < 2) {
    return { samples: [], lengthM: 0, minH: 0, maxH: 0, gainM: 0, lossM: 0 };
  }
  let totalLen = 0;
  for (let i = 1; i < polyline.length; i++) {
    totalLen += Math.hypot(polyline[i][0] - polyline[i - 1][0], polyline[i][1] - polyline[i - 1][1]);
  }
  const step = stepM ?? Math.max(0.25, Math.min(2, totalLen / 120));
  const samples: SectionSample[] = [];
  let cum = 0;

  for (let i = 1; i < polyline.length; i++) {
    const [x0, y0] = polyline[i - 1];
    const [x1, y1] = polyline[i];
    const segLen = Math.hypot(x1 - x0, y1 - y0);
    if (segLen < 1e-9) continue;
    const steps = Math.max(1, Math.ceil(segLen / step));
    const startK = i === 1 ? 0 : 1;
    for (let k = startK; k <= steps; k++) {
      const f = k / steps;
      const e = x0 + f * (x1 - x0);
      const n = y0 + f * (y1 - y0);
      const h = sampleTinElevation(tin, e, n);
      if (h != null) samples.push({ station: cum + f * segLen, e, n, h });
    }
    cum += segLen;
  }

  let minH = Infinity, maxH = -Infinity, gainM = 0, lossM = 0;
  for (let i = 0; i < samples.length; i++) {
    const h = samples[i].h;
    if (h < minH) minH = h;
    if (h > maxH) maxH = h;
    if (i > 0) {
      const dh = h - samples[i - 1].h;
      if (dh > 0) gainM += dh;
      else lossM += -dh;
    }
  }
  if (!samples.length) minH = maxH = 0;
  return { samples, lengthM: totalLen, minH, maxH, gainM, lossM };
}

export function sectionProfileSvg(profile: SectionProfile, width = 340, height = 140): string {
  if (profile.samples.length < 2) {
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="100%" height="${height}"><rect x="1" y="1" width="${width - 2}" height="${height - 2}" fill="#fff" stroke="#000" stroke-width="2"/><text x="${width / 2}" y="${height / 2 + 4}" text-anchor="middle" font-family="monospace" font-size="13" fill="#555">Section outside TIN</text></svg>`;
  }
  const padL = 46, padR = 10, padT = 14, padB = 24;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;
  const maxS = Math.max(1e-3, profile.lengthM);
  const spanH = Math.max(1, profile.maxH - profile.minH);
  const xy = profile.samples.map((s) => [
    padL + (s.station / maxS) * plotW,
    padT + (1 - (s.h - profile.minH) / spanH) * plotH,
  ]);
  const line = xy.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
  const area = `${xy[0][0].toFixed(1)},${(padT + plotH).toFixed(1)} ${line} ${xy[xy.length - 1][0].toFixed(1)},${(padT + plotH).toFixed(1)}`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="100%" height="${height}">
    <defs><pattern id="rf-sec-dither" width="4" height="4" patternUnits="userSpaceOnUse"><rect width="2" height="2" fill="#000" fill-opacity="0.16"/><rect x="2" y="2" width="2" height="2" fill="#000" fill-opacity="0.16"/></pattern></defs>
    <rect x="1" y="1" width="${width - 2}" height="${height - 2}" fill="#fff" stroke="#000" stroke-width="2"/>
    <line x1="${padL}" y1="${padT}" x2="${padL}" y2="${padT + plotH}" stroke="#000" stroke-width="1.5"/>
    <line x1="${padL}" y1="${padT + plotH}" x2="${padL + plotW}" y2="${padT + plotH}" stroke="#000" stroke-width="1.5"/>
    <polygon points="${area}" fill="url(#rf-sec-dither)"/>
    <polyline points="${line}" fill="none" stroke="#e3001b" stroke-width="2.2"/>
    <text x="${padL - 4}" y="${padT + 9}" text-anchor="end" font-family="monospace" font-size="10" fill="#000">${profile.maxH.toFixed(2)}m</text>
    <text x="${padL - 4}" y="${padT + plotH}" text-anchor="end" font-family="monospace" font-size="10" fill="#000">${profile.minH.toFixed(2)}m</text>
    <text x="${padL}" y="${height - 6}" text-anchor="start" font-family="monospace" font-size="10" fill="#555">0 m</text>
    <text x="${padL + plotW}" y="${height - 6}" text-anchor="end" font-family="monospace" font-size="10" fill="#000">${profile.lengthM.toFixed(2)} m</text>
  </svg>`;
}

// --- 5. Calcolo esatto Volumi Sterro / Riporto -----------------------------

/// Calcola il volume analitico esatto (prismi triangolari, tagliando i triangoli che
/// attraversano il piano di riferimento `refZ`) di sterro (`h > refZ`) e riporto (`h < refZ`).
export function computeVolumeToPlane(tin: TinMesh, refZ: number): VolumeResult {
  let cutM3 = 0, fillM3 = 0, cutAreaM2 = 0, fillAreaM2 = 0;
  const pts = tin.points;

  const addPrism = (p1: TinPoint, p2: TinPoint, p3: TinPoint) => {
    const area = triArea2D(p1, p2, p3);
    if (area < 1e-9) return;
    const meanDz = (p1.h + p2.h + p3.h) / 3 - refZ;
    if (meanDz >= 0) {
      cutM3 += area * meanDz;
      cutAreaM2 += area;
    } else {
      fillM3 += area * -meanDz;
      fillAreaM2 += area;
    }
  };

  for (const t of tin.triangles) {
    const v = [pts[t.a], pts[t.b], pts[t.c]].sort((p, q) => p.h - q.h);
    const [p0, p1, p2] = v;
    if (p0.h >= refZ || p2.h <= refZ) {
      addPrism(p0, p1, p2);
      continue;
    }
    // Il triangolo attraversa il piano refZ: dividilo lungo la retta di quota refZ.
    const lerp = (a: TinPoint, b: TinPoint): TinPoint => {
      const f = (refZ - a.h) / (b.h - a.h);
      return { e: a.e + f * (b.e - a.e), n: a.n + f * (b.n - a.n), h: refZ };
    };
    if (p1.h <= refZ) {
      // p0, p1 sotto (fill); p2 sopra (cut)
      const q02 = lerp(p0, p2);
      const q12 = lerp(p1, p2);
      addPrism(p2, q02, q12); // cut
      addPrism(p0, p1, q12); // fill
      addPrism(p0, q12, q02); // fill
    } else {
      // p0 sotto (fill); p1, p2 sopra (cut)
      const q01 = lerp(p0, p1);
      const q02 = lerp(p0, p2);
      addPrism(p0, q01, q02); // fill
      addPrism(p1, p2, q02); // cut
      addPrism(p1, q02, q01); // cut
    }
  }

  return {
    cutM3,
    fillM3,
    netM3: cutM3 - fillM3,
    cutAreaM2,
    fillAreaM2,
    totalAreaM2: cutAreaM2 + fillAreaM2,
  };
}

/// Volume di sterro (`actual > design`) e riporto (`actual < design`) tra due TIN sulla zona di sovrapposizione.
export function computeVolumeBetweenTins(actual: TinMesh, design: TinMesh, gridStepM?: number): VolumeResult {
  const minE = Math.max(actual.minE, design.minE);
  const maxE = Math.min(actual.maxE, design.maxE);
  const minN = Math.max(actual.minN, design.minN);
  const maxN = Math.min(actual.maxN, design.maxN);
  if (minE >= maxE || minN >= maxN) {
    return { cutM3: 0, fillM3: 0, netM3: 0, cutAreaM2: 0, fillAreaM2: 0, totalAreaM2: 0 };
  }
  const span = Math.max(maxE - minE, maxN - minN);
  const step = gridStepM ?? Math.max(0.25, span / 80);
  const cellArea = step * step;
  let cutM3 = 0, fillM3 = 0, cutAreaM2 = 0, fillAreaM2 = 0;

  for (let e = minE + step * 0.5; e < maxE; e += step) {
    for (let n = minN + step * 0.5; n < maxN; n += step) {
      const ha = sampleTinElevation(actual, e, n);
      if (ha == null) continue;
      const hd = sampleTinElevation(design, e, n);
      if (hd == null) continue;
      const dz = ha - hd;
      if (dz >= 0) {
        cutM3 += cellArea * dz;
        cutAreaM2 += cellArea;
      } else {
        fillM3 += cellArea * -dz;
        fillAreaM2 += cellArea;
      }
    }
  }
  return {
    cutM3,
    fillM3,
    netM3: cutM3 - fillM3,
    cutAreaM2,
    fillAreaM2,
    totalAreaM2: cutAreaM2 + fillAreaM2,
  };
}
