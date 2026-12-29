import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import { SOURCE, openSpendingPolicy, spendingPolicyDigest } from './index.mjs';
import { contractAddress, offlineFixture } from './fixture.mjs';

function setup(t, terms) {
  const fixture = offlineFixture(terms);
  const book = fixture.open();
  t.after(() => book.close());
  return { ...fixture, book, request: (nonce, amount, options) => fixture.intent(book, { nonce, amount, ...options }) };
}

const evidence = 'ab'.repeat(32);
function reconcile(book, actor, plan, outcome = 'applied', proof = evidence) {
  return book.reconcile(actor, { obligation: plan.intent.obligation, binding: plan.binding, outcome, evidence: proof });
}

test('passkey consent, bounded fees, policy authorization and ordinary transaction signing are separate', t => {
  const { book, actors: a, request, policy, approvals } = setup(t);
  const intent = request('1');
  for (const [call, actor] of [[book.consent, a.operator], [book.approveFee, a.player],
    [book.approveTransaction, a.feePayer], [book.authorize, a.transactionSigner], [book.reserve, a.signer],
    [book.snapshot, { role: 'auditor' }], [book.authorize, { role: 'coding-agent' }], [book.approveFee, { role: 'player-agent' }]]) {
    assert.throws(() => call(actor, intent), /role required/);
  }
  book.consent(a.player, intent);
  assert.throws(() => book.reserve(a.operator, intent), /limited fee approval/);
  book.approveFee(a.feePayer, intent);
  assert.throws(() => book.reserve(a.operator, intent), /transaction-source approval/);
  book.approveTransaction(a.transactionSigner, intent);
  assert.throws(() => book.authorize(a.signer, intent), /reservation/);
  assert.equal(book.reserve(a.operator, intent).phase, 'reserved');
  const plan = book.authorize(a.signer, intent);
  assert.equal(plan.source, SOURCE);
  assert.equal(plan.passkey, 'fixture-consent-only');
  assert.equal(plan.policyAuthorization, 'fixture-only');
  assert.equal(plan.feePayment, 'not-performed');
  assert.equal(plan.transactionSigning, 'not-performed');
  assert.equal(plan.dispatch, 'not-performed');
  assert.equal(plan.intent.feePayerAccount, policy.feePayerAccount);
  assert.notEqual(plan.intent.feePayerAccount, plan.intent.transactionSource);
  assert.equal(plan.permit.amount, '20');
  assert.equal(book.snapshot(a.auditor).unknown, 1);
  assert.throws(() => reconcile(book, a.operator, plan), /role required/);
  assert.throws(() => reconcile(book, a.auditor, { ...plan, binding: 'cc'.repeat(32) }), /unbound/);
  assert.throws(() => approvals(book, request('2')), /Unknown exposure/);
  assert.equal(reconcile(book, a.auditor, plan, 'not-applied'), 'not-applied');
  assert.throws(() => book.authorize(a.signer, intent), /replay/);
  assert.throws(() => reconcile(book, a.auditor, plan), /reconciled/);
  assert.equal(book.snapshot(a.auditor).issued, '20');
  assert.equal(book.snapshot(a.auditor).fees, '6');
});

test('rejects cross-project approvals, prohibited destinations, extra invocations and excessive resource fees', t => {
  const { book, actors: a, request, approvals, policy } = setup(t);
  const intent = request('1');
  for (const override of [{ scope: 'cd'.repeat(32) }, { networkId: 'aa'.repeat(32) },
    { transactionSource: policy.feePayerAccount }, { feePayerAccount: policy.transactionSource }]) {
    assert.throws(() => book.consent(a.player, { ...intent, ...override }), /Wrong spending scope or principal/);
  }
  for (const bad of [{ to: contractAddress(31) }, { contract: contractAddress(32) }, { from: contractAddress(33) },
    { function: 'approve' }, { amount: '-1' }, { children: [intent.invocation] }]) {
    assert.throws(() => book.approveTransaction(a.transactionSigner, { ...intent, invocation: { ...intent.invocation, ...bad } }), /direct asset transfer/);
  }
  assert.throws(() => book.approveFee(a.feePayer, { ...intent, resourceFee: '5' }), /Fee limit/);
  assert.throws(() => book.approveFee(a.feePayer, { ...intent, inclusionFee: '3' }), /Fee limit/);
  approvals(book, intent);
  assert.throws(() => book.reserve(a.operator, { ...intent, resourceFee: '3' }), /Exact passkey/);
  assert.throws(() => book.reserve(a.operator, { ...intent, invocation: { ...intent.invocation, amount: '10' } }), /Exact passkey/);
  assert.throws(() => book.consent(a.player, { ...intent, nonce: '2' }), /substituted obligation/);
  assert.throws(() => book.consent(a.player, { ...intent, obligation: 'different-generation' }), /substituted obligation/);
  book.reserve(a.operator, intent);
  assert.throws(() => book.authorize(a.signer, { ...intent, expiresLedger: intent.expiresLedger - 1 }), /matching spend reservation/);
  assert.equal(book.authorize(a.signer, intent).intent.invocation.amount, '20');
});

