import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import { SOURCE, openSpendingRegistry } from './index.mjs';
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

async function raceReservations(path, contenders) {
  const barrier = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  const workers = contenders.map(({ approval, intent }) => new Worker(new URL('./fixture.mjs', import.meta.url),
    { workerData: { kind: 'spending-reservation', barrier: barrier.buffer, path, approval, intent } }));
  try {
    assert.deepEqual(await Promise.all(workers.map(worker => once(worker, 'message'))), [['ready'], ['ready']]);
    const outcomes = Promise.all(workers.map(worker => once(worker, 'message')));
    Atomics.store(barrier, 0, 1);
    Atomics.notify(barrier, 0);
    return (await outcomes).flat();
  } finally {
    await Promise.all(workers.map(worker => worker.terminate()));
  }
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

test('only one concurrent sponsor can claim an obligation, even after restart', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'bagle-shared-spending-'));
  const path = join(dir, 'registry.sqlite');
  const sponsors = [offlineFixture(), offlineFixture({ account: contractAddress(9) })];
  const unrelated = offlineFixture({ account: contractAddress(10), projectId: 'different-project' });
  let registry = openSpendingRegistry(path);
  t.after(() => { registry.close(); rmSync(dir, { force: true, recursive: true }); });
  const contenders = sponsors.map(f => {
    const approval = f.approval(registry);
    const book = registry.openPolicy(approval, f.actors, f.clock);
    const intent = f.intent(book, { nonce: '1', obligation: 'same-sponsored-decision' });
    f.approvals(book, intent);
    return { f, approval, book, intent };
  });
  assert.notEqual(contenders[0].intent.invocation.from, contenders[1].intent.invocation.from);
  const outcomes = await raceReservations(path, contenders);
  assert.deepEqual([...outcomes].sort(), ['Obligation already claimed.', 'reserved']);
  const winner = contenders[outcomes.indexOf('reserved')];
  const loser = contenders[outcomes.indexOf('Obligation already claimed.')];
  const exposure = (book, actor) => {
    const { reserved, issued, fees, unknown } = book.snapshot(actor);
    return { reserved, issued, fees, unknown };
  };
  assert.deepEqual(exposure(winner.book, winner.f.actors.auditor), { reserved: '20', issued: '0', fees: '6', unknown: 0 });
  const noExposure = { reserved: '0', issued: '0', fees: '0', unknown: 0 };
  assert.deepEqual(exposure(loser.book, loser.f.actors.auditor), noExposure);
  assert.throws(() => loser.book.authorize(loser.f.actors.signer, loser.intent), /No matching spend reservation/);
  const firstPlan = winner.book.authorize(winner.f.actors.signer, winner.intent);
  registry.close();

  const alternate = openSpendingRegistry(join(dir, 'unrelated.sqlite'));
  try {
    assert.throws(() => alternate.openPolicy(loser.approval, loser.f.actors, loser.f.clock), /Exact offline policy approval/);
  } finally { alternate.close(); }
  const copy = join(dir, 'copied.sqlite');
  copyFileSync(path, copy);
  assert.throws(() => openSpendingRegistry(copy), /Registry belongs to a different path/);

  registry = openSpendingRegistry(path);
  const retained = registry.openPolicy(winner.approval, winner.f.actors, winner.f.clock);
  const competing = registry.openPolicy(loser.approval, loser.f.actors, loser.f.clock);
  assert.deepEqual(exposure(retained, winner.f.actors.auditor), { reserved: '0', issued: '20', fees: '6', unknown: 1 });
  assert.throws(() => competing.reserve(loser.f.actors.operator, loser.intent), /Obligation already claimed/);
  assert.throws(() => competing.authorize(loser.f.actors.signer, loser.intent), /No matching spend reservation/);

  const separate = registry.openPolicy(unrelated.approval(registry), unrelated.actors, unrelated.clock);
  const sameLabel = unrelated.intent(separate, { nonce: '1', obligation: winner.intent.obligation });
  unrelated.approvals(separate, sameLabel);
  separate.reserve(unrelated.actors.operator, sameLabel);
  const separatePlan = separate.authorize(unrelated.actors.signer, sameLabel);
  assert.notEqual(separatePlan.permit.obligation, firstPlan.permit.obligation);

  reconcile(retained, winner.f.actors.auditor, firstPlan, 'not-applied');
  assert.throws(() => reconcile(separate, unrelated.actors.auditor, separatePlan, 'applied'), /reconciled|unbound/);
  assert.equal(separate.snapshot(unrelated.actors.auditor).unknown, 1);
  assert.equal(reconcile(separate, unrelated.actors.auditor, separatePlan, 'applied', 'cd'.repeat(32)), 'applied');
  assert.throws(() => competing.reserve(loser.f.actors.operator, loser.intent), /Obligation already claimed/);
  assert.deepEqual(exposure(competing, loser.f.actors.auditor), noExposure);
});

