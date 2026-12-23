// Verifica src/rebase.ts: numeri nuovi dopo una sincronizzazione, stessi oggetti in mano alle schede.
//   node scripts/check-rebase.ts

import assert from 'node:assert/strict';

import { adopt, renumber, renumbering } from '../src/rebase.ts';

const f = (id: number, name: string) => ({ id, geometry: null, attrs: [{ Text: name }] });
const layer = (id: number, name: string, ...features: ReturnType<typeof f>[]) => ({
  id,
  name,
  dataset: { name, geometry_type: 'Point', fields: [{ name: 'name', ty: 'Text' }], features },
});
const project = (...layers: ReturnType<typeof layer>[]): any => ({ format: 1, name: 'P', maps: [{ name: 'M', layers, next_layer_id: 9 }] });
const show = (p: any) => p.maps[0].layers.map((l: any) => `${l.id} ${l.name}: ${l.dataset.features.map((x: any) => `${x.id}=${x.attrs[0].Text}`).join(' ')}`);

// Inviati M1 e M2 (6 e 7): il collega aveva già preso il 6 e il 7. Intanto si è misurato M3 (8) e
// si è aggiunto un punto in un layer nuovo, che ha cambiato numero anche lui (3 → 4).
const sent = project(layer(1, 'Punti', f(5, 'B'), f(6, 'M1'), f(7, 'M2')), layer(3, 'Tombe', f(1, 'T1')), layer(2, 'Altro', f(1, 'x')));
const r = {
  renumbered: [
    { map: 0, layer: 1, old_id: 6, new_id: 8 },
    { map: 0, layer: 1, old_id: 7, new_id: 9 },
  ],
  renumbered_layers: [{ map: 0, old_id: 3, new_id: 4 }],
};
const now = structuredClone(sent);
now.maps[0].layers[0].dataset.features.push(f(8, 'M3'), f(9, 'M4'));
now.maps[0].layers[1].dataset.features.push(f(2, 'T2'));
now.maps[0].layers[2].dataset.features.push(f(2, 'y'));

assert.deepEqual(show(renumber(sent, r)), ['1 Punti: 5=B 8=M1 9=M2', '4 Tombe: 1=T1', '2 Altro: 1=x']);
const local = renumber(now, r, sent);
// M3 e M4 prendono numeri liberi e restano dopo M1 e M2; dove non è cambiato niente i numeri restano.
assert.deepEqual(show(local), ['1 Punti: 5=B 8=M1 9=M2 10=M3 11=M4', '4 Tombe: 1=T1 2=T2', '2 Altro: 1=x 2=y']);
assert.deepEqual(show(now)[0], '1 Punti: 5=B 6=M1 7=M2 8=M3 9=M4', 'the original is not touched');
// Un punto cancellato dopo l'invio non torna.
const gone = structuredClone(sent);
gone.maps[0].layers[0].dataset.features.splice(1, 1);
assert.deepEqual(show(renumber(gone, r, sent))[0], '1 Punti: 5=B 9=M2');

const ids = renumbering(r);
assert.equal(ids.feature(0, 1, 6), 8);
assert.equal(ids.feature(0, 3, 1), 1);
assert.equal(ids.layer(0, 3), 4);

// Una scheda aperta su M1 tiene il layer e l'elemento: dopo la sincronizzazione sono ancora quelli
// del progetto, con il numero e i valori nuovi.
const mine = structuredClone(sent);
const heldLayer = mine.maps[0].layers[0];
const held = heldLayer.dataset.features[1];
const answer = project(layer(1, 'Punti', f(5, 'B modificato'), f(6, 'C1'), f(7, 'C2'), f(8, 'M1'), f(9, 'M2')), layer(4, 'Tombe', f(1, 'T1')), layer(2, 'Altro', f(1, 'x')), layer(3, 'Sondaggi', f(1, 'S1')));
const after = adopt(mine, structuredClone(answer), r);
assert.deepEqual(after, answer, 'the content is the one of the server');
assert.equal(after.maps[0].layers[0], heldLayer);
assert.equal(after.maps[0].layers[0].dataset.features[3], held);
held.attrs = [{ Text: 'scritto nella scheda' }];
heldLayer.dataset.features.push(f(10, 'nuovo'));
assert.match(show(after)[0], /8=scritto nella scheda .*10=nuovo/);

// Se nessun numero è cambiato la ricevuta non ne parla: il progetto resta com'è.
assert.deepEqual(renumber(sent, {}), sent);
assert.deepEqual(adopt(structuredClone(sent), structuredClone(sent), {}), sent);
console.log('rebase: ok');