test('different adapters competing for last credit share a durable claim and recover unknown exposure', t => {
  const dir = mkdtempSync(join(tmpdir(), 'bagle-spending-'));
  const path = join(dir, 'operator.sqlite');
  const f = offlineFixture({ total: '50' });
  const a = f.actors;
  const first = f.open(path), second = f.open(path);
  t.after(() => { first.close(); second.close(); rmSync(dir, { force: true, recursive: true }); });
  const left = f.intent(first, { nonce: '1', amount: '30' }), right = f.intent(second, { nonce: '2', amount: '30' });
  f.approvals(first, left);
  f.approvals(second, right);
  first.reserve(a.operator, left);
  assert.throws(() => second.reserve(a.operator, left), /Exact passkey/);
  assert.throws(() => second.reserve(a.operator, right), /Spending budget/);
  const plan = first.authorize(a.signer, left);
  first.close();
  second.close();
  assert.throws(() => offlineFixture({ total: '60' }).open(path), /different spending policy/);
  const restarted = f.open(path);
  try {
    assert.equal(restarted.snapshot(a.auditor).unknown, 1);
    assert.equal(restarted.snapshot(a.auditor).issued, '30');
    assert.throws(() => restarted.authorize(a.signer, left), /Unknown exposure/);
    assert.throws(() => restarted.reserve(a.operator, right), /Unknown exposure/);
    reconcile(restarted, a.auditor, plan);
    assert.throws(() => restarted.reserve(a.operator, right), /Spending budget/);
    assert.throws(() => restarted.authorize(a.signer, left), /replay/);
  } finally { restarted.close(); }
});

test('concurrent operator connections cannot both reserve the last daily credit', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'bagle-spending-race-'));
  const path = join(dir, 'operator.sqlite');
  const f = offlineFixture();
  const book = f.open(path);
  const barrier = new Int32Array(new SharedArrayBuffer(4));
  const contenders = ['1', '2'].map(nonce => f.intent(book, { nonce, amount: '30' }));
  for (const intent of contenders) f.approvals(book, intent);
  const workers = contenders.map(intent => new Worker(new URL('./fixture.mjs', import.meta.url),
    { workerData: { kind: 'spending-reservation', barrier: barrier.buffer, path, intent } }));
  t.after(async () => {
    await Promise.all(workers.map(worker => worker.terminate()));
    book.close();
    rmSync(dir, { force: true, recursive: true });
  });
  assert.deepEqual(await Promise.all(workers.map(worker => once(worker, 'message'))), [['ready'], ['ready']]);
  const outcomes = Promise.all(workers.map(worker => once(worker, 'message')));
  Atomics.store(barrier, 0, 1);
  Atomics.notify(barrier, 0);
  assert.deepEqual((await outcomes).flat().sort(), ['Spending budget exceeded.', 'reserved']);
  assert.equal(book.snapshot(f.actors.auditor).reserved, '30');
});

for (const [method, role, reason] of [['stop', 'operator', 'emergency-stop'], ['revoke', 'administrator', 'delegation-revoked'],
  ['withdraw', 'player', 'passkey-consent-withdrawn']]) {
  test(`${reason}: fence reserved and new spend without revoking issued exposure`, t => {
    const { book, actors: a, request, approvals } = setup(t);
    const one = request('1'), two = request('2');
    approvals(book, one); approvals(book, two);
    book.reserve(a.operator, one); book.reserve(a.operator, two);
    const plan = book.authorize(a.signer, one);
    assert.throws(() => book[method](a.feePayer), /role required/);
    book[method](a[role]);
    assert.throws(() => book.authorize(a.signer, two), /Spending stopped/);
    assert.throws(() => approvals(book, request('3')), /Spending stopped/);
    assert.deepEqual([book.snapshot(a.auditor).stop, book.snapshot(a.auditor).reserved, book.snapshot(a.auditor).issued],
      [reason, '0', '20']);
    assert.equal(reconcile(book, a.auditor, plan), 'applied');
    assert.equal(book.snapshot(a.auditor).issued, '20');
  });
}

