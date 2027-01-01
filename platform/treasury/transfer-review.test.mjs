import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ARTIFACT, EXERCISE, PROJECT } from './index.mjs';
import { digest } from './policy.mjs';
import { consentRoles, journalFixture, receipts, snapshot } from './rehearsal-fixtures.mjs';
import { openTransferReview } from './transfer-review.mjs';
import { evidenceContinuity, inspectSettlement } from './settlement.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'transfer-review-'));
  const f = journalFixture(join(dir, 'journal.db'));
  function open() {
    return openTransferReview({ path: f.path, principals: f.roles, clock: () => f.now });
  }
  f.review = open();
  f.reopen = () => { f.review.close(); f.open(); f.review = open(); };
  t.after(() => { f.review.close(); f.close(); rmSync(dir, { recursive: true, force: true }); });
  return f;
}

function prepare(f, lane, key = lane) {
  const { host, roles, now } = f;
  const request = { obligation: `reserve-${key}`, lane, direction: 'forward' };
  host.observe(roles.observer, snapshot(lane, request.obligation, now));
  const plan = host.propose(roles.proposer, request);
  const { operation, planId, direction } = plan;
  const grantId = `grant-${key}`;
  host.grant(roles.owner, { id: grantId, planId, project: PROJECT, exercise: EXERCISE, artifact: ARTIFACT,
    issuedAt: now, expiresAt: now + 60_000, fixtureEndsAt: now + 300_000 });
  for (const role of consentRoles(plan)) host.consent(roles[role], grantId, planId);
  host.reserve(roles.operator, planId, grantId);
  const identity = { operation, planId, direction, sourceEpoch: plan.source.epoch, destinationEpoch: plan.target.epoch };
  const provenance = 'synthetic';
  const sourceTx = digest('public-source', key);
  const terms = { ...identity, grantId, lane, provenance, artifactDigest: digest('artifact'), laneDigest: digest(lane),
    sourceTx, approvalTx: lane === 'cctp' ? digest('approval', key) : null, envelopeDigest: digest('input', key), selectedAt: now };
  const reviewDigest = digest(terms);
  const fees = destinationTx => Object.fromEntries(plan.fees.filter(fee => fee.max !== '0' &&
    (fee.network === plan.source.network || destinationTx)).map(({ kind, network, payer }) => {
    const source = network === plan.source.network;
    return [kind, { network, payer, epoch: source ? identity.sourceEpoch : identity.destinationEpoch,
      transaction: kind.endsWith('-approval') ? terms.approvalTx : source ? sourceTx : destinationTx,
      amount: '1', final: true }];
  }));
  const pending = { ...identity, sourceTx, provenance, evidenceDigest: digest('pending', key), packetId: digest('packet', key),
    sourceAt: now, sourceDigest: digest('source-receipt', key), destinationAt: null, fees: fees(null),
    status: 'pending', destinationTx: null, externallyVerified: false, transferPass: false };
  const destinationTx = digest('recipient', key);
  const final = { ...pending, status: 'observed', destinationTx, destinationAt: now + 1, fees: fees(destinationTx),
    evidenceDigest: digest('observed', key) };
  return { terms, pending, final,
    bind: () => f.review.bind(roles.owner, terms, reviewDigest),
    dispatch: () => f.host.dispatch(roles.operator, planId, grantId),
    observe: value => f.review.observeReference(roles.observer, planId, reviewDigest, value),
    inspect: () => f.review.inspect(roles.auditor, planId, reviewDigest) };
}

