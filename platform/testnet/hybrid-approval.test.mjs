import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { describeHybridIntents, prepare, observe, audit } from './hybrid-approval.mjs';
import { digest, pin } from './authorization.mjs';
import { predictContract } from './stellar.mjs';
import { TESTNET_BINDING_PROFILE, TESTNET_NETWORK_ID } from '../spending/preflight/testnet.mjs';

const { Asset, Networks, StrKey, buildAuthorizationEntryPreimage, xdr } =
  createRequire(new URL('../../tools/stellar/package.json', import.meta.url))('@stellar/stellar-sdk');
const account = i => StrKey.encodeEd25519PublicKey(Buffer.alloc(32, i));
const native = Asset.native().contractId(Networks.TESTNET);
const wasmHash = 'f051d3b327856925a006b919db7955acd3200499fbae3cbc2d0cc267fc6f0dcf';
const base = { exercise: 'hybrid-approval', operator: 'Shipyard', network: Networks.TESTNET, protocol: 30,
  rpc: 'https://soroban-testnet.stellar.org', revision: '1'.repeat(40), projectId: 'test-hybrid',
  resetAnchor: { ledger: '100', ledgerHash: '2'.repeat(64) }, actions: [] };
const envelope = result => ({ jsonrpc: '2.0', id: 1, result });

