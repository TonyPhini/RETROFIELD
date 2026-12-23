// Controlla src/topo.ts: codici, linee automatiche, picchettamento, rototraslazione.
//   node scripts/check-topo.ts

import assert from 'node:assert/strict';

import {
  applyPose,
  buildLinework,
  invertPose,
  nextName,
  parseCode,
  poseFromRigid,
  rigid2d,
  stakeToLine,
  stakeToPoint,
  type CodeKind,
  type CodedPoint,
} from '../src/topo.ts';

const near = (a: number, b: number, tol = 1e-6, what = '') => assert.ok(Math.abs(a - b) <= tol, `${what} ${a} ≠ ${b}`);

// codici
assert.deepEqual(parseCode('MU1'), { code: 'MU', line: '1', ctrl: '' });
assert.deepEqual(parseCode(' mu 12 c '), { code: 'MU', line: '12', ctrl: 'C' });
assert.deepEqual(parseCode('QT'), { code: 'QT', line: '', ctrl: '' });
assert.deepEqual(parseCode('ED2 B'), { code: 'ED', line: '2', ctrl: 'B' });
assert.equal(parseCode('12'), null);
assert.equal(nextName(null), '1');
assert.equal(nextName('12'), '13');
assert.equal(nextName('P099'), 'P100');
assert.equal(nextName('A'), 'A1');

// linee automatiche
const kinds = new Map<string, CodeKind>([['MU', 'line'], ['ED', 'area'], ['QT', 'point']]);
let order = 0;
const pt = (code: string, line: string, ctrl: '' | 'B' | 'C' | 'E', x: number, y: number): CodedPoint => ({
  order: ++order,
  name: String(order),
  code,
  line,
  ctrl,
  xy: [x, y],
});
const pts = [
  pt('MU', '1', '', 0, 0),
  pt('QT', '', '', 5, 5), // punto isolato in mezzo
  pt('MU', '1', '', 10, 0),
  pt('ED', '1', '', 0, 10),
  pt('MU', '2', '', 0, 20), // un'altra linea dello stesso codice, intrecciata
  pt('ED', '1', '', 5, 10),
  pt('MU', '1', 'E', 20, 0),
  pt('MU', '1', '', 30, 0), // dopo E: linea nuova di un solo punto, scartata
  pt('ED', '1', '', 5, 15),
  pt('MU', '2', '', 10, 20),
  pt('MU', '2', 'B', 0, 30), // B: comincia una linea nuova
  pt('MU', '2', '', 10, 30),
  pt('RE', '3', 'C', 1, 1), // codice sconosciuto con numero: linea, ma un punto solo
];
const lines = buildLinework(pts, kinds);
const show = lines.map((l) => `${l.code}${l.line}:${l.names.join('-')}${l.closed ? '*' : ''}`);
assert.deepEqual(show.sort(), ['ED1:4-6-9*', 'MU1:1-3-7', 'MU2:11-12', 'MU2:5-10'].sort());
// Due rilevatori, tutti e due con «MU 1»: due muri, non uno che attraversa il sito.
const wall = (by: string, from: number, x: number) => [0, 5, 10].map((y, i) => ({ ...pt('MU', '1', '', x, y), order: from + i, name: `${by[0]}${i + 1}`, by }));
const walls = buildLinework([...wall('Anna', 101, 0), ...wall('Bruno', 104, 60), { ...pt('MU', '1', '', 0, 15), order: 107, name: 'A4', by: 'Anna' }], kinds);
assert.deepEqual(walls.map((l) => l.names.join('-')).sort(), ['A1-A2-A3-A4', 'B1-B2-B3']);

const ed = lines.find((l) => l.code === 'ED')!;
assert.deepEqual(ed.coords[0], ed.coords[ed.coords.length - 1]);

// picchettamento su punto
const s = stakeToPoint([100, 100], 50, [103, 104], 49.5);
near(s.distance, 5);
near(s.bearing, (Math.atan2(3, 4) * 180) / Math.PI);
near(s.dH!, -0.5);
near(stakeToPoint([0, 0], null, [-1, 0], null).bearing, 270);

