import assert from 'node:assert/strict';
import test from 'node:test';
import { exercise, first, next, second, interrupted, delta } from './exercise.mjs';
import { project } from './projection.mjs';
import { reconcile, fingerprint } from './reconcile.mjs';

test('one Beacon decision needs two bounded authorizations and an independent room acknowledgement', async t => {
  const f = await exercise(t);
  const { operator, player, sponsor, provider, auditor } = f.roles;
  const offer = f.service.offer(player, first.grantId);
  assert.equal(offer.maximumLiabilityStroops, '35');
  assert.equal(offer.tariff, 'xlm-stroops-tokens-v1');
  assert.equal(offer.canStop, true);
  assert.throws(() => f.service.read(player), /role/);
  assert.throws(() => f.service.read({}), /role/);
  assert.throws(() => f.service.exportEvidence(sponsor), /role/);
  assert.throws(() => f.service.consent(auditor, first.grantId), /role/);
  await assert.rejects(f.service.issue(operator, first), /consent/);
  f.consent(first);
  const one = await f.service.issue(operator, first);
  assert.throws(() => f.service.observe(player, one, delta(one)), /role/);
  assert.throws(() => f.service.observe(provider, one, { ...delta(one), servedModel: 'other' }), /binding/);
  f.service.observe(provider, one, delta(one));
  await assert.rejects(f.service.issue(operator, next(one)), /continuation/);
  f.confirm(one);
  const two = await f.measure(next(one));
  f.confirm(two);
  await assert.rejects(f.service.deliver(operator, two, 'hold'), /result/);
  assert.equal(await f.service.deliver(operator, two, 'push'), 'unknown');
  const pending = f.service.exportEvidence(operator);
  assert.equal(reconcile(...inputs(pending)).game.unknown, 1);
  await f.restart();
  await assert.rejects(f.service.deliver(operator, two, 'push'), /claimed/);
  assert.equal(await f.service.reconcileEffect(operator, two), 'unknown');
  const id = pending.report.attempts[0].effect.submissionId;
  f.room.report(id);
  assert.equal(await f.service.reconcileEffect(operator, two), 'accepted');
  assert.deepEqual(f.room.effects(), [[id, 'Left:1']]);
  const report = f.service.read(sponsor);
  assert.equal(report.viewer, 'sponsor');
  assert.equal(report.attempts[0].effect.status, 'accepted');
  assert.equal(report.charges.authorizedStroops, '35');
  assert.equal(report.charges.signedStroops, null);
  assert.equal(report.charges.paidStroops, null);
  assert.deepEqual(report.attempts[0].increments.map(row => row.cumulativeStroops), ['20', '35']);
  assert.equal(JSON.stringify(report).includes(f.room.client.memberId), false);
});

const inputs = ({ report, observations }) => [report, observations, fingerprint(observations)];