for (const lane of ['cctp', 'its']) {
  test(`${lane} original coordinates survive interruption, Stop and expiry without creating settlement credit`, t => {
    const f = fixture(t);
    const cut = prepare(f, lane);
    assert.throws(() => f.review.bind(f.roles.proposer, cut.terms, digest(cut.terms)), /Owner/);
    assert.throws(() => f.review.bind(f.roles.owner, { ...cut.terms, sourceTx: digest('different') }, digest(cut.terms)), /approved/);
    const relabeled = { ...cut.terms, provenance: 'external-assertions' };
    assert.throws(() => f.review.bind(f.roles.owner, relabeled, digest(relabeled)), /approved/);
    cut.bind();
    assert.throws(() => cut.observe(cut.pending), /dispatched/);
    f.reopen();
    assert.deepEqual(cut.inspect().terms, cut.terms);
    assert.throws(() => cut.bind(), /reservation/);
    const simulated = cut.dispatch();
    for (const value of [simulated.dispatch, simulated.message, simulated.sourceTx, simulated.destinationTx]) {
      for (const field of ['packetId', 'sourceDigest', 'evidenceDigest']) {
        assert.throws(() => cut.observe({ ...cut.pending, [field]: value }), /simulated/);
      }
    }
    assert.throws(() => cut.observe({ ...cut.pending, packetId: cut.terms.sourceTx }), /simulated/);
    assert.equal(cut.inspect().evidence, null);
    assert.throws(() => cut.observe({ ...cut.pending, sourceEpoch: 'another' }), /Substituted/);
    assert.throws(() => cut.observe({ ...cut.pending, sourceAt: f.now - 1 }), /window/);
    assert.throws(() => cut.observe(cut.final), /window/);
    assert.throws(() => cut.observe({ ...cut.pending, fees: {} }), /fee/);
    for (const change of [{ payer: 'other' }, { final: false }, { transaction: digest('other') }, { amount: '999999999999999999' }]) {
      const bad = structuredClone(cut.pending);
      Object.assign(Object.values(bad.fees)[0], change);
      assert.throws(() => cut.observe(bad), /fee/);
    }
    assert.deepEqual(cut.observe(cut.pending), cut.pending);
    f.host.stop(f.roles.owner);
    f.now += 900_000;
    f.reopen();
    assert.throws(() => cut.observe({ ...cut.final, packetId: digest('changed') }), /Changed/);
    assert.throws(() => cut.observe({ ...cut.final, sourceDigest: digest('changed-source') }), /Changed/);
    assert.throws(() => cut.observe({ ...cut.final, transferPass: true }), /Substituted/);
    assert.throws(() => cut.observe({ ...cut.final, approval: 'private' }), /Substituted/);
    const changed = structuredClone(cut.final);
    changed.fees[Object.keys(cut.pending.fees)[0]].amount = '2';
    assert.throws(() => cut.observe(changed), /fee/);
    assert.throws(() => cut.observe({ ...cut.final, fees: cut.pending.fees }), /fee/);
    assert.deepEqual(cut.observe(cut.final), cut.final);
    assert.deepEqual(cut.observe(cut.final), cut.final);
    assert.throws(() => cut.observe({ ...cut.final, destinationTx: digest('different') }), /Changed/);
    f.reopen();
    assert.equal(cut.inspect().journalStatus, 'unknown');
    assert.deepEqual(cut.inspect().evidence, cut.final);
    assert.equal(cut.inspect().transferPass, false);
    assert.throws(() => f.review.inspect(f.roles.operator, cut.terms.planId, digest(cut.terms)), /auditor/);
    assert.throws(() => cut.dispatch(), /not dispatchable/);
  });
}

test('the operator cannot also observe evidence, nor can the proposer approve it', t => {
  const f = fixture(t);
  for (const alias of [{ observer: f.roles.operator }, { owner: f.roles.proposer }]) {
    assert.throws(() => openTransferReview({ path: f.path, principals: { ...f.roles, ...alias }, clock: () => f.now }), /Distinct/);
  }
});

test('a later balance cut cannot replace the reserved snapshot even with identical proposal terms', t => {
  const f = fixture(t);
  const cut = prepare(f, 'its');
  const later = snapshot('its', 'reserve-its', f.now);
  later.at = ++f.now;
  later.sourceAvailable = String(BigInt(later.sourceAvailable) + 1n);
  f.host.observe(f.roles.observer, later);
  f.reopen();
  const replaced = { ...cut.terms, selectedAt: f.now };
  assert.throws(() => f.review.bind(f.roles.owner, replaced, digest(replaced)), /reservation/);
  assert.throws(() => cut.bind(), /reservation/);
});

test('an unspent cancellation cannot reassign an envelope, source or approval to another proposal', t => {
  const f = fixture(t);
  const a = prepare(f, 'cctp');
  a.bind();
  f.host.cancel(f.roles.operator, a.terms.operation, 'forward');
  f.now++;
  const b = prepare(f, 'cctp', 'another');
  for (const field of ['sourceTx', 'approvalTx', 'envelopeDigest']) {
    const changed = { ...b.terms, [field]: a.terms[field] };
    assert.throws(() => f.review.bind(f.roles.owner, changed, digest(changed)), /another operation/);
  }
  for (const field of ['sourceEpoch', 'destinationEpoch']) {
    const relabeled = { ...b.terms, sourceTx: a.terms.sourceTx, [field]: 'other-epoch' };
    assert.throws(() => f.review.bind(f.roles.owner, relabeled, digest(relabeled)), /fixture epoch/);
  }
  assert.equal(b.bind().state, 'bound');
});

