// Test only. Rust consumes public outputs in the real SAC host; no private key is exported or persisted.
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { contractAddress, offlineFixture } from './fixture.mjs';
import { openSpendingRegistry } from './index.mjs';

function run() {
  const [account, asset, merchant, administratorAccount, coApproverAccount, policySignerAccount] = process.argv.slice(2);
  const initial = generateKeyPairSync('ml-dsa-65');
  const replacement = generateKeyPairSync('ml-dsa-65');
  const raw = key => key.publicKey.export({ format: 'raw-public' }).toString('hex');
  const hybridPublicKey = raw(initial);
  const f = offlineFixture({ account, asset, merchant, administratorAccount, coApproverAccount, policySignerAccount, hybridPublicKey });
  const a = f.actors;
  const directory = mkdtempSync(join(tmpdir(), 'bagle-hybrid-test-'));
  const path = join(directory, 'registry.sqlite');
  let book;
  const signProposal = (proposal, key, context) => sign(null, Buffer.from(proposal.message, 'hex'),
    context ? { key: key.privateKey, context } : key.privateKey).toString('hex');
  const budget = (total, daily, expiresAt = f.now.at + 100, expiresLedger = f.now.ledger + 50) =>
    book.proposeHybridChange(a.administrator, { action: { kind: 'budget', total, daily }, expiresAt, expiresLedger });
  const signedBudget = (total, daily, key, expiresAt, expiresLedger) => {
    const proposal = budget(total, daily, expiresAt, expiresLedger);
    return { proposal, signature: signProposal(proposal, key) };
  };
  const apply = (entry, proof = { signature: entry.signature }) => book.approveHybridChange(a.administrator, entry.proposal, proof);
  const deniedSpend = (nonce, amount) => {
    const request = f.intent(book, { nonce, amount });
    f.approvals(book, request);
    assert.throws(() => book.reserve(a.operator, request), /Spending budget/);
  };
  const spend = (nonce, amount) => {
    const request = f.intent(book, { nonce, amount });
    assert.throws(() => book.approveFee(a.feePayer, { ...request, resourceFee: '5' }), /Fee limit/);
    f.approvals(book, request);
    book.reserve(a.operator, request);
    const plan = book.authorize(a.signer, request);
    book.reconcile(a.auditor, { obligation: request.obligation, binding: plan.binding, outcome: 'applied', evidence: nonce.padStart(64, '0') });
    return plan;
  };

  try {
    book = f.open(path);
    const start = book.snapshot(a.auditor);
    assert.notEqual(start.registryPolicyDigest, start.policyDigest);
    const expiredTime = signedBudget('120', '80', initial, f.now.at + 1);
    f.now.at++;
    book.close();
    book = f.open(path);
    assert.throws(() => apply(expiredTime), /expiry/);
    const expiredLedger = signedBudget('120', '80', initial, undefined, f.now.ledger + 1);
    f.now.ledger++;
    assert.throws(() => apply(expiredLedger), /expiry/);

    const first = signedBudget('120', '80', initial);
    assert.throws(() => book.proposeBudget(a.administrator, { total: '120', daily: '80', expiresAt: first.proposal.expiresAt }), /ML-DSA/);
    assert.throws(() => book.approveBudget(a.coApprover, first.proposal), /ML-DSA/);
    assert.throws(() => book.approveHybridChange(a.coApprover, first.proposal, { signature: first.signature }), /role required/);
    assert.throws(() => apply(first, {}), /Missing/);
    assert.throws(() => apply(first, { signature: first.signature + '00' }), /exact ML-DSA/);
    const wrongContext = signProposal(first.proposal, initial, Buffer.from('unrelated synthetic approval'));
    assert.throws(() => apply(first, { signature: wrongContext }), /Invalid active/);
    for (const terms of [
      { account: contractAddress(66) }, { networkId: 'a'.repeat(64) }, { scope: 'b'.repeat(64) },
      { policyDigest: 'c'.repeat(64) }, { keyDigest: 'd'.repeat(64) }, { revision: 3 },
      { expiresAt: first.proposal.expiresAt + 1 }, { action: { kind: 'budget', total: '121', daily: '80' } },
    ]) {
      assert.throws(() => apply({ ...first, proposal: { ...first.proposal, ...terms } }), /mismatched/);
    }
    deniedSpend('1', '60');
    assert.equal(book.snapshot(a.auditor).limits.daily, '50');
    assert.equal(apply(first).revision, 2);
    assert.throws(() => apply(first), /Stale/);
    deniedSpend('2', '81');
    const firstPlan = spend('3', '60');

    const rotationProposal = book.proposeHybridChange(a.administrator, { action: { kind: 'rotate', publicKey: raw(replacement) },
      expiresAt: f.now.at + 100, expiresLedger: f.now.ledger + 50 });
    const rotation = { proposal: rotationProposal, signature: signProposal(rotationProposal, initial),
      possession: signProposal(rotationProposal, replacement) };
    assert.throws(() => apply(rotation), /Missing/);
    assert.throws(() => apply(rotation, { signature: rotation.possession, possession: rotation.possession }), /Invalid active/);
    assert.throws(() => apply(rotation, { signature: rotation.signature, possession: rotation.signature }), /Invalid replacement/);
    assert.equal(apply(rotation, { signature: rotation.signature, possession: rotation.possession }).revision, 3);
    book.close();
    book = f.open(path);
    assert.throws(() => apply(rotation, { signature: rotation.signature, possession: rotation.possession }), /Stale/);
    const second = signedBudget('120', '70', replacement);
    const retired = signProposal(second.proposal, initial);
    assert.throws(() => apply(second, { signature: retired }), /Invalid active/);
    assert.equal(apply(second).revision, 4);
    deniedSpend('4', '11');
    const secondPlan = spend('5', '10');
    assert.equal(book.snapshot(a.auditor).issued, '70');
    assert.equal(book.snapshot(a.auditor).registryPolicyDigest, start.registryPolicyDigest);

    const afterStop = signedBudget('150', '100', replacement);
    book.stop(a.administrator);
    book.close();
    book = f.open(path);
    assert.throws(() => apply(afterStop), /Spending stopped/);
    const { hybridPublicKey: _, ...unprotected } = f.policy;
    const registry = openSpendingRegistry(path);
    try {
      const legacy = offlineFixture(unprotected);
      assert.throws(() => registry.openPolicy(legacy.approval(registry), a, f.clock), /different spending policy/);
    } finally { registry.close(); }
    assert.equal(book.snapshot(a.auditor).limits.daily, '70');
    assert.equal(book.snapshot(a.auditor).issued, '70');

    return { hybridPublicKey, expiredTime, expiredLedger, first, wrongContext, firstPlan, rotation, second, retired, secondPlan, afterStop };
  } finally {
    book?.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

process.stdout.write(JSON.stringify(run()));
