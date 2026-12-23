// Controlla src/gnss_rules.ts: quando un'epoca o una media vanno rifiutate.
//   node scripts/check-gnss-rules.ts

import assert from 'node:assert/strict';

import { isLocalAddress } from '../src/localnet.ts';
import { average, Occupation, oneEpochProblem, problems, RULES, type Fix } from '../src/gnss_rules.ts';

const [detail, finds, any] = RULES;
const good: Fix = {
  time: 0, lat: 42.2486, lon: 11.7711, h_ell: 300, h_msl: 251.08, solution: 'fix', satellites: 18, hdop: 0.7, pdop: 1.4,
  sigma_lat: 0.006, sigma_lon: 0.006, sigma_alt: 0.012, age: 1, station: '0001',
};
const with_ = (x: Partial<Fix>): Fix => ({ ...good, ...x });
const north = (m: number, up = 0) => with_({ lat: good.lat + m / 110574, h_ell: 300 + up });

assert.deepEqual(problems(detail, good), []);
assert.match(problems(detail, with_({ solution: 'float' }))[0], /solution float/);
assert.match(problems(detail, with_({ sigma_lat: null }))[0], /GST/);
assert.match(problems(detail, with_({ sigma_alt: null }))[0], /vertical/);

// correzioni vecchie
assert.match(problems(detail, with_({ age: 600 }))[0], /600 s old \(max 10 s\)/);
assert.deepEqual(problems(detail, with_({ age: 10 })), []);
assert.deepEqual(problems(finds, with_({ age: 25 })), []);
assert.equal(problems(finds, with_({ age: 31 })).length, 1);
assert.deepEqual(problems(any, with_({ age: 600, solution: 'single' })), []);
assert.deepEqual(problems(detail, with_({ age: null })), [], 'an age the receiver does not send is not refused');

// geometria sconosciuta: vale l'HDOP, senza nessuno dei due si rifiuta
assert.deepEqual(problems(detail, with_({ pdop: null })), []);
assert.match(problems(detail, with_({ pdop: null, hdop: 5 }))[0], /HDOP 5\.0/);
assert.match(problems(detail, with_({ pdop: null, hdop: null }))[0], /GSA/);

// una posizione presa al volo non basta a una regola che media
assert.match(oneEpochProblem(detail, good)!, /5 epochs/);
assert.equal(oneEpochProblem(finds, good), null);
assert.match(oneEpochProblem(finds, with_({ solution: 'single' }))!, /solution single/);

const measure = (list: Fix[]) => {
  const occ = new Occupation(detail);
  const out = list.map((f) => occ.push(f));
  return { occ, out, last: out[out.length - 1] };
};
// un'epoca su cinque fuori di 1 m: il punto non esce, il motivo si legge, il giro dopo è giusto
{
  const { occ, out } = measure([0, 0, 1, 0, 0].map((d) => north(d)));
  assert.ok(out.every((a) => a === null));
  assert.match(occ.lastProblems[0], /epochs 40\.0 cm apart/);
  let avg = null;
  for (const d of [0.002, -0.002, 0, 0.001, -0.001]) avg = occ.push(north(d));
  assert.ok(avg && Math.abs(avg.lat - good.lat) * 110574 < 0.001);
  assert.equal(occ.lastProblems.length, 0);
}
// l'errore più grande che può passare: spostamento della media sotto 1,1 cm
{
  let worst = 0;
  for (let d = 0; d < 1; d += 0.001) {
    const a = measure([0, 0, d, 0, 0].map((x) => north(x))).last;
    if (a) worst = Math.max(worst, (a.lat - good.lat) * 110574);
  }
  assert.ok(worst > 0.005 && worst < 0.011, `worst accepted shift ${worst}`);
}
// anche solo in quota (palina che affonda)
assert.equal(measure([0, 0, 0.2, 0, 0].map((u) => north(0, u))).last, null);
assert.equal(measure([north(0), north(0), with_({ solution: 'float' }), north(0), north(0)]).occ.good.length, 2);

const a = average([with_({ age: 1 }), with_({ age: 4 }), with_({ age: null })])!;
assert.equal(a.age, 4);
assert.ok(a.spreadH < 1e-6);

console.log('gnss rules: solution, age, PDOP, spread, one epoch OK');

// Permesso di Android 17: si chiede per il ricevitore Wi-Fi e il server in ufficio, non per i caster.
for (const h of ['192.168.4.1', 'http://192.168.1.10:8787', '10.0.2.2', '172.16.0.5', '172.31.1.1', '169.254.1.1', '100.100.94.8', 'mac.local', 'zenith', 'nas.fritz.box', 'fe80::1', 'http://[fd12:3456::1]:8787'])
  assert.ok(isLocalAddress(h), h);
for (const h of ['caster.centipede.fr', 'https://cloud.example.org/remote.php/dav', '8.8.8.8', '172.32.0.1', '100.128.0.1', 'localhost', '127.0.0.1', '2001:db8::1', 'http://[brutto', ''])
  assert.ok(!isLocalAddress(h), h);
console.log('local network addresses OK');
