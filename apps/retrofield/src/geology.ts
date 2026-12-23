// Geologia strutturale senza interfaccia: giacitura (immersione/inclinazione) dall'orientamento
// del telefono, proiezione equiareale (Schmidt, emisfero inferiore), media di Fisher dei poli.
// Verificato da scripts/check-geology.ts.
//
// Convenzioni: angoli in gradi; immersione (dip direction) da nord in senso orario, 0–360;
// inclinazione (dip) 0–90. Sistema terrestre: x = est, y = nord, z = alto.

export interface Plane {
  dipDir: number;
  dip: number;
}

type V3 = [number, number, number];

const rad = Math.PI / 180;
const deg = 180 / Math.PI;
const norm360 = (a: number) => ((a % 360) + 360) % 360;

/// Normale dello schermo nel sistema terrestre, da DeviceOrientationEvent (W3C: R = Rz(α)·Rx(β)·Ry(γ),
/// con α = 0 quando il lato alto del telefono guarda a nord, α che cresce in senso antiorario).
export function screenNormal(alpha: number, beta: number, gamma: number): V3 {
  const [a, b, g] = [alpha * rad, beta * rad, gamma * rad];
  const [cA, sA, cB, sB, cG, sG] = [Math.cos(a), Math.sin(a), Math.cos(b), Math.sin(b), Math.cos(g), Math.sin(g)];
  return [cG * sA * sB + cA * sG, sA * sG - cA * cG * sB, cB * cG];
}

/// Dove guarda il telefono, dal nord in senso orario: la direzione della fotocamera sul retro o, se
/// il telefono è tenuto piatto come una bussola, quella del suo lato alto.
export function cameraHeading(alpha: number, beta: number, gamma: number): number {
  const [x, y] = screenNormal(alpha, beta, gamma);
  return Math.hypot(x, y) > 0.35 ? norm360(Math.atan2(-x, -y) * deg) : norm360(-alpha);
}

/// Giacitura del piano su cui è appoggiato il telefono (dorso o schermo sul piano).
export function planeFromNormal(n: V3): Plane {
  let [x, y, z] = n;
  const len = Math.hypot(x, y, z) || 1;
  [x, y, z] = [x / len, y / len, z / len];
  // Normale verso l'alto: la sua parte orizzontale punta verso l'immersione.
  if (z < 0) [x, y, z] = [-x, -y, -z];
  const dip = Math.acos(Math.min(1, z)) * deg;
  const dipDir = Math.hypot(x, y) < 1e-9 ? 0 : norm360(Math.atan2(x, y) * deg);
  return { dipDir, dip };
}

export const planeFromOrientation = (alpha: number, beta: number, gamma: number): Plane => planeFromNormal(screenNormal(alpha, beta, gamma));

/// Direzione (strike) secondo la regola della mano destra: immersione − 90°.
export const strikeOf = (p: Plane) => norm360(p.dipDir - 90);

/// Polo del piano come linea (verso, immersione della linea): verso il basso, opposto all'immersione.
export const poleOf = (p: Plane) => ({ trend: norm360(p.dipDir + 180), plunge: 90 - p.dip });

/// Vettore di una linea (verso il basso) da direzione e immersione.
export function lineVector(trend: number, plunge: number): V3 {
  const [t, p] = [trend * rad, plunge * rad];
  return [Math.sin(t) * Math.cos(p), Math.cos(t) * Math.cos(p), -Math.sin(p)];
}

export function vectorToLine(v: V3): { trend: number; plunge: number } {
  let [x, y, z] = v;
  if (z > 0) [x, y, z] = [-x, -y, -z];
  const len = Math.hypot(x, y, z) || 1;
  return { trend: norm360(Math.atan2(x, y) * deg), plunge: Math.asin(Math.min(1, -z / len)) * deg };
}

/// Proiezione equiareale, emisfero inferiore, cerchio di raggio 1: x verso est, y verso nord.
export function equalArea(trend: number, plunge: number): [number, number] {
  const r = Math.SQRT2 * Math.sin(((90 - plunge) / 2) * rad);
  return [r * Math.sin(trend * rad), r * Math.cos(trend * rad)];
}

/// Ciclografica del piano (punti della proiezione, da un estremo all'altro della direzione).
export function greatCircle(p: Plane, steps = 90): [number, number][] {
  const s = lineVector(strikeOf(p), 0);
  const d = lineVector(p.dipDir, p.dip);
  const out: [number, number][] = [];
  for (let i = 0; i <= steps; i++) {
    const t = (Math.PI * i) / steps;
    const v: V3 = [Math.cos(t) * s[0] + Math.sin(t) * d[0], Math.cos(t) * s[1] + Math.sin(t) * d[1], Math.cos(t) * s[2] + Math.sin(t) * d[2]];
    const l = vectorToLine(v);
    out.push(equalArea(l.trend, l.plunge));
  }
  return out;
}

/// Media di Fisher dei poli: piano medio, k (concentrazione), α95 (cono di confidenza al 95%).
export function fisherMean(planes: Plane[]): { plane: Plane; k: number | null; a95: number | null; R: number } | null {
  if (!planes.length) return null;
  // I poli sono assi (v e −v sono lo stesso polo): prima di sommare si girano tutti dalla
  // parte del riferimento, che si rifà una volta con la prima media (piani quasi verticali).
  const vs = planes.map((p) => {
    const pole = poleOf(p);
    return lineVector(pole.trend, pole.plunge);
  });
  let ref: V3 = vs[0];
  let sx = 0,
    sy = 0,
    sz = 0;
  for (let pass = 0; pass < 2; pass++) {
    sx = sy = sz = 0;
    for (const [x, y, z] of vs) {
      const s = x * ref[0] + y * ref[1] + z * ref[2] < 0 ? -1 : 1;
      sx += s * x;
      sy += s * y;
      sz += s * z;
    }
    ref = [sx, sy, sz];
  }
  const N = planes.length;
  const R = Math.hypot(sx, sy, sz);
  const mean = vectorToLine([sx, sy, sz]);
  // Dal polo medio al piano: il polo ha verso = immersione + 180, immersione della linea = 90 − inclinazione.
  const plane: Plane = { dipDir: norm360(mean.trend + 180), dip: 90 - mean.plunge };
  if (N < 2 || N - R < 1e-12) return { plane, k: null, a95: null, R };
  const k = (N - 1) / (N - R);
  const c = 1 - ((N - R) / R) * (Math.pow(1 / 0.05, 1 / (N - 1)) - 1);
  const a95 = c >= -1 && c <= 1 ? Math.acos(c) * deg : null;
  return { plane, k, a95, R };
}

/// «045/30»: immersione a tre cifre, inclinazione a due.
export const formatPlane = (p: Plane) => `${String(Math.round(p.dipDir) % 360).padStart(3, '0')}/${String(Math.round(p.dip)).padStart(2, '0')}`;
