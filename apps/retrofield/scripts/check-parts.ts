// Controlla src/parts.ts: i pezzi in Base64 di un file, rimessi insieme, sono il file.
//   node scripts/check-parts.ts

import assert from 'node:assert/strict';

import { base64Parts } from '../src/parts.ts';

const bytes = Uint8Array.from({ length: 200_003 }, (_, i) => (i * 7919) >> 3);
for (const size of [70_000, 200_003, 1 << 20]) {
  const got: Buffer[] = [];
  let length = 0;
  for await (const { offset, dataB64 } of base64Parts(new Blob([bytes]), size)) {
    assert.equal(offset, length);
    got.push(Buffer.from(dataB64, 'base64'));
    length += got.at(-1)!.length;
  }
  assert.equal(got.length, Math.ceil(bytes.length / size));
  assert.ok(Buffer.concat(got).equals(Buffer.from(bytes)));
}

console.log('parts: files sent in Base64 parts on Android OK');