test('concurrent operator connections cannot both reserve the last daily credit', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'bagle-spending-race-'));
  const path = join(dir, 'operator.sqlite');
  const f = offlineFixture();
  const registry = openSpendingRegistry(path);
  t.after(() => { registry.close(); rmSync(dir, { force: true, recursive: true }); });
  const approval = f.approval(registry);
  const book = registry.openPolicy(approval, f.actors, f.clock);
  const contenders = ['1', '2'].map(nonce => {
    const intent = f.intent(book, { nonce, amount: '30' });
    f.approvals(book, intent);
    return { approval, intent };
  });
  const outcomes = await raceReservations(path, contenders);
  assert.deepEqual(outcomes.sort(), ['Spending budget exceeded.', 'reserved']);
  assert.equal(book.snapshot(f.actors.auditor).reserved, '30');
});

for (const [method, expiry, field] of [['authorize', 'expiresAt', 'at'], ['reserve', 'expiresLedger', 'ledger']]) {
  test(`${method} refuses authority that expires while waiting for the writer lock`, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'bagle-spending-expiry-'));
    const path = join(dir, 'operator.sqlite');
    const f = offlineFixture();
    const a = f.actors;
    const book = f.open(path);
    const writer = new DatabaseSync(path);
    const shared = new Int32Array(new SharedArrayBuffer(3 * Int32Array.BYTES_PER_ELEMENT));
    shared.set([0, f.now.at, f.now.ledger]);
    const intent = f.intent(book, { nonce: '1', [expiry]: f.now[field] + 1 });
    f.approvals(book, intent);
    if (method === 'authorize') book.reserve(a.operator, intent);
    const worker = new Worker(new URL('./fixture.mjs', import.meta.url),
      { workerData: { kind: 'spending-expiry', ticks: shared.buffer, path, method, intent } });
    t.after(async () => {
      writer.close();
      await worker.terminate();
      book.close();
      rmSync(dir, { force: true, recursive: true });
    });
    assert.deepEqual(await once(worker, 'message'), ['ready']);
    writer.exec('BEGIN IMMEDIATE');
    const blocked = once(worker, 'message');
    Atomics.store(shared, 0, 1);
    Atomics.notify(shared, 0);
    assert.deepEqual(await blocked, ['blocked']);
    const result = once(worker, 'message');
    Atomics.store(shared, field === 'at' ? 1 : 2, intent[expiry]);
    writer.exec('ROLLBACK');
    Atomics.store(shared, 0, 2);
    Atomics.notify(shared, 0);
    assert.match((await result)[0], /Spending authority expired/);
    const exposure = book.snapshot(a.auditor);
    assert.deepEqual([exposure.reserved, exposure.issued, exposure.unknown], ['0', '0', 0]);
  });
}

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
  const directory = mkdtempSync(join(tmpdir(), 'bagle-spending-pin-'));
  const registry = openSpendingRegistry(join(directory, 'registry.sqlite'));
  t.after(() => { registry.close(); rmSync(directory, { force: true, recursive: true }); });
  const approval = offlineFixture().approval(registry);
  assert.throws(() => registry.openPolicy({ ...approval, policy: { ...policy, daily: '80' } }, a, () => now),
    /Exact offline policy approval/);
});