test('native-style continuation liability reconciles before service, across an unknown handoff and after confirmation', async t => {
  const f = await exercise(t);
  const { operator, provider, signer, observer, sponsor } = f.roles;
  const { expiresAt } = f.service.offer(sponsor, first.grantId);
  f.consent(first);
  const one = await f.service.issue(operator, first);
  f.meter.holdContinuation(operator, one);
  const held = () => f.service.exportEvidence(operator);
  function verify(cut, phase, heldStroops, authorizedStroops) {
    const result = reconcile(...inputs(cut));
    assert.deepEqual([result.charges.heldStroops, result.charges.authorizedStroops], [heldStroops, authorizedStroops]);
    const [attempt] = result.attempts;
    assert.deepEqual(attempt.increments.map(row => [row.stepId, row.phase]), [[one.stepId, phase]]);
    assert.deepEqual(result.continuations.holds, [{ decisionId: one.decisionId, grantId: one.grantId,
      expiresAt, afterStepId: one.stepId, nextSequence: 2, heldStroops: '15' }]);
  }
  verify(held(), 'issued', '35', '0');
  assert.equal(Object.hasOwn(f.service.read(sponsor), 'continuations'), false);
  f.service.observe(provider, one, delta(one));
  const intent = f.meter.beginAuthorization(signer, one);
  f.meter.checkAuthorization(signer, intent);
  const unknown = held();
  verify(unknown, 'authorization-unknown', '35', '0');
  await f.restart();
  assert.deepEqual(held(), unknown);
  assert.throws(() => f.meter.checkAuthorization(signer, intent), /already used/);
  await assert.rejects(f.service.issue(operator, next(one)), /preceding authorization/);
  const confirmation = { authorizationId: intent.authorizationId, evidenceId: 'first-confirmation', result: 'confirmed' };
  f.meter.recordAuthorization(observer, intent, confirmation);
  verify(held(), 'authorization-unknown', '35', '0');
  f.meter.reconcileAuthorization(operator, intent, confirmation);
  const confirmed = held();
  verify(confirmed, 'authorized', '15', '20');

  for (const substitute of [
    o => {
      const hold = o.book.continuations.holds[0];
      hold.grantId = 'alternate-grant';
      o.terms.grants.push({ grantId: hold.grantId, decisionId: hold.decisionId, expiresAt });
      o.consents.push({ grantId: hold.grantId, sponsor: true, player: true });
    },
    o => { o.book.continuations.holds[0].decisionId = second.decisionId; },
    o => { o.book.continuations.holds[0].afterStepId = '0'.repeat(32); },
    o => { o.book.continuations.holds[0].nextSequence++; },
    o => { o.book.continuations.holds[0].expiresAt++; },
    o => { o.book.continuations.asOf = o.book.continuations.holds[0].expiresAt; },
    o => { o.book.continuations.holds[0].heldStroops = o.book.heldStroops = '14'; },
    o => { o.book.continuations.holds.push(o.book.continuations.holds[0]); o.book.heldStroops = '30'; },
    o => { delete o.book.continuations; },
  ]) {
    const copy = structuredClone(confirmed.observations);
    substitute(copy);
    assert.throws(() => reconcile(project(copy, 'operator'), copy, fingerprint(copy)), /Invalid or incomplete local service evidence/);
  }
  const omitted = structuredClone(confirmed.observations);
  delete omitted.book.continuations;
  omitted.book.heldStroops = '0';
  assert.throws(() => reconcile(project(omitted, 'operator'), omitted, fingerprint(confirmed.observations)),
    /Invalid or incomplete local service evidence/);

  const two = await f.service.issue(operator, next(one));
  const transferred = held();
  const result = reconcile(...inputs(transferred));
  assert.equal(result.charges.heldStroops, '15');
  assert.deepEqual(result.attempts[0].increments.map(row => [row.stepId, row.phase]), [[one.stepId, 'authorized'], [two.stepId, 'issued']]);
  assert.equal(Object.hasOwn(result, 'continuations'), false);
  assert.equal(Object.hasOwn(transferred.observations.book, 'continuations'), false);
});

for (const refusal of ['pending_effect', 'closed', 'illegal_choice']) {
  test(`room refusal ${refusal} is terminal without claiming a journal event or a late provider result`, async t => {
    const f = await exercise(t);
    const { operator, provider } = f.roles;
    await f.room.next();
    f.consent(second);
    const step = await f.service.issue(operator, second);
    const choice = refusal === 'illegal_choice' ? 'jump' : 'push';
    f.service.observe(provider, step, { ...delta(step), choice });
    f.confirm(step);
    if (refusal === 'pending_effect') {
      const { result } = await f.room.client.request('snapshot', {});
      await f.room.client.request('action', { ...result.authority, revision: result.revision, key: 'other-play', choice: 'hold' });
    }
    if (refusal === 'closed') await f.room.close();
    assert.equal(await f.service.deliver(operator, step, choice), 'rejected');
    if (refusal !== 'closed') await f.restart();
    const { report, observations } = f.service.exportEvidence(operator);
    const result = reconcile(report, observations, fingerprint(observations));
    assert.deepEqual(result.attempts[0].effect, { status: 'rejected', submissionId: null, disposition: refusal, late: false });
    assert.equal(result.game.rejected, 1);
    assert.equal(result.game.unknown, 0);
    assert.equal(result.charges.authorizedStroops, '6');
    await assert.rejects(f.service.deliver(operator, step, choice), /claimed/);
    observations.effects[0].submissionId = 'unrelated-event';
    observations.effects[0].outcome = 'applied';
    assert.throws(() => reconcile(report, observations, fingerprint(observations)));
  });
}