// picchettamento su linea: L da (0,0) a (10,0) a (10,10)
const L: [number, number][] = [[0, 0], [10, 0], [10, 10]];
let r = stakeToLine([4, -2], L)!;
near(r.station, 4);
near(r.offset, 2, 1e-9, 'a destra'); // verso est, sud è a destra
r = stakeToLine([12, 5], L)!;
near(r.station, 15);
near(r.offset, 2, 1e-9, 'a destra del tratto verso nord');
r = stakeToLine([8, 5], L)!;
near(r.offset, -2, 1e-9, 'a sinistra');
r = stakeToLine([-3, 0], L)!;
assert.equal(r.beyond, 'start');
near(r.station, 0);
r = stakeToLine([10, 13], L)!;
assert.equal(r.beyond, 'end');
near(r.length, 20);

// rototraslazione: scansione ruotata di 7° (bussola sbagliata) e spostata di qualche metro
const truth = { rotation: 7, shiftE: 3.2, shiftN: -1.4, shiftUp: 0 };
const local: [number, number][] = [[0, 0], [12, 1], [5, 9], [-4, 6]];
const noise = [[0.004, -0.002], [-0.003, 0.001], [0.001, 0.003], [-0.002, -0.002]];
const pairs = local.map((p, i) => {
  const t = applyPose(truth, p[0], p[1]);
  return { from: p, to: [t[0] + noise[i][0], t[1] + noise[i][1]] as [number, number] };
});
const fit = rigid2d(pairs)!;
const pose = poseFromRigid(fit, 0);
near(pose.rotation, 7, 0.05, 'rotazione');
near(pose.shiftE, 3.2, 0.01, 'Est');
near(pose.shiftN, -1.4, 0.01, 'Nord');
assert.ok(fit.rms > 0 && fit.rms < 0.01, `rms ${fit.rms}`);
// la posa si inverte
const [e, n] = applyPose(pose, 3, 4);
const back = invertPose(pose, e, n);
near(back[0], 3, 1e-9);
near(back[1], 4, 1e-9);
// una coppia sola: solo traslazione
const one = rigid2d([{ from: [1, 1], to: [5, 6] }], 0)!;
near(one.tx, 4);
near(one.ty, 5);
near(one.theta, 0);

console.log('topo: codici, linee, picchettamento, rototraslazione OK');

