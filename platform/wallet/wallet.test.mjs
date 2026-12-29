import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openCaptureStore, readInspectionScope } from './capture.mjs';
import { openWalletInspection } from './client.mjs';
import { checkCircuitArtifacts } from './policy.mjs';

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const bytes = (value) => Buffer.from(JSON.stringify(value));

// Structural policy vectors only. No valid Stellar identifiers, XDR, keys or claims of ledger activity.
const addressA = 'G' + 'A'.repeat(54) + 'B';
const addressB = 'G' + 'B'.repeat(55);
const point = 'ab'.repeat(64);
function documents() {
  const token = 'C' + 'C'.repeat(55);
  const registry = 'C' + 'D'.repeat(55);
  return {
    scope: {
      format: 'bagle-wallet-scope/1', fixture: 'storage-vector', review: 'scope-vector',
      sdkCommit: 'aad17069714713bcb36fa376d0f2a87743e8e2a7',
      protocolCommit: 'ddc327eb92d63709436da3a8455f641c2d5476c5',
      role: 'holder', holder: addressA,
      holders: [{ address: addressA, consent: 'consent-a' }, { address: addressB, consent: 'consent-b' }],
      token, auditor: { registry, id: 7, publicKey: point },
      fromLedger: 18, throughLedger: 20, expiresAt: Number.MAX_SAFE_INTEGER,
    },
    capture: {
      format: 'bagle-wallet-capture/1', fixture: 'storage-vector', token, registry,
      auditorId: 7, auditorPublicKey: point, fromLedger: 18, throughLedger: 20,
      accounts: [addressA, addressB].map((address) => ({
        address, auditorId: 7, spendingKey: point, viewingPublicKey: point,
        spendableBalance: point, receivingBalance: point,
      })),
      events: [],
    },
  };
}

function bind({ scope, capture }) {
  const captureBytes = bytes(capture);
  const scopeBytes = bytes({ ...scope, captureSha256: sha256(captureBytes) });
  return { scopeBytes, approvedScopeDigest: sha256(scopeBytes), captureBytes };
}

test('a capture or altered scope cannot grant its own inspection authority', async () => {
  const fixture = documents();
  const accepted = bind(fixture);
  fixture.scope.role = 'auditor';
  delete fixture.scope.holder;
  const substituted = bind(fixture);
  await assert.rejects(readInspectionScope(substituted.scopeBytes, accepted.approvedScopeDigest), /SHA-256 mismatch/);
  fixture.scope.holders[1].consent = fixture.scope.holders[0].consent;
  const sharedConsent = bind(fixture);
  await assert.rejects(readInspectionScope(sharedConsent.scopeBytes, sharedConsent.approvedScopeDigest), /separately consenting/);
  fixture.scope.holders[1].consent = 'consent-b';
  fixture.scope.holder = addressA;
  const compositeRole = bind(fixture);
  await assert.rejects(readInspectionScope(compositeRole.scopeBytes, compositeRole.approvedScopeDigest), /separate auditor/);
});

test('expired scope cannot open even if its exact bytes match the approved digest', async () => {
  const fixture = documents();
  fixture.scope.expiresAt = 1;
  const { scopeBytes, approvedScopeDigest } = bind(fixture);
  await assert.rejects(openCaptureStore({ scopeBytes, approvedScopeDigest }), /authority expired/);
});

test('reorders, replays and cross-token rows are refused even if their enclosing capture digest matches', async () => {
  const row = (index) => ({
    id: `0000000077309411329-${index}`, ledger: 18, type: 'contract', txHash: 'f'.repeat(64),
    topic: ['policy test', 'not XDR'], value: 'not XDR',
  });
  for (const [change, error] of [
    ['reorder', /canonical/], ['replay', /canonical/], ['other-token', /out-of-scope/], ['truncated-interval', /ledger interval/],
  ]) {
    const fixture = documents();
    fixture.capture.events = [row(0), row(1)].map((event) => ({ ...event, contractId: fixture.scope.token }));
    if (change === 'reorder') fixture.capture.events.reverse();
    if (change === 'replay') fixture.capture.events[1].id = fixture.capture.events[0].id;
    if (change === 'other-token') fixture.capture.events[1].contractId = fixture.scope.auditor.registry;
    if (change === 'truncated-interval') fixture.capture.throughLedger--;
    const { captureBytes, ...profile } = bind(fixture);
    const store = await openCaptureStore(profile);
    await assert.rejects(store.save(captureBytes), error, change);
  }
});

test('capture storage will not retain fields outside the public archive format', async () => {
  const fixture = documents();
  fixture.capture.accounts[0].unrecognizedField = 'not approved account data';
  const { captureBytes, ...profile } = bind(fixture);
  const store = await openCaptureStore(profile);
  await assert.rejects(store.save(captureBytes), /unknown, duplicate or incorrectly enrolled holder/);
});

test('native file-backed Web Storage survives restart, is scope-specific, and fails closed on tamper or deletion', () => {
  const work = mkdtempSync(join(tmpdir(), 'bagle-wallet-'));
  const fixture = documents();
  const holder = bind(fixture);
  fixture.scope.role = 'auditor';
  delete fixture.scope.holder;
  const auditor = bind(fixture);
  const run = (code, profile = holder) => {
    const data = {
      scopeBytes: profile.scopeBytes.toString('base64'), approvedScopeDigest: profile.approvedScopeDigest,
      captureBytes: profile.captureBytes.toString('base64'),
    };
    const result = spawnSync(process.execPath, [
      `--localstorage-file=${join(work, 'profile.sqlite')}`, '--input-type=module', '--eval', `
        import assert from 'node:assert/strict';
        import { openCaptureStore } from ${JSON.stringify(new URL('./capture.mjs', import.meta.url).href)};
        const input = ${JSON.stringify(data)};
        const storage = globalThis.localStorage;
        const scopeBytes = Buffer.from(input.scopeBytes, 'base64');
        const captureBytes = Buffer.from(input.captureBytes, 'base64');
        const store = await openCaptureStore({ scopeBytes, approvedScopeDigest: input.approvedScopeDigest, storage });
        ${code}
      `,
    ], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr || result.error?.message);
  };
  try {
    run('await store.save(captureBytes);');
    run('assert.equal((await store.restore()).text, captureBytes.toString());');
    run('await assert.rejects(store.restore(), /No approved capture saved/); await store.save(captureBytes);', auditor);
    for (const profile of [holder, auditor]) {
      run(`
        assert.equal((await store.restore()).text, captureBytes.toString());
        Date.now = () => Number.MAX_SAFE_INTEGER;
        await assert.rejects(store.restore(), /authority expired/);
        await assert.rejects(store.save(captureBytes), /authority expired/);
      `, profile);
    }
    run(`
      const approvedText = storage.getItem(store.scope.cacheKey);
      await assert.rejects(store.save(Buffer.from(approvedText + ' ')), /SHA-256 mismatch/);
      assert.equal((await store.restore()).text, approvedText);
      storage.setItem(store.scope.cacheKey, approvedText + ' ');
      await assert.rejects(store.restore(), /SHA-256 mismatch/);
      store.forget();
    `);
    run('await assert.rejects(store.restore(), /No approved capture saved/);');
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('substituted SDK versions and local bytes never activate the wallet', async () => {
  await assert.rejects(openWalletInspection({ sdk: { VERSIONS: { sdk: '0.4.0' } } }), /exact reviewed Git SDK/);
  await assert.rejects(checkCircuitArtifacts(async () => Buffer.from('not a circuit')), /register\.json: SHA-256 mismatch/);
});