test('a measured but unapplied result survives restart, Stop and a late response without blocking free play', async t => {
  const f = await exercise(t);
  const { operator, sponsor, signer, player, provider } = f.roles;
  f.consent(first);
  const one = await f.measure(first);
  f.confirm(one);
  const two = await f.measure(next(one));
  await f.restart();
  await assert.rejects(f.service.deliver(operator, two, 'push'), /Unconfirmed/);
  f.service.stop(player);
  await f.restart();
  assert.equal(await f.service.deliver(operator, two, 'push'), 'late');
  assert.throws(() => f.meter.beginAuthorization(signer, two), /stopped/);
  assert.throws(() => f.service.observe(provider, two, delta(two)), /stopped/);
  await assert.rejects(f.service.issue(operator, first), /stopped/);
  assert.equal(f.service.offer(sponsor, first.grantId).stopped, true);
  const result = reconcile(...inputs(f.service.exportEvidence(operator)));
  assert.equal(result.game.notSubmitted, 1);
  assert.equal(result.attempts[0].effect.late, true);
  assert.deepEqual([result.charges.measuredStroops, result.charges.authorizedStroops, result.charges.heldStroops], ['35', '20', '0']);
  assert.deepEqual(f.room.effects(), []);
  assert.equal((await f.room.freePlay()).status, 'applied');
  assert.equal(f.service.read(operator).attempts[0].effect.status, 'not-submitted');
});

test('unknown signing remains a hold across Stop until the observer and operator reconcile the original intent', async t => {
  const f = await exercise(t);
  const { signer, operator, observer, sponsor, auditor } = f.roles;
  f.consent(first);
  const one = await f.measure(first);
  const intent = f.meter.beginAuthorization(signer, one);
  f.meter.checkAuthorization(signer, intent);
  f.service.stop(sponsor);
  await f.restart();
  const held = reconcile(...inputs(f.service.exportEvidence(operator)));
  assert.equal(held.charges.heldStroops, '20');
  assert.equal(held.charges.authorizedStroops, '0');
  assert.equal(held.charges.signedStroops, null);
  assert.throws(() => f.meter.checkAuthorization(signer, intent), /stopped/);
  const outcome = { authorizationId: one.stepId, result: 'confirmed', evidenceId: 'controlled-observer' };
  assert.throws(() => f.meter.recordAuthorization(operator, intent, outcome), /role/);
  assert.throws(() => f.meter.reconcileAuthorization(operator, intent, outcome), /observation/);
  f.meter.recordAuthorization(observer, intent, outcome);
  assert.throws(() => f.meter.reconcileAuthorization(auditor, intent, outcome), /role/);
  f.meter.reconcileAuthorization(operator, intent, outcome);
  assert.throws(() => f.meter.reconcileAuthorization(operator, intent, outcome));
  assert.equal(f.service.read(sponsor).charges.authorizedStroops, '20');
  await assert.rejects(f.service.issue(operator, next(one)), /stopped/);
  assert.equal((await f.room.freePlay()).status, 'applied');
});

test('expired room decision is refused, not mistaken for an acknowledged effect or a free retry', async t => {
  const f = await exercise(t);
  const { operator } = f.roles;
  await f.room.next();
  f.consent(second);
  const step = await f.measure(second);
  f.confirm(step);
  await f.room.next();
  assert.equal(await f.service.deliver(operator, step, 'push'), 'rejected');
  await f.restart();
  const result = reconcile(...inputs(f.service.exportEvidence(operator)));
  assert.equal(result.game.rejected, 1);
  assert.equal(result.charges.authorizedStroops, '6');
  assert.equal(result.attempts[0].effect.submissionId, null);
  assert.deepEqual(f.room.effects(), []);
  await assert.rejects(f.service.deliver(operator, step, 'push'), /claimed/);
  f.consent(interrupted);
  const issued = await f.service.issue(operator, interrupted);
  f.meter.recordDiscard(f.roles.observer, issued, 'independently-discarded');
  f.meter.discardStep(operator, issued, 'independently-discarded');
  assert.throws(() => f.service.observe(f.roles.provider, issued, delta(issued)), /issued/);
  assert.equal(reconcile(...inputs(f.service.exportEvidence(operator))).charges.heldStroops, '0');
});