// localizzazione (Helmert 4 parametri + quota)
{
  const { localize, applyLocalization } = await import('../src/topo.ts');
  // Trasformazione nota: rotazione 1,5°, scala 1,0004, spostamento; quota con piano inclinato.
  const th = (1.5 * Math.PI) / 180, s = 1.0004;
  const truth = (e: number, n: number, h: number): [number, number, number] => [
    s * (Math.cos(th) * e - Math.sin(th) * n) + 1000.25,
    s * (Math.sin(th) * e + Math.cos(th) * n) - 250.5,
    h + 0.35 + 0.001 * (e - 300000) - 0.002 * (n - 4600000),
  ];
  const meas: [number, number, number][] = [[300000, 4600000, 100], [300120, 4600010, 101], [300060, 4600090, 99.5], [299980, 4600060, 100.2]];
  const pairs = meas.map((m) => ({ from: m, to: truth(...m) }));
  const L = localize(pairs)!;
  assert.equal(L.model, 'similarity');
  assert.equal(L.vertical, 'plane');
  near(L.scale, s, 1e-9, 'scale');
  near(L.theta, th, 1e-9, 'rotation');
  near(L.rmsH, 0, 1e-6, 'rmsH');
  near(L.rmsV, 0, 1e-6, 'rmsV');
  // Un punto nuovo va dove lo porta la trasformazione vera.
  const [e, n, h] = applyLocalization(L, 300050, 4600040, 98);
  const t = truth(300050, 4600040, 98);
  near(e, t[0], 1e-5, 'E');
  near(n, t[1], 1e-5, 'N');
  near(h!, t[2], 1e-6, 'H');

  // Con un errore di 3 cm su un punto: lo scarto si vede su quel punto.
  const bad = pairs.map((p, i) => (i === 2 ? { from: p.from, to: [p.to[0] + 0.03, p.to[1], p.to[2]] as [number, number, number] } : p));
  const Lb = localize(bad)!;
  const worst = Lb.residuals.reduce((k, r, i, a) => (Math.hypot(r.de, r.dn) > Math.hypot(a[k].de, a[k].dn) ? i : k), 0);
  assert.equal(worst, 2, 'the wrong point has the largest residual');
  assert.ok(Lb.rmsH > 0.005, `rmsH ${Lb.rmsH}`);

  // Due punti: rotazione e spostamento senza scala; un punto: solo spostamento; quota senza dati.
  const L2 = localize(pairs.slice(0, 2).map((p) => ({ from: p.from, to: [p.to[0], p.to[1], null] as [number, number, number | null] })))!;
  assert.equal(L2.model, 'rigid');
  near(L2.scale, 1, 1e-12, 'rigid scale');
  assert.equal(L2.vertical, 'none');
  const L1 = localize([{ from: [10, 20, 5], to: [11, 19, 5.5] }])!;
  assert.equal(L1.model, 'translation');
  assert.deepEqual(applyLocalization(L1, 12, 22, 6).map((v) => Math.round(v! * 1e9) / 1e9), [13, 21, 6.5]);
  assert.equal(localize([]), null);

  // Due punti d'appoggio misurati nello stesso posto (lo stesso caposaldo sotto due nomi) o con
  // le stesse coordinate note: niente NaN, resta lo spostamento.
  for (const same of [
    [{ from: [10, 20, 5], to: [11, 19, 5.5] }, { from: [10, 20, 5], to: [15, 25, 5.5] }],
    [{ from: [10, 20, 5], to: [11, 19, 5.5] }, { from: [30, 40, 5], to: [11, 19, 5.5] }],
    [{ from: [10, 20, null], to: [11, 19, null] }, { from: [10.0004, 20, null], to: [11, 19, null] }, { from: [10, 20.0003, null], to: [11, 19.0001, null] }],
  ] as { from: [number, number, number | null]; to: [number, number, number | null] }[][]) {
    const Ld = localize(same)!;
    assert.equal(Ld.model, 'translation', 'degenerate geometry → translation');
    const out = applyLocalization(Ld, 12, 22, 6);
    assert.ok(out.slice(0, 2).every(Number.isFinite), `finite result ${out}`);
    near(Ld.scale, 1, 1e-12, 'degenerate scale');
  }

  // Punti d'appoggio quasi in fila su 100 m, quote note sbagliate di ±1 cm: a 23 m di lato la
  // quota resta entro pochi centimetri (col piano intero, fino a metri).
  for (const width of [0, 0.1, 1, 5]) {
    let worst = 0;
    for (const signs of [[1, -1, 1, -1], [1, 1, -1, -1], [-1, 1, 1, -1], [1, -1, -1, -1]]) {
      const row = [0, 33, 67, 100].map((x, i) => {
        const y = (i % 2 ? 1 : -1) * width;
        return { from: [x, y, 10] as [number, number, number], to: [x, y, 10.3 + 0.01 * signs[i]] as [number, number, number] };
      });
      const Lr = localize(row)!;
      assert.equal(Lr.vertical, 'line', `width ${width}`);
      worst = Math.max(worst, Math.abs(applyLocalization(Lr, 50, 23, 10)[2]! - 10.3));
    }
    assert.ok(worst < 0.03, `width ±${width} m: ${worst} m at 23 m`);
  }
  // La pendenza lungo la fila resta corretta, anche con la fila di traverso agli assi.
  const slope = [0, 50, 100].map((k) => ({ from: [k * 0.6, k * 0.8, 10] as [number, number, number], to: [k * 0.6, k * 0.8, 10 + 0.001 * k] as [number, number, number] }));
  const Ls = localize(slope)!;
  near(applyLocalization(Ls, 120, 160, 10)[2]!, 10.2, 1e-9, 'slope along the row');
  near(Ls.rmsV, 0, 1e-9, 'rmsV on a row');
  // Tutti nello stesso posto: solo spostamento.
  assert.equal(localize([0, 1, 2].map((i) => ({ from: [5, 5, 10], to: [5, 5, 10 + i * 0.01] })))!.vertical, 'shift');
  console.log('localization ok');
}
