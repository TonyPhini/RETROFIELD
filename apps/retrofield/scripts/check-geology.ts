// Controlla src/geology.ts: giacitura dall'orientamento del telefono, proiezione equiareale,
// ciclografiche, media di Fisher.
//   node scripts/check-geology.ts

import assert from 'node:assert/strict';

import { equalArea, fisherMean, formatPlane, greatCircle, planeFromNormal, planeFromOrientation, poleOf, strikeOf } from '../src/geology.ts';

const near = (a: number, b: number, tol = 1e-6, what = '') => assert.ok(Math.abs(a - b) <= tol, `${what} ${a} ≠ ${b}`);
const nearAz = (a: number, b: number, tol = 1e-6, what = '') => near(((a - b + 540) % 360) - 180, 0, tol, what);

// Telefono in piano: inclinazione 0.
near(planeFromOrientation(0, 0, 0).dip, 0);
// Lato alto sollevato di 30° guardando a nord: il piano scende verso sud.
let p = planeFromOrientation(0, 30, 0);
near(p.dip, 30, 1e-9, 'dip');
nearAz(p.dipDir, 180, 1e-9, 'dipDir');
// Stesso gesto con il telefono girato verso est (α = 270, bussola 90°): scende verso ovest.
p = planeFromOrientation(270, 30, 0);
near(p.dip, 30, 1e-9);
nearAz(p.dipDir, 270, 1e-9);
// γ = 40: il piano scende verso est (lato sinistro sollevato).
p = planeFromOrientation(0, 0, 40);
near(p.dip, 40, 1e-9);
nearAz(p.dipDir, 90, 1e-9, 'gamma 40');
// Schermo verso il basso (telefono sotto una volta): stessa giacitura del piano.
const q = planeFromNormal([0, -0.5, -Math.sqrt(3) / 2]);
const r = planeFromNormal([0, 0.5, Math.sqrt(3) / 2]);
near(q.dip, r.dip);
nearAz(q.dipDir, r.dipDir);
// Combinazione: β e γ insieme danno un'inclinazione coerente con la normale.
p = planeFromOrientation(123, 20, -35);
const n = Math.cos(20 * (Math.PI / 180)) * Math.cos(-35 * (Math.PI / 180));
near(Math.cos(p.dip * (Math.PI / 180)), Math.abs(n), 1e-9, 'cos dip');

// Direzione e polo
assert.equal(strikeOf({ dipDir: 45, dip: 30 }), 315);
assert.deepEqual(poleOf({ dipDir: 45, dip: 30 }), { trend: 225, plunge: 60 });
assert.equal(formatPlane({ dipDir: 5.4, dip: 7.6 }), '005/08');

// Proiezione equiareale: verticale al centro, orizzontale sul cerchio.
near(Math.hypot(...equalArea(0, 90)), 0);
near(Math.hypot(...equalArea(77, 0)), 1);
const [ex, ey] = equalArea(90, 0);
near(ex, 1);
near(ey, 0);

// Ciclografica: estremi sul cerchio lungo la direzione, punto più interno sull'immersione.
const gc = greatCircle({ dipDir: 90, dip: 30 });
near(Math.hypot(...gc[0]), 1, 1e-9);
near(Math.hypot(...gc[gc.length - 1]), 1, 1e-9);
const mid = gc[(gc.length - 1) / 2];
const [mx, my] = equalArea(90, 30);
near(mid[0], mx, 1e-9);
near(mid[1], my, 1e-9);
// Piano orizzontale = cerchio primitivo; piano verticale = diametro.
for (const pt of greatCircle({ dipDir: 10, dip: 0 }, 12)) near(Math.hypot(...pt), 1, 1e-9);
for (const [x, y] of greatCircle({ dipDir: 90, dip: 90 }, 12)) near(x, 0, 1e-9);

// Media di Fisher
let m = fisherMean([{ dipDir: 40, dip: 30 }, { dipDir: 50, dip: 30 }, { dipDir: 45, dip: 25 }, { dipDir: 45, dip: 35 }])!;
nearAz(m.plane.dipDir, 45, 0.5, 'mean dipDir');
near(m.plane.dip, 30, 0.5, 'mean dip');
assert.ok(m.k! > 50 && m.a95! > 0 && m.a95! < 15, `k ${m.k} a95 ${m.a95}`);
// Piani quasi verticali che immergono da parti opposte: il polo medio non si annulla.
m = fisherMean([{ dipDir: 90, dip: 88 }, { dipDir: 270, dip: 88 }])!;
near(m.plane.dip, 90, 2.5, 'vertical mean');
assert.equal(fisherMean([]), null);

console.log('geology: ok');

// Dove guarda la fotocamera: telefono in piedi, coricato e piatto come una bussola.
{
  const { cameraHeading } = await import('../src/geology.ts');
  const is = (a: number, b: number, what: string) => assert.ok(Math.abs(((a - b + 540) % 360) - 180) < 1e-6, `${what}: ${a} ≠ ${b}`);
  is(cameraHeading(0, 90, 0), 0, 'upright, north');
  is(cameraHeading(270, 90, 0), 90, 'upright, east');
  is(cameraHeading(270, 60, 0), 90, 'tilted down, east');
  is(cameraHeading(0, 0, -90), 90, 'on its side, east');
  is(cameraHeading(270, 5, 0), 90, 'flat, top to the east');
  console.log('camera heading: ok');
}
