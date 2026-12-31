import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { OFFLINE_NETWORK_ID, SOURCE } from '../index.mjs';
import { preflightHybridAccount, preflightTestnetHybridAccount, TESTNET_NETWORK_ID, TESTNET_BINDING_PROFILE } from './index.mjs';

const { Networks, StrKey } = createRequire(new URL('../../../tools/stellar/package.json', import.meta.url))('@stellar/stellar-sdk');
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const reviewed = process.env.BAGLE_REVIEWED_TESTNET_WASM_SHA256;
assert.match(reviewed ?? '', /^[a-f0-9]{64}$/, 'Supply the independently reviewed actual Testnet candidate digest.');
const artifact = variable => {
  assert.ok(process.env[variable], `Set ${variable} to the matching Stellar CLI build.`);
  return readFileSync(process.env[variable]);
};
const wasm = artifact('BAGLE_TESTNET_POLICY_WASM');
const offline = artifact('BAGLE_POLICY_TEST_WASM');
const offlineDigest = 'd1aac7abcde475b55335188ce22b593627bf70b5cf06d59d63fde1eac91ca1ac';
const fixtureVectors = JSON.parse(readFileSync(new URL('../../../contracts/policy/src/fips204-sigver.json', import.meta.url), 'utf8'));
const contract = octet => StrKey.encodeContract(Buffer.alloc(32, octet));
const account = octet => StrKey.encodeEd25519PublicKey(Buffer.alloc(32, octet));
const ceilings = { maximumTotal: '150', maximumDaily: '100', perResourceFee: '4', perInclusionFee: '2', totalFees: '18' };
const binding = {
  profile: TESTNET_BINDING_PROFILE, wasmSha256: reviewed,
  policy: {
    projectId: 'policy-test', buildId: 'candidate-test', networkId: TESTNET_NETWORK_ID,
    account: contract(11), asset: contract(12), merchant: contract(13), administratorAccount: contract(14),
    coApproverAccount: contract(15), policySignerAccount: contract(16), transactionSource: account(17), feePayerAccount: account(18),
    ...ceilings, total: '100', daily: '50', expiresAt: 500_000, expiresLedger: 2000,
    hybridPublicKey: fixtureVectors.tests.find(vector => vector.tcId === 32).pk.toLowerCase(),
  },
  anchor: { at: 100_000, ledger: 100 },
  transfer: { obligation: 'case-141', nonce: '1', amount: '20', resourceFee: '3', inclusionFee: '2', expiresAt: 101_000, expiresLedger: 200 },
  budgetChange: { action: { kind: 'budget', total: '120', daily: '80' }, expiresAt: 101_500, expiresLedger: 220 },
};
function request(terms = binding, review = {}) {
  const bindingJson = Buffer.from(JSON.stringify(terms));
  return { review: { networkId: TESTNET_NETWORK_ID, wasmSha256: reviewed, bindingSha256: sha256(bindingJson), ceilings, ...review },
    wasm, bindingJson, reviewedTestnetWasmSha256: reviewed };
}

test('checks distinct reviewed executable bytes and fresh unsigned Testnet terms without clearing the hold', () => {
  assert.equal(sha256(offline), offlineDigest);
  assert.notEqual(reviewed, offlineDigest);
  const result = preflightTestnetHybridAccount(request());
  assert.equal(result.status, 'testnet-binding-checked');
  assert.equal(result.testnet, 'held');
  assert.equal(result.networkId, TESTNET_NETWORK_ID);
  assert.equal(result.wasmSha256, reviewed);
  const other = preflightTestnetHybridAccount(request({ ...binding, policy: { ...binding.policy, merchant: contract(19) } }));
  for (const field of ['scope', 'transferIntentSha256', 'budgetProposalSha256']) assert.notEqual(result[field], other[field], field);
});

