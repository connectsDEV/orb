import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { offlineFixture } from '../fixture.mjs';
import { OFFLINE_NETWORK_ID, openSpendingRegistry } from '../index.mjs';
import { preflightHybridAccount, TESTNET_NETWORK_ID } from './index.mjs';

const testedWasm = 'd1aac7abcde475b55335188ce22b593627bf70b5cf06d59d63fde1eac91ca1ac';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const path = process.env.BAGLE_POLICY_TEST_WASM;
assert.ok(path, 'Set BAGLE_POLICY_TEST_WASM to the #120 Stellar CLI build; there is no synthetic substitute.');
const wasm = readFileSync(path);
const vectors = JSON.parse(readFileSync(new URL('../../../contracts/policy/src/fips204-sigver.json', import.meta.url), 'utf8'));

function exportOperatorEvidence(nonce) {
  const f = offlineFixture({ hybridPublicKey: vectors.tests.find(vector => vector.tcId === 32).pk.toLowerCase() });
  const directory = mkdtempSync(join(tmpdir(), 'bagle-hybrid-preflight-'));
  const registry = openSpendingRegistry(join(directory, 'registry.sqlite'));
  try {
    const approval = f.approval(registry);
    const book = registry.openPolicy(approval, f.actors, f.clock);
    const proposal = book.proposeHybridChange(f.actors.administrator, {
      action: { kind: 'budget', total: '120', daily: '80' }, expiresAt: f.now.at + 1500, expiresLedger: f.now.ledger + 120,
    });
    const request = f.intent(book, { nonce });
    f.approvals(book, request);
    book.reserve(f.actors.operator, request);
    const plan = book.authorize(f.actors.signer, request);
    return { wasmSha256: testedWasm, registryId: registry.id, ...approval, plan, proposal };
  } finally {
    registry.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

test('CLI refuses missing and malformed review files without disclosing path or contents', t => {
  const directory = mkdtempSync(join(tmpdir(), 'private-review-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const review = join(directory, 'private-path.json');
  const cli = fileURLToPath(new URL('cli.mjs', import.meta.url));
  for (const malformed of [false, true]) {
    if (malformed) writeFileSync(review, 'private-content');
    const result = spawnSync(process.execPath, [cli, review, path, review], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /could not read review/);
    assert.doesNotMatch(result.stderr, /private-(path|review|content)/);
  }
});

const evidence = exportOperatorEvidence('1');
const ceilings = { maximumTotal: '150', maximumDaily: '100', perResourceFee: '4', perInclusionFee: '2', totalFees: '18' };
function input(bundle = evidence, review = {}) {
  const bindingJson = Buffer.from(JSON.stringify(bundle));
  return { wasm, bindingJson, review: { networkId: OFFLINE_NETWORK_ID, wasmSha256: testedWasm,
    bindingSha256: sha256(bindingJson), ceilings, ...review } };
}

test('checks the reviewed #120 Wasm and operator binding without clearing the testnet hold', () => {
  const result = preflightHybridAccount(input());
  assert.equal(result.status, 'offline-binding-checked');
  assert.equal(result.testnet, 'held');
});

test('refuses the genuine offline executable for exact Stellar Testnet even with relabelled evidence', () => {
  assert.equal(TESTNET_NETWORK_ID, 'cee0302d59844d32bdca915c8203dd44b33fbb7edc19051ea37abedf28ecd472');
  const relabelled = structuredClone(evidence);
  relabelled.policy.networkId = relabelled.plan.intent.networkId = relabelled.proposal.networkId = TESTNET_NETWORK_ID;
  assert.throws(() => preflightHybridAccount(input(relabelled, { networkId: TESTNET_NETWORK_ID })), /constructor rejects Stellar Testnet/);
  assert.throws(() => preflightHybridAccount(input(evidence, { networkId: 'testnet' })), /exact offline fixture or Stellar Testnet/);
});

test('refuses bytes substituted at either independent pin', () => {
  const altered = Buffer.concat([wasm, Buffer.from([0, 2, 1, 120])]);
  assert.throws(() => preflightHybridAccount({ ...input(), wasm: altered }), /Wasm SHA-256 differs/);
  assert.throws(() => preflightHybridAccount({ ...input(evidence, { wasmSha256: sha256(altered) }), wasm: altered }),
    /No reviewed network guard/);
  const original = input();
  assert.throws(() => preflightHybridAccount({ ...original, bindingJson: Buffer.concat([original.bindingJson, Buffer.from('\n')]) }),
    /Binding evidence SHA-256 differs/);
});

test('inspects the embedded interface, not just a caller-supplied Wasm hash', () => {
  const altered = Buffer.from(wasm);
  let offset = altered.indexOf('apply_hybrid');
  assert.notEqual(offset, -1);
  while (offset !== -1) {
    altered.write('apply_attack', offset, 'ascii');
    offset = altered.indexOf('apply_hybrid', offset + 12);
  }
  assert.throws(() => preflightHybridAccount({ ...input(evidence, { wasmSha256: sha256(altered) }), wasm: altered }),
    /Unexpected embedded hybrid spending function interface/);
});

test('refuses principal collisions and fee ceilings above independent review', () => {
  const aliased = structuredClone(evidence);
  aliased.policy.feePayerAccount = aliased.policy.transactionSource;
  assert.throws(() => preflightHybridAccount(input(aliased)), /must be distinct/);
  for (const cap of [{ perResourceFee: '3' }, { perInclusionFee: '1' }, { totalFees: '17' }, { maximumDaily: '99' }]) {
    assert.throws(() => preflightHybridAccount(input(evidence, { ceilings: { ...ceilings, ...cap } })), /exceed the independent review/);
  }
  const excessiveFee = structuredClone(evidence);
  excessiveFee.plan.intent.inclusionFee = '3';
  assert.throws(() => preflightHybridAccount(input(excessiveFee)), /Plan exceeds a fee ceiling/);
});

test('refuses substitutions in the relay, offline preimage and protected budget terms', () => {
  const relay = structuredClone(evidence);
  relay.plan.authorizationXdr = exportOperatorEvidence('2').plan.authorizationXdr;
  assert.throws(() => preflightHybridAccount(input(relay)), /Relay XDR does not bind/);
  const permit = structuredClone(evidence);
  permit.plan.permit.payload = TESTNET_NETWORK_ID;
  assert.throws(() => preflightHybridAccount(input(permit)), /offline authorization preimage/);
  const proposal = structuredClone(evidence);
  proposal.proposal.action.daily = '101';
  assert.throws(() => preflightHybridAccount(input(proposal)), /within the sponsor ceilings/);
  proposal.proposal.action.daily = '70';
  assert.throws(() => preflightHybridAccount(input(proposal)), /Budget proposal bytes do not bind/);
});
