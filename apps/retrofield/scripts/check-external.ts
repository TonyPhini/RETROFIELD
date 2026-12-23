// Controlla src/external.ts: le posizioni di un ricevitore esterno viste dal telefono.
//   node scripts/check-external.ts

import assert from 'node:assert/strict';

import { externalFix, looksExternal, type PhonePosition } from '../src/external.ts';
import { Occupation, oneEpochProblem, problems, RULES, sigmaH } from '../src/gnss_rules.ts';

const [detail, finds, any] = RULES;
const N = 48.92;
const at = Date.UTC(2026, 11, 23, 14, 3, 5, 200);
const p: PhonePosition = { lat: 42.2486, lon: 11.7711, accuracy: 0.014, altitude: 251.08, altitudeAccuracy: 0.021, ellipsoidal: 300, timestamp: at };

// Il telefono da solo non dichiara mai meno di un metro.
assert.ok(looksExternal(0.014) && looksExternal(0.6));
for (const a of [1, 3.2, 65, 0, -1, NaN]) assert.ok(!looksExternal(a), String(a));

const f = externalFix(p, true, N);
assert.equal(f.solution, 'external');
assert.ok(Math.abs(sigmaH(f)! - 0.014) < 1e-12, 'the declared accuracy is σH, not rounded');
assert.deepEqual([f.h_msl, f.h_ell, f.sigma_alt, f.satellites, f.pdop], [251.08, 300, 0.021, null, null]);
assert.deepEqual(f.date, [2026, 12, 23]);
assert.ok(Math.abs(f.time - (14 * 3600 + 3 * 60 + 5.2)) < 1e-6);

// Quota ellissoidica che non torna col geoide (0, o uguale a quella sul mare): non si usa.
for (const e of [0, 251.08, null, undefined]) assert.equal(externalFix({ ...p, ellipsoidal: e }, true, N).h_ell, null, String(e));
assert.equal(externalFix(p, true, null).h_ell, null);
// Android: la quota del telefono è ellissoidica.
assert.deepEqual([externalFix({ ...p, altitude: 300 }, false, N).h_ell, externalFix({ ...p, altitude: 300 }, false, N).h_msl], [300, null]);
// Quota assente, non valida o zero esatto.
for (const x of [{ altitude: null }, { altitudeAccuracy: -1 }, { altitude: 0 }]) {
  const g = externalFix({ ...p, ...x }, true, N);
  assert.deepEqual([g.h_ell, g.h_msl, g.sigma_alt], [null, null, null], JSON.stringify(x));
}

// Regole: al centimetro passa dove basta il float; dove serve il fix no, perché non si sa.
assert.equal(oneEpochProblem(finds, f), null);
assert.match(problems(detail, f)[0], /does not say if the solution is fix/);
assert.match(problems(finds, externalFix({ ...p, accuracy: 2.4 }, true, N))[0], /σH 2\.40 m \(max 10\.0 cm\)/);
assert.deepEqual(problems(any, externalFix({ ...p, accuracy: 2.4 }, true, N)), []);
const avg = new Occupation(finds).push(f)!;
assert.deepEqual([avg.solution, avg.satellites, avg.pdop], ['external', null, null]);

console.log('external receiver: accuracy, heights, rules OK');
