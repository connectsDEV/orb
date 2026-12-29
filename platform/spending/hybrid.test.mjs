import assert from 'node:assert/strict';
import { createPublicKey, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const vectors = JSON.parse(readFileSync(new URL('../../contracts/policy/src/fips204-sigver.json', import.meta.url), 'utf8'));

test('Node verifies the published NIST FIPS 204 pure ML-DSA-65 acceptance and rejection cases', () => {
  for (const { tcId, pk, message, context, signature, testPassed } of vectors.tests) {
    const key = createPublicKey({ key: Buffer.from(pk, 'hex'), format: 'raw-public', asymmetricKeyType: 'ml-dsa-65' });
    assert.equal(verify(null, Buffer.from(message, 'hex'), { key, context: Buffer.from(context, 'hex') },
      Buffer.from(signature, 'hex')), testPassed, `NIST case ${tcId}`);
  }
});
