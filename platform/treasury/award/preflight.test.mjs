import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createTournament, pins } from '@bagle/tournament';
import { ARTIFACT, EXERCISE, PROJECT, openTreasury, routes, treasuryRoles } from '@bagle/treasury';
import { openSkillAwardPreflight } from './preflight.mjs';

const CLOSE = 2_000;
const END = 3_000;
const accept = grant => grant.id;

async function fixture(t, { both = false, wrongPayee = false, predeclare = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'bagle-award-'));
  const path = join(dir, 'treasury.db');
  const principals = Object.fromEntries(treasuryRoles.map(role => [role, Object.freeze({})]));
  const f = { now: 1_000, principals };
  const clock = () => f.now;
  const open = () => openTreasury({ path, principals, clock });
  let treasury = open();
  t.after(() => {
    treasury.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const tournament = createTournament();
  const ports = pins.map(pin => tournament.invite(pin.author));
  const entries = await Promise.all(ports.map((port, i) => port.register(pins[i],
    grant => grant.kind === 'service' ? undefined : accept(grant))));
  const enrollments = [{ registration: entries[0].registration, payee: wrongPayee ? 'unrelated' : routes.its.target.account }];
  if (both) enrollments.push({ registration: entries[1].registration, payee: 'other-fixture-payee' });
  const options = { treasury, tournament, observer: principals.observer, clock,
    policy: { awardId: 'free-beacon-award', lane: 'its', entries, enrollments,
      resultDueAt: CLOSE - 500, disputeEndsAt: CLOSE, fixtureEndsAt: END } };
  const declare = overrides => openSkillAwardPreflight({ ...options, policy: { ...options.policy, ...overrides } });
  const award = predeclare ? declare() : undefined;
  if (predeclare) assert.throws(() => declare({ awardId: 'other-award' }), /declared once/);
  const report = await tournament.play(entries);
  return Object.assign(f, { award, declare, treasury, tournament, entries, report,
    restart() { treasury.close(); return treasury = open(); } });
}

function snapshot(f, lane = 'its') {
  const { source, target, forward } = routes[lane];
  return { project: PROJECT, obligation: f.award.obligation, lane, direction: 'forward', purpose: 'verified-obligation',
    at: f.now, dueAt: END, source, target, route: forward, ready: true,
    sourceAvailable: '30000000', targetAvailable: (2n * BigInt(target.unit)).toString(), uncovered: target.unit,
    fees: { [lane === 'its' ? 'stellar-relay' : 'stellar-messaging']: '2', 'stellar-execution': '3', 'sepolia-execution': '4' },
    feeBalances: { [`fixture-${lane}-stellar-fee-purse`]: '5', [`fixture-${lane}-sepolia-fee-purse`]: '4' } };
}

function prepare(f) {
  f.award.observe(f.principals.observer, snapshot(f));
  return f.award.propose(f.principals.proposer);
}

const consentRoles = ['its:sponsor', 'its:recipient', 'stellar:asset-signer', 'stellar:fee-signer', 'sepolia:fee-signer'];

function approve(f, planId, id, expiresAt = END) {
  const { award, principals: p } = f;
  award.grant(p.owner, { id, planId, issuedAt: f.now, expiresAt });
  for (const role of consentRoles) award.consent(p[role], id, planId);
}

function reserveAward(f, grantId) {
  const { award, principals: p } = f;
  award.publishResult(p.observer, f.report);
  f.now = CLOSE;
  const { planId, operation } = prepare(f);
  approve(f, planId, grantId);
  award.reserve(p.operator, planId, grantId);
  return { planId, operation };
}

function cancelUnspentReservation(f, operation, { stopped = false } = {}) {
  const { principals: p } = f;
  const reopened = f.restart();
  assert.deepEqual(reopened.status(p.auditor, operation), { stopped, legs: [{ leg: 'forward', status: 'reserved' }] });
  reopened.cancel(p.operator, operation, 'forward');
  assert.deepEqual(f.restart().status(p.auditor, operation), { stopped, legs: [{ leg: 'forward', status: 'cancelled' }] });
}

// Independent fixture snapshots: fixed account balances and metered synthetic fees.
// The envelope supplies expected receipt coordinates, not the fixture's measured effects.
function receipts(envelope, observedAt, delivered) {
  const { plan, sourceTx, destinationTx, message, dispatch } = envelope;
  const balance = (endpoint, transaction, before, after) => ({ account: endpoint.account, network: endpoint.network,
    epoch: endpoint.epoch, asset: endpoint.asset, operation: plan.operation, transaction, message, final: true,
    before, after, spendable: true });
  const charged = { 'stellar-relay': '2', 'stellar-execution': '3', 'sepolia-execution': delivered ? '4' : '0' };
  return { dispatch, observedAt, source: balance(routes.its.source, sourceTx, '30000000', '20000000'),
    destination: delivered ? balance(routes.its.target, destinationTx, '20000000', '30000000') : null,
    packet: { id: message, state: delivered ? 'delivered' : 'pending', sourceTransaction: sourceTx,
      destinationTransaction: delivered ? destinationTx : null, route: routes.its.forward,
      raw: null, consumed: delivered, attested: null },
    fees: Object.fromEntries(plan.fees.map(({ kind, network, payer }) => [kind, { network, payer,
      epoch: `fixture-${network}-1`, transaction: network === 'stellar' ? sourceTx : destinationTx,
      dispatch, final: true, amount: charged[kind] }])) };
}

test('only the exact predeclared eligible first place can produce one reserved and reconciled obligation', async t => {
  const f = await fixture(t);
  const { award, report, principals: p, treasury } = f;
  const changed = structuredClone(report);
  changed.legs[0].finish.winner = 'L';
  assert.throws(() => award.publishResult(p.observer, changed), /Invalid tournament evidence/);
  const { tournamentId, rules, entries, legs, qualifications } = structuredClone(report);
  legs[0].elapsedMs++;
  const forgedDigest = createHash('sha256').update(JSON.stringify({ tournamentId, rules, entries, legs })).digest('hex');
  for (const row of qualifications) row.resultsDigest = forgedDigest;
  assert.throws(() => award.publishResult(p.observer, { ...report, legs, qualifications }), /Not eligible/);
  award.publishResult(p.observer, report);
  assert.throws(() => award.publishResult(p.observer, report), /Duplicate result/);
  f.now = CLOSE - 1;
  assert.throws(() => award.dispatch(p.operator, 'plan', 'grant'), /window remains open/);
  award.openChallenge(p.observer, 'question');
  f.now = CLOSE;
  assert.throws(() => prepare(f), /unresolved or upheld/);
  assert.throws(() => award.resolveChallenge(p.operator, 'question', 'cleared'), /Independent award observer/);
  award.resolveChallenge(p.observer, 'question', 'cleared');
  f.now++;
  const { planId, operation, credit } = prepare(f);
  assert.equal(credit, '10000000');
  assert.throws(() => treasury.observe(p.observer, snapshot(f, 'oft')), /already bound to a different adapter/);
  treasury.grant(p.owner, { id: 'reserve-only', planId, project: PROJECT, artifact: ARTIFACT, exercise: EXERCISE,
    issuedAt: f.now, expiresAt: END, fixtureEndsAt: END });
  for (const role of consentRoles) treasury.consent(p[role], 'reserve-only', planId);
  assert.throws(() => award.reserve(p.operator, planId, 'reserve-only'), /Fresh exact grant/);
  approve(f, planId, 'approved');
  approve(f, planId, 'duplicate');
  assert.equal(award.reserve(p.operator, planId, 'approved').status, 'reserved');
  assert.throws(() => award.reserve(p.operator, planId, 'duplicate'), /prior reservation/);
  award.openChallenge(p.observer, 'late-finding');
  assert.throws(() => f.declare({ awardId: 'other-award',
    resultDueAt: CLOSE + 10, disputeEndsAt: CLOSE + 20 }), /before tournament play/);
  assert.throws(() => award.dispatch(p.operator, planId, 'approved'), /unresolved or upheld/);
  assert.deepEqual(treasury.status(p.auditor, operation).legs, [{ leg: 'forward', status: 'reserved' }]);
  const prior = snapshot(f);
  f.now++;
  assert.throws(() => award.observe(p.observer, { ...snapshot(f), target: { ...prior.target, account: 'replaced' } }),
    /unresolved or upheld/);
  award.resolveChallenge(p.observer, 'late-finding', 'cleared');
  award.observe(p.observer, prior);
  assert.throws(() => award.dispatch(p.operator, planId, 'approved'), /no longer matches fresh treasury evidence/);
  f.now++;
  award.observe(p.observer, snapshot(f));
  assert.throws(() => award.dispatch(p.operator, planId, 'duplicate'), /exact reservation/);
  assert.throws(() => award.dispatch(p.owner, planId, 'approved'), /role required/);
  const old = snapshot(f);
  f.now++;
  const invalid = snapshot(f);
  invalid.fees['stellar-execution'] = '1000001';
  assert.throws(() => award.observe(p.observer, invalid), /Per-action fee cap exceeded/);
  award.observe(p.observer, old);
  assert.throws(() => award.dispatch(p.operator, planId, 'approved'), /no longer matches fresh treasury evidence/);
  f.now++;
  award.observe(p.observer, snapshot(f));
  const envelope = award.dispatch(p.operator, planId, 'approved');
  assert.throws(() => award.dispatch(p.operator, planId, 'approved'), /not dispatchable/);
  f.now = END + 1;
  const reopened = f.restart();
  assert.deepEqual(reopened.status(p.auditor, operation).legs, [{ leg: 'forward', status: 'unknown' }]);
  assert.throws(() => reopened.cancel(p.operator, operation, 'forward'), /never-dispatched reservation/);
  const pending = reopened.recordSettlement(p.observer, operation, 'forward', receipts(envelope, f.now, false));
  assert.equal(reopened.reconcile(p.operator, operation, 'forward', pending).status, 'held');
  f.now++;
  const delivered = receipts(envelope, f.now, true);
  assert.throws(() => reopened.recordSettlement(p.observer, operation, 'forward', {
    ...delivered, destination: { ...delivered.destination, transaction: 'unrelated-credit' },
  }), /receipt does not match/);
  const proof = reopened.recordSettlement(p.observer, operation, 'forward', delivered);
  assert.equal(reopened.audit(p.auditor, operation, 'forward', proof).spendableCredit, '10000000');
  assert.deepEqual(reopened.status(p.auditor, operation).legs, [{ leg: 'forward', status: 'held' }]);
  assert.equal(reopened.reconcile(p.operator, operation, 'forward', proof).status, 'credited');
  assert.equal(reopened.reconcile(p.operator, operation, 'forward', proof).status, 'credited');
  assert.throws(() => reopened.reserve(p.operator, planId, envelope.grantId), /one reservation/);
});

test('a completed tournament cannot have an award declared after the standings are known', async t => {
  const f = await fixture(t, { predeclare: false });
  assert.throws(() => f.declare(), /before tournament play/);
});

for (const [options, mismatch] of [[{ both: true }, /no unique eligible/], [{ wrongPayee: true }, /payee does not match/]]) {
  test(`hold ${options.both ? 'two eligible joint firsts' : 'an incompatible predeclared payee'}`, async t => {
    const f = await fixture(t, options);
    assert.throws(() => f.award.publishResult(f.principals.observer, f.report), mismatch);
    f.now = CLOSE;
    assert.throws(() => f.award.publishResult(f.principals.observer, f.report), /closed result window/);
    assert.throws(() => prepare(f), /no authoritative result/);
  });
}

test('dispatch rechecks payee, fee evidence, exact expiry, and live tournament authority after reservation', async t => {
  const f = await fixture(t);
  const { award, treasury, principals: p } = f;
  award.publishResult(p.observer, f.report);
  f.now = CLOSE;
  const { planId, operation } = prepare(f);
  approve(f, planId, 'exact', CLOSE + 5);
  award.reserve(p.operator, planId, 'exact');
  const old = snapshot(f);
  f.now++;
  assert.throws(() => award.observe(p.observer, { ...snapshot(f), target: { ...old.target, account: 'replaced' } }), /fixed obligation, payee/);
  assert.throws(() => award.dispatch(p.operator, planId, 'exact'), /no current approved award proposal/);
  award.observe(p.observer, old);
  assert.throws(() => award.dispatch(p.operator, planId, 'exact'), /no longer matches fresh treasury evidence/);
  award.observe(p.observer, snapshot(f));
  assert.throws(() => award.dispatch(p.operator, planId, 'exact'), /no longer matches fresh treasury evidence/);
  f.now++;
  const changed = snapshot(f);
  changed.fees['stellar-execution'] = '2';
  award.observe(p.observer, changed);
  assert.throws(() => award.dispatch(p.operator, planId, 'exact'), /no longer matches fresh treasury evidence/);
  f.now++;
  award.observe(p.observer, snapshot(f));
  f.now = CLOSE + 5;
  assert.throws(() => award.dispatch(p.operator, planId, 'exact'), /Fresh exact grant/);
  f.tournament.dispute(f.entries[1]);
  assert.throws(() => award.dispatch(p.operator, planId, 'exact'), /Not eligible/);
  treasury.cancel(p.operator, operation, 'forward');
  assert.deepEqual(treasury.status(p.auditor, operation).legs, [{ leg: 'forward', status: 'cancelled' }]);
});

test('an upheld challenge is final and fresh evidence cannot unblock the reserved award', async t => {
  const f = await fixture(t);
  const { award, principals: p } = f;
  const grantId = 'upheld-award';
  const { planId, operation } = reserveAward(f, grantId);
  award.openChallenge(p.observer, 'finding');
  award.resolveChallenge(p.observer, 'finding', 'upheld');
  assert.throws(() => award.openChallenge(p.observer, 'finding'), /New award challenge identity/);
  assert.throws(() => award.resolveChallenge(p.observer, 'finding', 'cleared'), /open challenge and a final disposition/);
  award.openChallenge(p.observer, 'separate-finding');
  award.resolveChallenge(p.observer, 'separate-finding', 'cleared');

  assert.throws(() => award.dispatch(p.operator, planId, grantId), /unresolved or upheld/);
  f.now++;
  assert.throws(() => award.observe(p.observer, snapshot(f)), /unresolved or upheld/);
  assert.throws(() => award.propose(p.proposer), /unresolved or upheld/);
  assert.throws(() => award.dispatch(p.operator, planId, grantId), /unresolved or upheld/);
  cancelUnspentReservation(f, operation);
});

test('recipient withdrawal during a challenge still blocks the reserved award after clearance', async t => {
  const f = await fixture(t);
  const { award, principals: p } = f;
  const grantId = 'withdrawn-award';
  const { planId, operation } = reserveAward(f, grantId);
  award.openChallenge(p.observer, 'finding');
  assert.throws(() => award.dispatch(p.operator, planId, grantId), /unresolved or upheld/);
  award.withdraw(p['its:recipient'], grantId, planId);
  award.resolveChallenge(p.observer, 'finding', 'cleared');

  f.now++;
  award.observe(p.observer, snapshot(f));
  assert.throws(() => award.dispatch(p.operator, planId, grantId), /must consent/);
  cancelUnspentReservation(f, operation);
});

test('owner Stop blocks an already reserved award and survives reopening', async t => {
  const f = await fixture(t);
  const { award, treasury, principals: p } = f;
  const grantId = 'stopped-award';
  const { planId, operation } = reserveAward(f, grantId);
  treasury.stop(p.owner);
  assert.throws(() => award.dispatch(p.operator, planId, grantId), /Treasury is stopped/);
  cancelUnspentReservation(f, operation, { stopped: true });
});
