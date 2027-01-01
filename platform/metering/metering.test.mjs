import assert from 'node:assert/strict';
import { once } from 'node:events';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import { meteringApprovalDigest } from '@bagle/service-metering';
import { authorizationOutcome as outcome, competingDecision as competing, firstChunk as first, followingChunk as next,
  meteringFixture as fixture, noCharges, providerReport as report, secondDecision as second, syntheticClose, syntheticReturn,
  tokenUsage } from './metering-fixture.mjs';

test('standalone v1 package can reserve and meter without the checkout or room adapters', async t => {
  const root = mkdtempSync(join(tmpdir(), 'standalone-meter-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const name of ['index.mjs', 'core.mjs', 'pricing.mjs', 'registry.mjs', 'package.json', 'metering-fixture.mjs']) {
    copyFileSync(new URL(name, import.meta.url), join(root, name));
  }
  const { meteringFixture } = await import(pathToFileURL(join(root, 'metering-fixture.mjs')));
  const f = meteringFixture(t);
  f.meter.fund(f.sponsor);
  f.consent(f.meter, first.grantId);
  assert.equal(measure(f, first, tokenUsage('10', '2')).measurement.tariffStroops, '20');
});

function measure(f, claim, usage, charges) {
  const reserved = f.meter.reserve(f.operator, claim);
  const step = f.meter.dispatchStep(f.operator, reserved);
  const measurement = f.meter.observe(f.provider, step, report(step, usage, charges));
  return { step, measurement };
}

function authorize(f, step) {
  const intent = f.meter.beginAuthorization(f.signer, step);
  f.meter.checkAuthorization(f.signer, intent);
  const result = outcome(intent);
  f.meter.recordAuthorization(f.observer, intent, result);
  f.meter.reconcileAuthorization(f.operator, intent, result);
  return intent;
}

function fundedInitial(t, overrides, ...otherGrants) {
  const f = fixture(t, overrides);
  const { meter, sponsor, operator } = f;
  meter.fund(sponsor);
  f.consent(meter, first.grantId, ...otherGrants);
  return { ...f, initialStep: meter.dispatchStep(operator, meter.reserve(operator, first)) };
}

test('increments unlock bounded steps of the same generation and a second decision reuses the funded allocation', t => {
  const f = fixture(t);
  const { meter, sponsor, operator, auditor } = f;
  meter.fund(sponsor);
  f.consent(meter, 'grant', 'second');
  const firstStep = measure(f, first, tokenUsage('10', '2'));
  assert.throws(() => meter.reserve(operator, next('not-authorized')), /continuation/);
  const one = authorize(f, firstStep.step);
  assert.deepEqual([one.authorizationSequence, one.incrementStroops, one.previousCumulativeStroops, one.cumulativeStroops],
    [1, '20', '0', '20']);
  const hold = meter.reserve(operator, next(one.authorizationId));
  const issued = meter.dispatchStep(operator, hold);
  assert.throws(() => meter.observe(f.provider, issued, report(firstStep.step, tokenUsage('0', '3'))), /binding/);
  const observed = meter.observe(f.provider, issued, report(issued, tokenUsage('0', '3'), {
    ...noCharges, output: { rate: '0.02', charge: '0.06' },
  }));
  assert.equal(observed.costs.catalogEstimate.total, '0.09');
  assert.equal(observed.costs.providerReported.total, '0.06');
  assert.equal(observed.costs.providerActualInvoice, null);
  const two = authorize(f, issued);
  assert.deepEqual([two.authorizationSequence, two.incrementStroops, two.previousCumulativeStroops, two.cumulativeStroops],
    [2, '15', '20', '35']);
  const other = authorize(f, measure(f, second, tokenUsage('1', '1')).step);
  assert.deepEqual([other.authorizationSequence, other.previousCumulativeStroops, other.cumulativeStroops], [3, '35', '41']);
  assert.equal(meter.snapshot(auditor).authorizedStroops, '41');
});

test('a reopened continuation hold transfers to the next step without adding liability or bypassing its grant', t => {
  const f = fixture(t, {
    capStroops: '35',
    decisions: [
      { decisionId: first.decisionId, generation: first.generation, chunks: [
        { chunkId: first.chunkId, maximumPromptTokens: '10', maximumOutputTokens: '2' },
        { chunkId: next(null).chunkId, maximumPromptTokens: '0', maximumOutputTokens: '3' },
      ] },
      { decisionId: competing.decisionId, generation: competing.generation, chunks: [
        { chunkId: competing.chunkId, maximumPromptTokens: '10', maximumOutputTokens: '2' },
      ] },
    ],
    grants: [first, { ...first, grantId: 'alternate' }, competing].map(({ grantId, decisionId }) => ({ grantId, decisionId, expiresAt: 90 })),
  });
  const { meter, sponsor, operator, auditor, provider } = f;
  meter.fund(sponsor);
  f.consent(meter, 'grant', 'alternate', 'competing');
  const reserved = meter.reserve(operator, first);
  assert.throws(() => meter.holdContinuation(operator, reserved), /issued/);
  const initialStep = meter.dispatchStep(operator, reserved);
  assert.throws(() => meter.holdContinuation(sponsor, initialStep), /role/);
  assert.throws(() => meter.holdContinuation(operator, { ...initialStep, grantId: 'alternate' }), /binding/);
  assert.equal(meter.holdContinuation(operator, initialStep), '15');
  f.initial.close();
  const reopened = f.connect(f.registry());
  const view = () => reopened.snapshot(auditor);
  assert.equal(view().heldStroops, '35');
  assert.deepEqual(view().steps.map(({ stepId, phase }) => [stepId, phase]), [[initialStep.stepId, 'issued']]);
  assert.throws(() => reopened.holdContinuation(operator, initialStep), /already held/);
  assert.throws(() => reopened.reserve(operator, next(initialStep.stepId)), /preceding authorization/);
  reopened.observe(provider, initialStep, report(initialStep, tokenUsage('10', '2')));
  assert.throws(() => reopened.holdContinuation(operator, initialStep), /issued/);
  const one = authorize({ ...f, meter: reopened }, initialStep);
  assert.deepEqual([view().authorizedStroops, view().heldStroops], ['20', '15']);
  assert.throws(() => reopened.reserve(operator, { ...next(one.authorizationId), grantId: 'alternate' }), /same decision, generation and grant/);
  assert.throws(() => reopened.reserve(operator, competing), /cap/);

  const continued = reopened.reserve(operator, next(one.authorizationId));
  assert.equal(view().heldStroops, '15');
  const issued = reopened.dispatchStep(operator, continued);
  assert.throws(() => reopened.holdContinuation(operator, issued), /initial step/);
  reopened.observe(provider, issued, report(issued, tokenUsage('0', '3')));
  const two = authorize({ ...f, meter: reopened }, issued);
  assert.deepEqual([two.previousCumulativeStroops, two.incrementStroops, two.cumulativeStroops], ['20', '15', '35']);
  assert.deepEqual([view().heldStroops, view().authorizedStroops, view().measuredStroops], ['0', '35', '35']);
});

test('a continuation hold that exceeds remaining allocation credit leaves the issued step unchanged', t => {
  const f = fundedInitial(t, { capStroops: '45' }, second.grantId);
  const { meter, operator, auditor, provider, initialStep: issued } = f;
  meter.reserve(operator, second);
  assert.throws(() => meter.holdContinuation(operator, issued), /cap/);
  assert.equal(meter.snapshot(auditor).heldStroops, '31');

  meter.observe(provider, issued, report(issued, tokenUsage('10', '2')));
  const one = authorize(f, issued);
  assert.throws(() => meter.reserve(operator, next(one.authorizationId)), /cap/);
  assert.equal(meter.snapshot(auditor).heldStroops, '11');
});

test('Stop releases the full continuation before it is used, but keeps the issued chunk fenced', t => {
  const f = fundedInitial(t, { capStroops: '40' });
  const { meter, operator, auditor, provider, initialStep } = f;
  meter.holdContinuation(operator, initialStep);
  meter.stop(f.player);
  assert.equal(meter.snapshot(auditor).heldStroops, '20');
  assert.throws(() => meter.observe(provider, initialStep, report(initialStep, tokenUsage('10', '2'))), /stopped/);
  assert.throws(() => meter.reserve(operator, next(initialStep.stepId)), /stopped/);
});

test('Stop releases a held tail after the next chunk takes its share', t => {
  const f = fundedInitial(t, { capStroops: '40' });
  const { meter, operator, auditor, provider, initialStep } = f;
  assert.equal(meter.holdContinuation(operator, initialStep), '20');
  meter.observe(provider, initialStep, report(initialStep, tokenUsage('10', '2')));
  const one = authorize(f, initialStep);
  const continued = meter.dispatchStep(operator, meter.reserve(operator, next(one.authorizationId)));
  assert.equal(meter.snapshot(auditor).heldStroops, '20');
  meter.stop(f.player);
  assert.equal(meter.snapshot(auditor).heldStroops, '15');
  assert.throws(() => meter.observe(provider, continued, report(continued, tokenUsage('0', '3'))), /stopped/);
  meter.recordDiscard(f.observer, continued, 'stopped-continuation');
  meter.discardStep(operator, continued, 'stopped-continuation');
  assert.deepEqual([meter.snapshot(auditor).heldStroops, meter.snapshot(auditor).authorizedStroops], ['0', '20']);
});

test('snapshots do not apply expiry; operator actions expire the hold under its original grant', t => {
  const f = fundedInitial(t, {
    capStroops: '40',
    grants: [first, { ...first, grantId: 'alternate' }, competing].map(({ grantId, decisionId }) =>
      ({ grantId, decisionId, expiresAt: grantId === first.grantId ? 10 : 90 })),
  }, 'alternate', competing.grantId);
  const { meter, operator, auditor, provider, initialStep } = f;
  meter.holdContinuation(operator, initialStep);
  meter.observe(provider, initialStep, report(initialStep, tokenUsage('10', '2')));
  const one = authorize(f, initialStep);
  const before = meter.snapshot(auditor);
  f.setTime(10);
  for (const role of ['operator', 'owner', 'creator', 'sponsor', 'auditor']) {
    assert.deepEqual(meter.snapshot(f[role]), before);
  }
  f.setTime(9);
  assert.throws(() => meter.reserve(operator, competing), /cap/);
  f.setTime(10);
  assert.throws(() => meter.reserve(operator, next(one.authorizationId)), /expired/);
  const expired = meter.snapshot(auditor);
  assert.equal(expired.heldStroops, '0');
  assert.equal(Object.hasOwn(expired, 'continuations'), false);
  f.setTime(9);
  assert.throws(() => meter.reserve(operator, competing), /clock reset/);
  f.setTime(10);
  assert.throws(() => meter.reserve(operator, { ...next(one.authorizationId), grantId: 'alternate' }), /same decision, generation and grant/);
  meter.reserve(operator, competing);
  assert.equal(meter.snapshot(auditor).heldStroops, '20');
});

for (const denial of ['discard', 'absent']) {
  test(`only operator reconciliation of the original ${denial} evidence releases continuation credit`, t => {
    const f = fundedInitial(t, { capStroops: '40' }, competing.grantId);
    const { meter, operator, auditor, provider, signer, observer, initialStep: step } = f;
    meter.holdContinuation(operator, step);
    const view = () => meter.snapshot(auditor);
    let reconcile, evidenceId;
    if (denial === 'discard') {
      evidenceId = 'fenced-continuation';
      meter.recordDiscard(observer, step, evidenceId);
      assert.throws(() => meter.holdContinuation(operator, step), /fenced/);
      reconcile = (actor, id) => meter.discardStep(actor, step, id);
    } else {
      meter.observe(provider, step, report(step, tokenUsage('10', '2')));
      const intent = meter.beginAuthorization(signer, step);
      const result = outcome(intent, 'absent');
      evidenceId = result.evidenceId;
      meter.recordAuthorization(observer, intent, result);
      reconcile = (actor, id) => meter.reconcileAuthorization(actor, intent, { ...result, evidenceId: id });
    }
    assert.equal(view().heldStroops, '40');
    assert.throws(() => reconcile(observer, evidenceId), /role/);
    assert.throws(() => reconcile(operator, 'substituted-evidence'), /observation/);
    assert.throws(() => meter.reserve(operator, competing), /cap/);
    reconcile(operator, evidenceId);
    const resolved = view();
    assert.equal(resolved.heldStroops, '0');
    assert.equal(Object.hasOwn(resolved, 'continuations'), false);
    assert.throws(() => meter.reserve(operator, next(step.stepId)), /preceding authorization/);
    meter.reserve(operator, competing);
    assert.deepEqual([view().heldStroops, view().authorizedStroops], ['20', '0']);
  });
}

test('provider identity, incremental mode, cost integrity and token partitions are enforced', t => {
  const f = fixture(t);
  const { meter, operator, sponsor, provider, player, signer, coder, playerAgent, auditor } = f;
  meter.fund(sponsor);
  f.consent(meter, 'grant');
  const step = meter.dispatchStep(operator, meter.reserve(operator, first));
  const observed = report(step, tokenUsage('10', '2', '2', '1'), {
    input: { rate: '0.02', charge: '0.14' }, cacheRead: null, cacheWrite: null, output: { rate: '0.04', charge: '0.08' },
  });
  for (const actor of [operator, player, signer, coder, playerAgent, { ...provider }]) {
    assert.throws(() => meter.observe(actor, step, observed), /role/);
  }
  assert.throws(() => meter.observe(provider, step, { ...observed, providerId: 'other-provider' }), /Provider/);
  assert.throws(() => meter.observe(provider, step, { ...observed, mode: 'request-metered' }), /incremental/);
  assert.throws(() => meter.observe(provider, step, { ...observed, usage: tokenUsage('0', '0') }), /empty/);
  assert.throws(() => meter.observe(provider, step, { ...observed, usage: tokenUsage('10', '2', '10', '1') }), /overlap/);
  assert.throws(() => meter.observe(provider, step, { ...observed, reportedChargesUsd: { ...noCharges, allInput: null } }), /meters/);
  assert.throws(() => meter.observe(provider, step, { ...observed, usage: tokenUsage('10', '4') }), /bounds/);
  assert.throws(() => meter.observe(provider, step, { ...observed, reportedChargesUsd: { ...observed.reportedChargesUsd,
    input: { rate: '0.02', charge: '0.20' } } }), /charge/);
  const { costs } = meter.observe(provider, step, observed);
  assert.deepEqual(costs.catalogEstimate.lines.map(({ meter, quantity, rate, amount }) => [meter, quantity, rate, amount]),
    [['input', '7', '0.01', '0.07'], ['cacheRead', '2', '0.001', '0.002'], ['cacheWrite', '1', null, null], ['output', '2', '0.03', '0.06']]);
  assert.equal(costs.catalogEstimate.total, null);
  assert.equal(costs.providerReported.total, null);
  assert.deepEqual(costs.providerReported.lines[0], { meter: 'input', unit: 'token', currency: 'USD', provenance: 'synthetic-provider-report',
    evidenceId: observed.evidenceId, quantity: '7', rate: '0.02', amount: '0.14' });
  assert.equal(costs.providerReported.lines[1].amount, null);
  assert.equal(meter.snapshot(auditor).steps[0].measurement.tariffStroops, '20');
  assert.throws(() => meter.observe(provider, step, observed), /issued/);
});

test('grant and chunk replay and overcommit are denied across adapters and restart', t => {
  const f = fixture(t, { capStroops: '35' });
  const { operator, sponsor, auditor, observer, provider, signer, meter, initial } = f;
  const registry = f.registry();
  const other = f.connect(registry);
  assert.throws(() => meter.reserve(operator, first), /funding/);
  assert.throws(() => meter.fund(operator), /role/);
  meter.fund(sponsor);
  assert.throws(() => other.fund(sponsor), /already funded/);
  assert.throws(() => meter.reserve(operator, first), /consent/);
  f.consent(meter, 'grant', 'alternate', 'second', 'competing');
  const reserved = meter.reserve(operator, first);
  assert.throws(() => other.reserve(operator, { ...first, grantId: 'alternate' }), /already claimed/);
  assert.throws(() => other.reserve(operator, { ...first, grantId: 'second' }), /grant/);
  assert.throws(() => other.reserve(operator, competing), /cap/);
  const secondHold = other.reserve(operator, second);
  assert.equal(meter.snapshot(auditor).heldStroops, '31');
  const step = other.dispatchStep(operator, reserved);
  assert.throws(() => meter.dispatchStep(operator, secondHold), /unresolved/);
  assert.throws(() => meter.dispatchStep(operator, reserved), /reserved/);
  meter.observe(provider, step, report(step, tokenUsage('10', '2')));
  const intent = meter.beginAuthorization(signer, step);
  const result = outcome(intent);
  assert.throws(() => meter.checkAuthorization(operator, intent), /role/);
  assert.throws(() => meter.checkAuthorization(signer, { ...intent, chunkId: 'next' }), /binding/);
  meter.checkAuthorization(signer, intent);
  assert.throws(() => other.checkAuthorization(signer, intent), /already used/);
  assert.throws(() => meter.recordAuthorization(operator, intent, result), /role/);
  assert.throws(() => meter.reconcileAuthorization(operator, intent, result), /independent observation/);
  meter.recordAuthorization(observer, intent, result);
  registry.close();
  initial.close();
  const recovered = f.connect(f.registry());
  assert.throws(() => recovered.beginAuthorization(signer, step), /unresolved/);
  assert.throws(() => recovered.dispatchStep(operator, secondHold), /unresolved/);
  assert.throws(() => recovered.checkAuthorization(signer, intent), /already used/);
  assert.equal(recovered.snapshot(auditor).heldStroops, '31');
  assert.throws(() => recovered.recordAuthorization(auditor, intent, result), /role/);
  assert.throws(() => recovered.reconcileAuthorization(auditor, intent, result), /role/);
  assert.throws(() => recovered.reconcileAuthorization(observer, intent, result), /role/);
  for (const changes of [{ authorizationId: 'altered' }, { generation: 'wrong' }, { chunkId: 'next' }, { sequence: 2 }, { cumulativeStroops: '35' }]) {
    assert.throws(() => recovered.reconcileAuthorization(operator, { ...intent, ...changes }, result), /binding/);
  }
  assert.throws(() => recovered.recordAuthorization(observer, intent, { ...result, result: 'absent' }), /different/);
  assert.throws(() => recovered.reconcileAuthorization(operator, intent, { ...result, result: 'absent' }), /independent observation/);
  recovered.recordAuthorization(observer, intent, { ...result });
  recovered.reconcileAuthorization(operator, intent, result);
  assert.throws(() => recovered.reconcileAuthorization(operator, intent, result), /unknown/);
  assert.equal(recovered.snapshot(auditor).authorizedStroops, '20');
  assert.equal(recovered.dispatchStep(operator, secondHold).generation, 'g2');
});

test('Stop denies reserved or late work and reconciles close separately from unused return', t => {
  const f = fixture(t);
  const { meter, sponsor, operator, provider, signer, player, observer, auditor } = f;
  meter.fund(sponsor);
  f.consent(meter, 'grant', 'alternate');
  const one = authorize(f, measure(f, first, tokenUsage('10', '2')).step);
  const sequel = meter.reserve(operator, next(one.authorizationId));
  const recovered = f.connect(f.registry());
  recovered.stop(player);
  assert.throws(() => meter.dispatchStep(operator, sequel), /stopped/);
  assert.throws(() => recovered.observe(provider, sequel, report(sequel, tokenUsage('0', '3'))), /stopped/);
  assert.throws(() => recovered.beginAuthorization(signer, sequel), /stopped/);
  const close = syntheticClose(f, one.authorizationId, '20');
  const returned = syntheticReturn(f, '35');
  assert.throws(() => recovered.reconcileReturn(operator, returned), /close/);
  assert.throws(() => recovered.recordClose(operator, close), /role/);
  assert.throws(() => recovered.reconcileClose(operator, close), /independent observation/);
  assert.throws(() => recovered.recordClose(observer, { ...close, paidStroops: '35' }), /close/);
  assert.throws(() => recovered.recordClose(observer, { ...close, recipientId: 'wrong' }), /recipient/);
  recovered.recordClose(observer, close);
  assert.equal(recovered.snapshot(auditor).paidStroops, null);
  assert.throws(() => recovered.reconcileClose(auditor, close), /role/);
  recovered.reconcileClose(operator, close);
  assert.equal(recovered.snapshot(auditor).returnedStroops, null);
  assert.throws(() => recovered.recordReturn(observer, { ...returned, returnedStroops: '36' }), /return/);
  assert.throws(() => recovered.recordReturn(observer, { ...returned, closeEvidenceId: 'other-close' }), /close/);
  assert.throws(() => recovered.recordReturn(observer, { ...returned, evidenceId: 'close' }), /reused/);
  assert.throws(() => recovered.recordReturn(operator, returned), /role/);
  assert.throws(() => recovered.reconcileReturn(operator, returned), /independent observation/);
  recovered.recordReturn(observer, returned);
  assert.throws(() => recovered.reconcileReturn(auditor, returned), /role/);
  recovered.reconcileReturn(operator, returned);
  assert.throws(() => meter.reconcileClose(operator, close), /already closed/);
  assert.throws(() => meter.reconcileReturn(operator, returned), /already returned/);
  const view = meter.snapshot(auditor);
  assert.deepEqual([view.measuredStroops, view.heldStroops, view.authorizedStroops, view.paidStroops, view.returnedStroops], ['20', '0', '20', '20', '35']);
});

test('lost service dispatch and absent authorization cannot be replayed or used for continuation', t => {
  const f = fixture(t);
  const { meter, sponsor, operator, provider, signer, observer, auditor } = f;
  meter.fund(sponsor);
  f.consent(meter, 'grant', 'alternate', 'second');
  const step = meter.dispatchStep(operator, meter.reserve(operator, first));
  const nextHold = meter.reserve(operator, second);
  const recovered = f.connect(f.registry());
  assert.throws(() => recovered.dispatchStep(operator, nextHold), /unresolved/);
  assert.throws(() => recovered.recordDiscard(operator, step, 'discard'), /role/);
  assert.throws(() => recovered.discardStep(operator, step, 'discard'), /independent observation/);
  recovered.recordDiscard(observer, step, 'discard');
  assert.throws(() => meter.observe(provider, step, report(step, tokenUsage('10', '2'))), /fenced/);
  assert.equal(meter.snapshot(auditor).heldStroops, '31');
  assert.throws(() => recovered.discardStep(auditor, step, 'discard'), /role/);
  recovered.discardStep(operator, step, 'discard');
  assert.equal(meter.snapshot(auditor).heldStroops, '11');
  assert.throws(() => meter.observe(provider, step, report(step, tokenUsage('10', '2'))), /issued/);
  assert.throws(() => recovered.reserve(operator, { ...first, grantId: 'alternate' }), /already claimed/);
  const other = recovered.dispatchStep(operator, nextHold);
  const cost = recovered.observe(provider, other, report(other, tokenUsage('1', '1', null, '0'))).costs;
  assert.equal(cost.catalogEstimate.lines[0].quantity, null);
  assert.equal(cost.catalogEstimate.total, null);
  assert.equal(cost.providerReported.total, null);
  const intent = recovered.beginAuthorization(signer, other);
  const result = outcome(intent, 'absent');
  recovered.recordAuthorization(observer, intent, result);
  assert.throws(() => recovered.checkAuthorization(signer, intent), /independently observed/);
  recovered.reconcileAuthorization(operator, intent, result);
  assert.throws(() => recovered.reserve(operator, next(intent.authorizationId)), /continuation/);
  const view = recovered.snapshot(auditor);
  assert.deepEqual([view.measuredStroops, view.heldStroops, view.authorizedStroops, view.paidStroops], ['6', '0', '0', null]);
});

test('a stopped unknown authorization can be reconciled passively but cannot restart the generation', t => {
  const f = fixture(t);
  const { meter, sponsor, operator, player, signer, observer, auditor } = f;
  meter.fund(sponsor);
  f.consent(meter, 'grant');
  const { step } = measure(f, first, tokenUsage('10', '2'));
  const intent = meter.beginAuthorization(signer, step);
  meter.checkAuthorization(signer, intent);
  meter.stop(player);
  const recovered = f.connect(f.registry());
  const close = syntheticClose(f, intent.authorizationId, '20');
  assert.throws(() => recovered.recordClose(observer, close), /unresolved/);
  assert.throws(() => recovered.checkAuthorization(signer, intent), /stopped/);
  assert.equal(recovered.snapshot(auditor).heldStroops, '20');
  const result = outcome(intent);
  recovered.recordAuthorization(observer, intent, result);
  recovered.reconcileAuthorization(operator, intent, result);
  assert.throws(() => recovered.reserve(operator, next(intent.authorizationId)), /stopped/);
  recovered.recordClose(observer, close);
  recovered.reconcileClose(operator, close);
  assert.equal(recovered.snapshot(auditor).paidStroops, '20');
});

test('an unchecked handoff cannot be confirmed or unlock its continuation, even after Stop', t => {
  const f = fixture(t);
  const { meter, sponsor, operator, player, signer, observer, auditor } = f;
  meter.fund(sponsor);
  f.consent(meter, 'grant');
  const { step } = measure(f, first, tokenUsage('10', '2'));
  const intent = meter.beginAuthorization(signer, step);
  const confirmed = outcome(intent);
  assert.throws(() => meter.recordAuthorization(observer, intent, confirmed), /final sign gate/);
  assert.throws(() => meter.reconcileAuthorization(operator, intent, confirmed), /final sign gate/);
  assert.throws(() => meter.reserve(operator, next(intent.authorizationId)), /continuation/);
  assert.equal(meter.snapshot(auditor).heldStroops, '20');
  meter.stop(player);
  assert.throws(() => meter.checkAuthorization(signer, intent), /stopped/);
  assert.throws(() => meter.recordAuthorization(observer, intent, confirmed), /final sign gate/);
  const result = outcome(intent, 'absent');
  meter.recordAuthorization(observer, intent, result);
  meter.reconcileAuthorization(operator, intent, result);
  const view = meter.snapshot(auditor);
  assert.deepEqual([view.heldStroops, view.authorizedStroops, view.stopped], ['0', '0', true]);
});

test('after Stop during an issued step, a late report cannot create a new authorization', t => {
  const f = fixture(t);
  const { meter, initial, sponsor, operator, player, provider, signer, observer, auditor, playerAgent } = f;
  meter.fund(sponsor);
  f.consent(meter, 'grant');
  const one = authorize(f, measure(f, first, tokenUsage('10', '2')).step);
  const issued = meter.dispatchStep(operator, meter.reserve(operator, next(one.authorizationId)));
  assert.throws(() => meter.stop(playerAgent), /role/);
  meter.stop(player);
  initial.close();
  const recovered = f.connect(f.registry());
  assert.throws(() => recovered.observe(provider, issued, report(issued, tokenUsage('0', '3'))), /stopped/);
  assert.throws(() => recovered.beginAuthorization(signer, issued), /stopped/);
  const close = syntheticClose(f, one.authorizationId, '20');
  assert.throws(() => recovered.recordClose(observer, close), /unresolved/);
  recovered.recordDiscard(observer, issued, 'late-step-fenced');
  recovered.discardStep(operator, issued, 'late-step-fenced');
  recovered.recordClose(observer, close);
  recovered.reconcileClose(operator, close);
  const view = recovered.snapshot(auditor);
  assert.deepEqual([view.measuredStroops, view.heldStroops, view.authorizedStroops, view.paidStroops], ['20', '0', '20', '20']);
});

test('authentic grants do not survive expiry or clock rollback and approval is registry-bound', t => {
  const f = fixture(t);
  const { meter, sponsor, operator, signer, auditor, principals, clock, approval, approvedDigest } = f;
  assert.throws(() => f.connect(f.otherRegistry()), /approval/);
  assert.throws(() => f.registry().openAllocation({ approval, approvedDigest }, { ...principals, signer: operator }, clock), /principals/);
  assert.throws(() => f.registry().openAllocation({ approval: { ...approval, recipientId: 'substitute' }, approvedDigest }, principals, clock), /approval/);
  meter.fund(sponsor);
  f.consent(meter, 'grant', 'second');
  const { step } = measure(f, first, tokenUsage('10', '2'));
  const intent = meter.beginAuthorization(signer, step);
  const reserved = meter.reserve(operator, second);
  f.setTime(90);
  assert.throws(() => meter.dispatchStep(operator, reserved), /expired/);
  assert.throws(() => meter.checkAuthorization(signer, intent), /expired/);
  assert.equal(meter.snapshot(auditor).heldStroops, '20');
  f.setTime(89);
  assert.throws(() => f.connect(f.registry()).checkAuthorization(signer, intent), /clock/);
});

test('a separately approved allocation cannot reuse funding or an existing decision obligation', t => {
  const f = fixture(t);
  const { meter, initial, approval, principals, clock, sponsor, operator } = f;
  meter.fund(sponsor);
  f.consent(meter, 'grant');
  meter.reserve(operator, first);
  function open(terms) {
    return initial.openAllocation({ approval: terms, approvedDigest: meteringApprovalDigest(initial.id, terms) }, principals, clock);
  }
  assert.throws(() => open({ ...approval, allocationId: 'alias' }), /funding/);
  assert.throws(() => open({ ...approval, network: 'testnet' }), /offline/);
  const other = open({ ...approval, allocationId: 'other-allocation', fundingId: 'other-funding',
    decisions: [{ ...approval.decisions[0], generation: 'other-generation' }, ...approval.decisions.slice(1)] });
  other.fund(sponsor);
  f.consent(other, 'alternate');
  assert.throws(() => other.reserve(operator, { ...first, grantId: 'alternate', generation: 'other-generation' }), /already claimed/);
});

test('two adapters racing for the last credit cannot both reserve it', async t => {
  const f = fixture(t, { capStroops: '35' });
  const { meter, sponsor, auditor, path, approval, approvedDigest, principals } = f;
  meter.fund(sponsor);
  f.consent(meter, 'grant', 'competing');
  const gate = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  const workers = [first, competing].map(request => {
    const worker = new Worker(new URL('./reserve-worker.mjs', import.meta.url),
      { workerData: { path, review: { approval, approvedDigest }, principals, request, gate } });
    t.after(() => worker.terminate());
    return worker;
  });
  await Promise.all(workers.map(worker => once(worker, 'message')));
  const results = Promise.all(workers.map(worker => once(worker, 'message').then(([message]) => message)));
  Atomics.store(gate, 0, 1);
  Atomics.notify(gate, 0);
  const replies = await results;
  const admitted = replies.find(reply => reply.decisionId);
  const denied = replies.find(reply => reply.denial);
  assert.ok(['d1', 'd3'].includes(admitted?.decisionId));
  assert.match(denied?.denial ?? '', /allocation cap/);
  assert.equal(meter.snapshot(auditor).heldStroops, '20');
});