test('expiry and clock rollback deny dispatch even after a previously denied attempt', t => {
  const { book, actors: a, now, request, approvals } = setup(t);
  const expired = request('1', '10', { expiresAt: now.at + 1 });
  approvals(book, expired);
  book.reserve(a.operator, expired);
  now.at++;
  assert.throws(() => book.authorize(a.signer, expired), /expired/);
  now.at--;
  assert.throws(() => book.authorize(a.signer, expired), /clock reset/);
  now.at++;
  const ledgerExpired = request('2', '10', { expiresLedger: now.ledger + 1 });
  approvals(book, ledgerExpired);
  book.reserve(a.operator, ledgerExpired);
  now.ledger++;
  assert.throws(() => book.authorize(a.signer, ledgerExpired), /expired/);
  now.ledger--;
  assert.throws(() => book.authorize(a.signer, ledgerExpired), /clock reset/);
  assert.equal(book.snapshot(a.auditor).reserved, '0');
});

test('rolling-day boundary does not replenish cumulative spend or fee ceilings', t => {
  const { book, actors: a, now, request, approvals } = setup(t, { total: '90', totalFees: '11' });
  const first = request('1', '50');
  approvals(book, first); book.reserve(a.operator, first);
  reconcile(book, a.auditor, book.authorize(a.signer, first));
  now.at += 86_399;
  const second = request('2', '40');
  approvals(book, second);
  assert.throws(() => book.reserve(a.operator, second), /Spending budget/);
  now.at++;
  assert.throws(() => book.reserve(a.operator, second), /Cumulative fee/);
  const over = request('3', '41', { resourceFee: '1' });
  approvals(book, over);
  assert.throws(() => book.reserve(a.operator, over), /Spending budget/);
  const fits = request('4', '40', { resourceFee: '1' });
  approvals(book, fits); book.reserve(a.operator, fits);
  const plan = book.authorize(a.signer, fits);
  assert.throws(() => reconcile(book, a.auditor, plan), /reused/);
  reconcile(book, a.auditor, plan, 'applied', 'dc'.repeat(32));
  assert.equal(book.snapshot(a.auditor).issued, '90');
  assert.equal(book.snapshot(a.auditor).rolling, '40');
  assert.equal(book.snapshot(a.auditor).fees, '9');
});

test('only exact separate co-approval changes the enforced spending limit', t => {
  const { book, actors: a, now, policy, request, approvals } = setup(t);
  assert.throws(() => book.proposeBudget(a.sponsor, { total: '120', daily: '80', expiresAt: now.at + 30 }), /role required/);
  assert.throws(() => book.proposeBudget(a.administrator, { total: '151', daily: '80', expiresAt: now.at + 30 }), /sponsor ceilings/);
  const stale = book.proposeBudget(a.administrator, { total: '120', daily: '80', expiresAt: now.at + 1 });
  now.at++;
  assert.throws(() => book.approveBudget(a.coApprover, stale), /Stale or mismatched/);
  const proposal = book.proposeBudget(a.administrator, { total: '120', daily: '80', expiresAt: now.at + 30 });
  assert.equal(proposal.approvalMode, 'separate-fixture-principals-not-ml-dsa');
  assert.equal(proposal.revision, 2);
  assert.equal(proposal.account, policy.account);
  assert.throws(() => book.approveBudget(a.administrator, proposal), /role required/);
  assert.throws(() => book.approveBudget(a.coApprover, { ...proposal, account: contractAddress(66) }), /mismatched/);
  assert.throws(() => book.approveBudget(a.coApprover, { ...proposal, total: '125' }), /mismatched/);
  const unapproved = request('1', '60');
  approvals(book, unapproved);
  assert.throws(() => book.reserve(a.operator, unapproved), /Spending budget/);
  assert.equal(book.snapshot(a.auditor).revision, 1);
  const prior = request('2', '20');
  approvals(book, prior);
  book.reserve(a.operator, prior);
  assert.equal(book.approveBudget(a.coApprover, proposal).revision, 2);
  assert.throws(() => book.approveBudget(a.coApprover, proposal), /Stale or mismatched/);
  assert.throws(() => book.authorize(a.signer, prior), /Stale spending policy/);
  const over = request('3', '81');
  approvals(book, over);
  assert.throws(() => book.reserve(a.operator, over), /Spending budget/);
  const approved = request('4', '60');
  approvals(book, approved);
  book.reserve(a.operator, approved);
  assert.equal(book.authorize(a.signer, approved).permit.revision, 2);
  assert.equal(book.snapshot(a.auditor).issued, '60');
  assert.throws(() => openSpendingPolicy({ path: ':memory:', policy: { ...policy, daily: '80' },
    approvedDigest: spendingPolicyDigest(policy) }, a, () => now), /Exact offline policy approval/);
});