test('exact disjoint fixture costs, unpriced lines and independent evidence pin defeat substitutions', async t => {
  const f = await exercise(t);
  const { operator, provider } = f.roles;
  f.consent(first);
  const one = await f.service.issue(operator, first);
  for (const bad of [
    { providerId: 'other' }, { mode: 'final-total' }, { stepId: 'wrong' }, { actualInvoice: '0.01' },
    { usage: { ...delta(one).usage, cacheReadTokens: '10' } },
    { reportedChargesUsd: { ...delta(one).reportedChargesUsd, other: null } },
    { reportedChargesUsd: { ...delta(one).reportedChargesUsd, input: { rate: '0.02', charge: '0.140000000000000001' } } },
  ]) assert.throws(() => f.service.observe(provider, one, { ...delta(one), ...bad }));
  f.service.observe(provider, one, delta(one));
  f.confirm(one);
  const two = await f.measure(next(one));
  f.confirm(two);
  await f.service.deliver(operator, two, 'push');
  const submission = f.service.read(operator).attempts[0].effect.submissionId;
  f.room.report(submission);
  await f.service.reconcileEffect(operator, two);
  await f.room.next();
  f.consent(second);
  await f.measure(second);
  const { report, observations } = f.service.exportEvidence(operator);
  const pin = fingerprint(observations);
  const { attempts: [{ costs }, incomplete] } = reconcile(report, observations, pin);
  assert.equal(costs.catalogEstimateUsd, '0.225');
  assert.equal(costs.providerReportedUsd, '0.348');
  assert.equal(costs.collectibleUsd, null);
  assert.equal(incomplete.costs.catalogEstimateUsd, '0.04');
  assert.equal(incomplete.costs.providerReportedUsd, null);
  assert.equal(costs.otherCosts.find(line => line.kind === 'bundledCompute').lineCost, null);
  for (const change of [
    r => { r.viewer = 'sponsor'; }, r => { r.attempts[0].providerId = 'self-report'; },
    r => { r.attempts[1].costs.collectibleUsd = '0.04'; },
    r => { r.attempts[1].costs.providerReportedUsd = '0.04'; },
    r => { r.attempts[0].costs.reported.push(r.attempts[0].costs.reported[0]); },
    r => { r.attempts[0].effect.submissionId = 'substitution'; },
    r => { r.attempts[0].increments.reverse(); }, r => { r.charges.paidStroops = '35'; },
  ]) {
    const copy = structuredClone(report);
    change(copy);
    assert.throws(() => reconcile(copy, observations, pin));
  }
  for (const change of [
    o => { o.terms.roomId = 'another'; }, o => { o.book.steps[0].measurement.providerId = 'other'; },
    o => { o.book.steps[1].authorization.cumulativeStroops = '55'; },
    o => { o.book.steps[1].authorizationEvidenceId = o.book.steps[0].authorizationEvidenceId; },
    o => { o.effects[0].generation++; }, o => { o.consents[0].player = false; },
    o => { o.effects.pop(); }, o => { o.book.steps.splice(0, 1); },
    o => { o.rpcHistory = []; }, o => { o.terms.service.mode = 'local-sdk-wasm'; },
  ]) {
    const copy = structuredClone(observations);
    change(copy);
    assert.throws(() => reconcile(report, copy, fingerprint(copy)));
  }
  const substituted = structuredClone(observations);
  substituted.effects[0].submissionId = 'substitution';
  report.attempts[0].effect.submissionId = 'substitution';
  assert.throws(() => reconcile(report, substituted, pin));
});
