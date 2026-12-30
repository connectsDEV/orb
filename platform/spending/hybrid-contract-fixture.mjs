// Test only. Rust consumes public outputs in the real SAC host; no private key is exported or persisted.
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { contractAddress, offlineFixture } from './fixture.mjs';
import { openSpendingRegistry } from './index.mjs';

const emit = (phase, fields) => process.stdout.write(`${JSON.stringify({ phase, ...fields })}\n`);

async function run() {
  const [account, asset, merchant, administratorAccount, coApproverAccount, policySignerAccount, mode] = process.argv.slice(2);
  assert.ok(mode === undefined || mode === '--proposal-only');
  const initial = generateKeyPairSync('ml-dsa-65');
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
  const refused = (action, reason) => {
    let message;
    assert.throws(action, error => {
      message = error.message;
      return reason.test(message);
    });
    return message;
  };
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
    return book.authorize(a.signer, request);
  };

  let input;
  try {
    book = f.open(path);
    if (mode === '--proposal-only') {
      emit('proposal', { hybridPublicKey, first: signedBudget('120', '80', initial) });
      return;
    }
    input = createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false });
    const observations = input[Symbol.asyncIterator]();
    const confirm = async plan => {
      assert.equal(book.snapshot(a.auditor).unknown, 1);
      const { value, done } = await observations.next();
      assert.ok(!done, 'Missing independent SAC observation.');
      const observation = JSON.parse(value);
      assert.equal(observation.obligation, plan.intent.obligation);
      assert.equal(observation.binding, plan.binding);
      assert.equal(observation.outcome, 'applied');
      assert.equal(book.reconcile(a.auditor, observation), 'applied');
      assert.equal(book.snapshot(a.auditor).unknown, 0);
    };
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
    const missingProof = refused(() => apply(first, {}), /Missing/);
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
    const approved = apply(first);
    assert.equal(approved.revision, 2);
    assert.throws(() => apply(first), /Stale/);
    deniedSpend('2', '81');

    const replacement = generateKeyPairSync('ml-dsa-65');
    const rotationProposal = book.proposeHybridChange(a.administrator, { action: { kind: 'rotate', publicKey: raw(replacement) },
      expiresAt: f.now.at + 100, expiresLedger: f.now.ledger + 50 });
    const rotation = { proposal: rotationProposal, signature: signProposal(rotationProposal, initial),
      possession: signProposal(rotationProposal, replacement) };
    assert.throws(() => apply(rotation), /Missing/);
    assert.throws(() => apply(rotation, { signature: rotation.possession, possession: rotation.possession }), /Invalid active/);
    assert.throws(() => apply(rotation, { signature: rotation.signature, possession: rotation.signature }), /Invalid replacement/);
    const proofs = { signature: rotation.signature, possession: rotation.possession };
    const firstPlan = spend('3', '60');
    assert.throws(() => apply(rotation, proofs), /Unknown exposure requires independent reconciliation/);
    assert.equal(book.snapshot(a.auditor).revision, 2);
    emit('first-spend', { hybridPublicKey, expiredTime, expiredLedger, first, wrongContext, firstPlan });
    await confirm(firstPlan);
    assert.equal(apply(rotation, proofs).revision, 3);
    book.close();
    book = f.open(path);
    assert.throws(() => apply(rotation, proofs), /Stale/);
    const second = signedBudget('120', '70', replacement);
    const retired = signProposal(second.proposal, initial);
    const retiredKey = refused(() => apply(second, { signature: retired }), /Invalid active/);
    assert.equal(apply(second).revision, 4);
    deniedSpend('4', '11');
    const secondPlan = spend('5', '10');
    emit('second-spend', { rotation, second, retired, secondPlan });
    await confirm(secondPlan);
    assert.equal(book.snapshot(a.auditor).issued, '70');
    assert.equal(book.snapshot(a.auditor).registryPolicyDigest, start.registryPolicyDigest);

    const afterStop = signedBudget('150', '100', replacement);
    book.stop(a.administrator);
    book.close();
    book = f.open(path);
    const stopped = refused(() => apply(afterStop), /Spending stopped/);
    const { hybridPublicKey: _, ...unprotected } = f.policy;
    const registry = openSpendingRegistry(path);
    try {
      const legacy = offlineFixture(unprotected);
      assert.throws(() => registry.openPolicy(legacy.approval(registry), a, f.clock), /different spending policy/);
    } finally { registry.close(); }
    const final = book.snapshot(a.auditor);
    assert.equal(final.limits.daily, '70');
    assert.equal(final.issued, '70');
    const receiptPath = process.env.BAGLE_HYBRID_AUDIT_OUT;
    if (receiptPath) {
      writeFileSync(receiptPath, JSON.stringify({
        approvalMode: approved.approvalMode,
        dailyLimits: [start.limits.daily, approved.daily, final.limits.daily],
        revision: final.revision,
        spent: final.issued,
        feeExposure: final.fees,
        refusals: { missingProof, retiredKey, stopped },
      }), { flag: 'wx' });
    }

    emit('stopped', { afterStop });
  } finally {
    input?.close();
    book?.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

await run();
