import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ARTIFACT, EXERCISE, PROJECT } from './index.mjs';
import { digest } from './policy.mjs';
import { consentRoles, journalFixture, snapshot } from './rehearsal-fixtures.mjs';
import { openTransferReview } from './transfer-review.mjs';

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
  const identity = { operation, planId, direction, sourceEpoch: 'epoch-a', destinationEpoch: 'epoch-b' };
  const provenance = 'synthetic';
  const sourceTx = digest('public-source', key);
  const terms = { ...identity, grantId, lane, provenance, artifactDigest: digest('artifact'), laneDigest: digest(lane),
    sourceTx, approvalTx: lane === 'cctp' ? digest('approval', key) : null, envelopeDigest: digest('input', key), selectedAt: now };
  const reviewDigest = digest(terms);
  const pending = { ...identity, sourceTx, provenance, evidenceDigest: digest('pending', key), packetId: digest('packet', key),
    status: 'pending', destinationTx: null, externallyVerified: false, transferPass: false };
  const final = { ...pending, status: 'observed', destinationTx: digest('recipient', key), evidenceDigest: digest('observed', key) };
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
    cut.bind();
    assert.throws(() => cut.observe(cut.pending), /dispatched/);
    f.reopen();
    assert.deepEqual(cut.inspect().terms, cut.terms);
    assert.throws(() => cut.bind(), /reservation/);
    const simulated = cut.dispatch();
    assert.throws(() => cut.observe({ ...cut.pending, packetId: simulated.message }), /simulated/);
    assert.throws(() => cut.observe({ ...cut.pending, sourceEpoch: 'another' }), /Substituted/);
    assert.deepEqual(cut.observe(cut.pending), cut.pending);
    f.host.stop(f.roles.owner);
    f.now += 900_000;
    f.reopen();
    assert.throws(() => cut.observe({ ...cut.final, packetId: digest('changed') }), /Changed/);
    assert.throws(() => cut.observe({ ...cut.final, transferPass: true }), /Substituted/);
    assert.throws(() => cut.observe({ ...cut.final, approval: 'private' }), /Substituted/);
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
  assert.equal(b.bind().state, 'bound');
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
