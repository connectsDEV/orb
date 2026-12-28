import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
 import { available, contextFor, discard, exampleDigest, prove, rules, seal, sha256 } from './proof.mjs';
import { verifyLocal, verifyProof } from './verify.mjs';

const bytes = readFileSync(new URL('./evidence/local.json', import.meta.url));
const sample = JSON.parse(bytes);
const context = contextFor(sample);

test('the public example verifies without Go, but only in its original meeting', async () => {
   assert.equal(await verifyLocal(bytes, exampleDigest, context), context);
  await assert.rejects(verifyLocal(bytes, '0'.repeat(64)), /digest/);
  await assert.rejects(verifyLocal(bytes, sha256(bytes), '0'.repeat(64)), /context/);
  const changed = { ...sample, roomId: 'a'.repeat(32) };
  await assert.rejects(verifyProof(changed), /context/);
  const privateData = Buffer.from(JSON.stringify({ ...sample, votes: [] }));
  await assert.rejects(verifyLocal(privateData, sha256(privateData)), /fields/);
});

test('changing a locked input or claimed outcome fails independently of the file digest', async () => {
  for (const index of [2, 9]) {
    const other = structuredClone(sample);
    other.publicSignals[index] = other.publicSignals[index] === '0' ? '1' : '0';
    const data = Buffer.from(JSON.stringify(other));
    await assert.rejects(verifyLocal(data, sha256(data)), /Invalid verdict proof/);
  }
  const other = structuredClone(sample);
  other.proof.pi_c = other.proof.pi_a;
  await assert.rejects(verifyProof(other), /Invalid verdict proof/);
  other.publicSignals[2] = '00';
  await assert.rejects(verifyProof(other), /Malformed/);
});

const game = { gameId: 'council', roomId: '1234567890abcdef1234567890abcdef', meetingId: '1', rules,
  networkPassphrase: 'local', contractId: 'local', format: 'bagle/verdict/v1' };
const points = { 1: 2, 2: 0, 3: 2, 5: 2, 6: 0, 7: 0 };
test('live Go pipe binds six openings to the final vote and consumes a witness exactly once', { skip: !available() }, async () => {
  const lock = await seal({ ...game, points });
  const result = await prove({ handle: lock.handle, finalChoice: 2, outcome: 2 });
  assert.deepEqual([2, 3, 4, 6, 7, 8].map(i => result.publicSignals[i]), lock.commitments);
  assert.equal(await verifyProof({ ...game, ...result }), lock.context);
  await assert.rejects(prove({ handle: lock.handle, finalChoice: 0, outcome: 0 }), /already used/);
  const next = await seal({ ...game, points });
  assert.notEqual(next.commitments[0], lock.commitments[0]);
  await discard(next.handle);
  await assert.rejects(prove({ handle: next.handle, finalChoice: 2, outcome: 2 }), /expired/);
  const conflict = await seal({ ...game, points });
  await assert.rejects(prove({ handle: conflict.handle, finalChoice: 0, outcome: 2 }), /unavailable/);
  await assert.rejects(prove({ handle: conflict.handle, finalChoice: 2, outcome: 2 }), /expired/);
});