test('CLI uses a separate Testnet mode and redacts a mismatched independent pin', t => {
  const directory = mkdtempSync(join(tmpdir(), 'bagle-testnet-preflight-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const reviewFile = join(directory, 'review.json');
  const bindingFile = join(directory, 'reviewed-binding.json');
  const { review, bindingJson } = request();
  writeFileSync(reviewFile, JSON.stringify(review));
  writeFileSync(bindingFile, bindingJson);
  const cli = fileURLToPath(new URL('./cli.mjs', import.meta.url));
  const run = (...mode) => spawnSync(process.execPath, [cli, ...mode, reviewFile, process.env.BAGLE_TESTNET_POLICY_WASM, bindingFile],
    { encoding: 'utf8' });
  const result = run('--testnet', '--reviewed-wasm-sha256', reviewed);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).testnet, 'held');
  assert.equal(run().status, 1);
  const refused = run('--testnet', '--reviewed-wasm-sha256', 'private-unreviewed');
  assert.equal(refused.status, 1);
  assert.equal(refused.stdout, '');
  assert.match(refused.stderr, /could not verify Testnet candidate and binding/);
  assert.doesNotMatch(refused.stderr, /private-unreviewed|reviewed-binding\.json/);
});

test('cannot use the offline Wasm, substitute a new review digest, omit independent review, or activate Testnet in offline preflight', () => {
  const repinnedOffline = request({ ...binding, wasmSha256: offlineDigest }, { wasmSha256: offlineDigest });
  assert.throws(() => preflightTestnetHybridAccount({ ...repinnedOffline, wasm: offline,
    reviewedTestnetWasmSha256: offlineDigest }), /distinct independently reviewed Testnet Wasm/);
  const altered = Buffer.concat([wasm, Buffer.from([0, 2, 1, 120])]);
  const syntheticDigest = sha256(altered);
  assert.throws(() => preflightTestnetHybridAccount({ ...request({ ...binding, wasmSha256: syntheticDigest }, { wasmSha256: syntheticDigest }),
    wasm: altered }), /independent Testnet Wasm pin/);
  assert.throws(() => preflightTestnetHybridAccount({ ...request(), reviewedTestnetWasmSha256: undefined }), /independently reviewed Testnet Wasm/);
  assert.throws(() => preflightHybridAccount(request()), /No reviewed network guard/);
});

test('rejects offline fixture metadata and wrong network declarations even when the input is pinned', () => {
  const wrongNetworks = [OFFLINE_NETWORK_ID, sha256(Networks.PUBLIC), sha256('Test SDF Network ; September 2016'), 'testnet'];
  for (const networkId of wrongNetworks) {
    assert.throws(() => preflightTestnetHybridAccount(request(binding, { networkId })), /exact Stellar Testnet/);
    assert.throws(() => preflightTestnetHybridAccount(request({ ...binding, policy: { ...binding.policy, networkId } })), /exact Stellar Testnet/);
  }
  assert.throws(() => preflightTestnetHybridAccount(request({ ...binding, profile: SOURCE })), /separate Testnet binding/);
  assert.throws(() => preflightTestnetHybridAccount(request({ ...binding, policy: { ...binding.policy, source: SOURCE } })), /exact Stellar Testnet/);
});

test('refuses substituted bytes, role aliases, caps, expiries and legacy-budget paths', () => {
  const original = request();
  assert.throws(() => preflightTestnetHybridAccount({ ...original, bindingJson: Buffer.concat([original.bindingJson, Buffer.from('\n')]) }),
    /Binding evidence SHA-256 differs/);
  assert.throws(() => preflightTestnetHybridAccount(request({ ...binding, wasmSha256: offlineDigest })), /does not identify the reviewed/);
  for (const [terms, error] of [
    [{ policy: { ...binding.policy, feePayerAccount: binding.policy.transactionSource } }, /must be distinct/],
    [{ transfer: { ...binding.transfer, amount: '51' } }, /starting budget/],
    [{ transfer: { ...binding.transfer, inclusionFee: '3' } }, /Fee limit exceeded/],
    [{ transfer: { ...binding.transfer, expiresLedger: 100 } }, /anchor/],
    [{ budgetChange: { ...binding.budgetChange, action: { kind: 'budget', total: '100', daily: '50' } } }, /change a limit/],
    [{ budgetChange: { ...binding.budgetChange, action: { kind: 'legacy-budget', total: '120', daily: '80' } } }, /change a limit/],
  ]) assert.throws(() => preflightTestnetHybridAccount(request({ ...binding, ...terms })), error);
  assert.throws(() => preflightTestnetHybridAccount(request(binding, { ceilings: { ...ceilings, totalFees: '17' } })), /exceed the independent review/);
});