function fixture(t, change) {
  assert.ok(process.env.BAGLE_TESTNET_POLICY_WASM, 'Supply check-local.mjs Testnet candidate as BAGLE_TESTNET_POLICY_WASM.');
  const dir = mkdtempSync(join(tmpdir(), 'hybrid-approval-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bindingPath = join(dir, 'binding.json');
  const roles = Object.fromEntries(['deployer', 'funder', 'administrator', 'coApprover', 'policySigner', 'transactionSource', 'feePayer']
    .map((role, i) => [role, account(i + 1)]));
  const salt = '5'.repeat(64);
  const contract = predictContract(roles.deployer, salt);
  const ceilings = { maximumTotal: '150', maximumDaily: '100', perResourceFee: '1000', perInclusionFee: '1000', totalFees: '30000' };
  const vectors = JSON.parse(readFileSync(new URL('../../contracts/policy/src/fips204-sigver.json', import.meta.url))).tests;
  const key = number => vectors.find(v => v.tcId === number).pk.toLowerCase();
  const spend = (obligation, nonce, amount) => ({ obligation, nonce, amount, resourceFee: '1000', inclusionFee: '1000',
    expiresAt: 103_000, expiresLedger: 180 });
  const binding = { profile: TESTNET_BINDING_PROFILE, wasmSha256: wasmHash,
    policy: { projectId: base.projectId, buildId: 'test-candidate', networkId: TESTNET_NETWORK_ID, account: contract, asset: native,
      merchant: account(8), administratorAccount: roles.administrator, coApproverAccount: roles.coApprover,
      policySignerAccount: roles.policySigner, transactionSource: roles.transactionSource, feePayerAccount: roles.feePayer,
      ...ceilings, total: '100', daily: '50', expiresAt: 104_000, expiresLedger: 190, hybridPublicKey: key(32) },
    anchor: { at: 100_000, ledger: 100 }, transfer: spend('spend-initial', '1', '10'),
    budgetChange: { action: { kind: 'budget', total: '120', daily: '80' }, expiresAt: 103_500, expiresLedger: 185 } };
  const review = { ...structuredClone(base), roles, contract, wasmHash, wasmPath: resolve(process.env.BAGLE_TESTNET_POLICY_WASM),
    limits: { assets: { XLM: '170' }, fees: '30000', runs: 1, usdMicros: '0' }, hybridApproval: {
      deployer: roles.deployer, funder: roles.funder, salt, bindingPath, bindingReview: { networkId: TESTNET_NETWORK_ID, wasmSha256: wasmHash, ceilings },
      openingFunding: '100', raised: spend('spend-raised', '2', '60'), excess: spend('excess-amount', '3', '20'),
      rotation: { action: { kind: 'rotate', publicKey: key(40) }, expiresAt: 103_500, expiresLedger: 185 },
      retiredKeyProbe: { action: { kind: 'budget', total: '125', daily: '82' }, expiresAt: 103_500, expiresLedger: 185 },
    } };
  change?.(review, binding, dir);
  const rawBinding = Buffer.from(JSON.stringify(binding));
  writeFileSync(bindingPath, rawBinding);
  review.hybridApproval.bindingReview.bindingSha256 = digest(rawBinding);
  review.actions = describeHybridIntents(review).map(row => ({ ...row, obligation: row.kind,
    minTime: '100001', maxTime: '102999', minLedger: '101', maxLedger: '170', maxResourceFee: '1000', maxInclusionFee: '1000' }));
  review.parameterHash = pin(review.actions);
  return review;
}

function repin(review, change) {
  const copy = structuredClone(review);
  change(copy);
  copy.parameterHash = pin(copy.actions);
  return copy;
}

test('no candidate, no signer handoff, and no promotion from caller-supplied verdicts', () => {
  assert.match(prepare(base).blockers[0], /reviewed locked Wasm/);
  assert.equal(audit(base, { verified: true, transactions: [] }, { verified: true }).verified, false);
  assert.throws(() => observe({ ...base, network: Networks.PUBLIC }, []), /invalid scope/);
});

test('binds the real reviewed artifact to constructor, ML-DSA budget, real SAC permit and separate fee sponsorship', t => {
  const review = fixture(t);
  const result = prepare(review);
  const action = kind => result.intents.find(a => a.kind === kind);
  assert.match(result.blockers.join(' '), /fee-bump submission/);
  assert.equal(action('budget').signer, review.roles.administrator);
  assert.equal(action('approve-raised').signer, review.roles.policySigner);
  assert.equal(action('spend-raised').feePayer, review.roles.feePayer);
  assert.equal(action('spend-raised').signer, review.roles.transactionSource);
  assert.equal(action('without-coapproval').intent.proposalSha256, action('budget').intent.proposalSha256);
  assert.equal(action('without-possession').intent.proposalSha256, action('rotate').intent.proposalSha256);
  assert.notEqual(action('budget').intent.proposalSha256, action('retired-key').intent.proposalSha256);
  const auth = xdr.SorobanAuthorizationEntry.fromXdr(action('spend-raised').intent.authorizationXdr, 'base64');
  const permit = xdr.HostFunction.fromXdr(action('approve-raised').intent.hostFunctionXdr, 'base64').value.args[0].value;
  assert.equal(auth.credentials.type, 'sorobanCredentialsAddressV2');
  assert.equal(auth.rootInvocation.function.value.functionName.toString(), 'transfer');
  assert.equal(auth.rootInvocation.subInvocations.length, 0);
  const permitPayload = permit.find(row => row.key.value === 'payload').val.value;
  const payloadHex = permitPayload.toString();
  assert.equal(digest(buildAuthorizationEntryPreimage(auth, 180, Networks.TESTNET).toXDR()), payloadHex);
  assert.notEqual(digest(buildAuthorizationEntryPreimage(auth, 180, Networks.PUBLIC).toXDR()), payloadHex);
});

test('rejects independently re-pinned role, limit, recipient, auth, order and Wasm substitutions', t => {
  const review = fixture(t);
  const item = (r, kind) => r.actions.find(a => a.kind === kind);
  for (const update of [r => item(r, 'spend-raised').recipient = account(9),
    r => item(r, 'spend-raised').intent.authorizationXdr = item(r, 'spend-initial').intent.authorizationXdr,
    r => item(r, 'spend-raised').feePayer = r.roles.policySigner,
    r => item(r, 'budget').maxResourceFee = '1001',
    r => r.actions.splice(r.actions.findIndex(a => a.kind === 'excess'), 1),
    r => r.actions.reverse()]) assert.throws(() => prepare(repin(review, update)), /exercise actions|action or bounds/);
  assert.throws(() => prepare(repin(review, r => r.roles.administrator = r.roles.policySigner)), /roles/);
  assert.throws(() => prepare(repin(review, r => r.limits.fees = '29999')), /exposure/);
  assert.throws(() => prepare(repin(review, r => r.wasmHash = 'd1aac7abcde475b55335188ce22b593627bf70b5cf06d59d63fde1eac91ca1ac')),
    /unbound Testnet artifact/);
  assert.throws(() => fixture(t, (r, _b, dir) => {
    r.wasmPath = join(dir, 'substitute.wasm');
    writeFileSync(r.wasmPath, 'not compiled policy bytes');
  }), /Wasm SHA-256 differs/);
});

test('keeps NOT_FOUND distinct from denial; refuses invented successful and failed receipts and wrong independent scope', t => {
  const review = fixture(t);
  const action = review.actions.find(a => a.kind === 'without-coapproval');
  const hash = '9'.repeat(64);
  const record = { obligation: action.obligation, hash, raw: { transaction: envelope({ status: 'NOT_FOUND' }) } };
  const observed = observe(review, [record]);
  assert.ok(observed.missing.includes(action.obligation));
  assert.throws(() => observe(review, [record, record]), /duplicated/);
  for (const status of ['SUCCESS', 'FAILED']) {
    assert.throws(() => observe(review, [{ ...record, raw: { transaction: envelope({ status, txHash: hash }) } }]), /sponsored inclusion/);
  }
  const independent = { review, reviewDigest: pin(review), network: envelope({ passphrase: Networks.TESTNET }), records: [record] };
  const result = audit(review, observed, independent);
  assert.equal(result.verified, false);
  assert.equal(result.claims['hybrid coapproval'].status, 'held');
  assert.throws(() => audit(review, observed, { ...independent, network: envelope({ passphrase: Networks.PUBLIC }) }), /another scope or network/);
});