test('a receipt cannot reuse an earlier lane’s dispatch or simulated approval after restart', t => {
  const f = fixture(t);
  const a = prepare(f, 'cctp');
  a.bind();
  const envelope = a.dispatch();
  const { operation, direction } = a.terms;
  const pending = receipts(envelope.plan, envelope, f.now, 'pending');
  const pendingId = f.host.recordSettlement(f.roles.observer, operation, direction, pending);
  const { sourceId } = evidenceContinuity(pending, inspectSettlement(envelope, pending));
  f.now++;
  const result = receipts(envelope.plan, envelope, f.now, 'delivered');
  const observation = f.host.recordSettlement(f.roles.observer, operation, direction, result);
  f.host.reconcile(f.roles.operator, operation, direction, observation);
  f.now++;
  f.reopen();
  const b = prepare(f, 'its');
  const approval = digest(envelope.dispatch, 'arc-approval');
  const reused = { ...b.terms, sourceTx: approval };
  assert.throws(() => f.review.bind(f.roles.owner, reused, digest(reused)), /simulated/);
  b.bind();
  b.dispatch();
  for (const value of [approval, envelope.dispatch, envelope.message, envelope.sourceTx, envelope.destinationTx,
    pendingId, observation, sourceId]) {
    assert.throws(() => b.observe({ ...b.pending, sourceDigest: value }), /simulated/);
    assert.throws(() => b.observe({ ...b.pending, evidenceDigest: value }), /simulated/);
  }
  assert.deepEqual(b.observe(b.pending), b.pending);
});

test('replacement proposals pin their actual publication time, not observation or reservation time', t => {
  const f = fixture(t);
  const request = { obligation: 'fresh-time', lane: 'its', direction: 'forward' };
  const at = f.now;
  f.host.observe(f.roles.observer, snapshot('its', request.obligation, at));
  f.host.propose(f.roles.proposer, request);
  f.now++;
  const plan = f.host.propose(f.roles.proposer, request);
  const { operation, planId, direction } = plan;
  const grantId = 'new-offer';
  f.host.grant(f.roles.owner, { id: grantId, planId, project: PROJECT, exercise: EXERCISE, artifact: ARTIFACT,
    issuedAt: f.now, expiresAt: f.now + 60_000, fixtureEndsAt: at + 300_000 });
  for (const role of consentRoles(plan)) f.host.consent(f.roles[role], grantId, planId);
  f.now++;
  f.host.reserve(f.roles.operator, planId, grantId);
  f.reopen();
  const bindAt = selectedAt => {
    const terms = { operation, planId, direction, grantId, lane: 'its', sourceEpoch: plan.source.epoch,
      destinationEpoch: plan.target.epoch, provenance: 'synthetic', sourceTx: digest('source'), approvalTx: null,
      artifactDigest: digest('artifact'), laneDigest: digest('lane'), envelopeDigest: digest('review'), selectedAt };
    return f.review.bind(f.roles.owner, terms, digest(terms));
  };
  assert.throws(() => bindAt(at), /reservation/);
  assert.throws(() => bindAt(f.now), /reservation/);
  assert.equal(bindAt(at + 1).state, 'bound');
});

test('a rejected owner pin retains the time even when it is invalid before lookup', t => {
  const f = fixture(t);
  const cut = prepare(f, 'its');
  f.now += 60_000;
  assert.throws(() => f.review.bind(f.roles.owner, cut.terms, digest('wrong')), /approved/);
  f.reopen();
  f.now--;
  assert.throws(cut.bind, /backwards/);
});

test('unknown plan refusals retain the trusted clock after restart', t => {
  const f = fixture(t);
  const cut = prepare(f, 'its');
  cut.bind();
  cut.dispatch();
  f.now += 100;
  assert.throws(() => f.review.observeOft(f.roles.observer, digest('missing'), digest('absent'), {}, new Uint8Array()), /reservation/);
  f.reopen();
  f.now--;
  assert.throws(() => cut.observe(cut.pending), /backwards/);
  assert.equal(cut.inspect().evidence, null);
});

test('an expired binding or rejected receipt cannot be retried with a rewound journal clock', t => {
  const f = fixture(t);
  const cut = prepare(f, 'its');
  f.now += 60_000;
  assert.throws(() => cut.bind(), /reservation/);
  f.reopen();
  f.now--;
  assert.throws(() => cut.bind(), /backwards/);
  assert.throws(cut.dispatch, /backwards/);
});

for (const [reason, change] of [
  ['expired', f => { f.now += 60_000; }],
  ['stopped', f => f.host.stop(f.roles.operator)],
  ['withdrawn', (f, terms) => f.host.withdraw(f.roles['its:recipient'], terms.grantId, terms.planId)],
  ['refused', f => f.host.refuseLane(f.roles.observer, 'its', f.now)],
]) {
  test(`a ${reason} grant or preflight cannot bind new transfer coordinates`, t => {
    const f = fixture(t);
    const cut = prepare(f, 'its');
    change(f, cut.terms);
    f.reopen();
    assert.throws(() => cut.bind(), /reservation|consent/);
    assert.throws(() => cut.inspect(), /No matching review/);
  });
}
