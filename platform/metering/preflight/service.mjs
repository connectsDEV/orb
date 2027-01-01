import assert from 'node:assert/strict';
import { exercise, first, interrupted, next, second } from '../../service-evidence/exercise.mjs';
import { fingerprint } from '../../service-evidence/reconcile.mjs';
import { comparePayer, readPayerCut } from './payer.mjs';
import { fixtureStatement } from './payer-fixture.mjs';
import { checkRoutes } from './routes.mjs';
import { fundReleasedAllocation } from './funding.mjs';
import { openFixtureWorker, openTrialWorker } from './worker-protocol.mjs';

export async function checkService(lifetime, pins, cpu, trialKey) {
  const plan = pins.parameters;
  const f = await exercise(lifetime, undefined, { fund: false, retainIn: lifetime.retainIn });
  const { player, sponsor, operator, provider, signer, observer } = f.roles;
  const offer = f.service.offer(player, first.grantId);
  assert.equal(offer.funded, false);
  assert.equal(offer.maximumLiabilityStroops, '35');
  assert.equal(offer.activity, 'choose-room-intent');
  assert.equal(offer.tariff, plan.service.tariff);
  assert.equal(offer.providerId, plan.service.providerId);
  assert.equal(offer.servedModel, plan.service.modelId);
  assert.equal(offer.mode, plan.service.mode);
  assert.equal(offer.canStop, true);
  const route = checkRoutes(lifetime, offer, plan, pins, f.roles);
  const payer = readPayerCut(plan.payerCut);
  const { confirmed } = route;
  const { charges, fundingId, approvalDigest, allocationId } = f.service.read(operator);
  assert.equal(confirmed.projectId, offer.projectId);
  assert.equal(confirmed.roomId, offer.roomId);
  assert.equal(confirmed.amountStroops, payer.releasedStroops);
  assert.equal(payer.releasedStroops, payer.fundedStroops);
  assert.equal(payer.fundedStroops, charges.capStroops);
  // The independent route audit must precede the durable handoff. No live
  // funding capability or raw approval is returned in the fixture report.
  const release = { book: route.book, routeId: confirmed.routeId, releaseId: confirmed.releaseId,
    releaseEvidenceSha256: route.audit.evidence.find(row => row.releaseId === confirmed.releaseId).digest };
  const funding = fundReleasedAllocation(release, f);
  assert.deepEqual(funding, { projectId: offer.projectId, buildId: offer.buildId, roomId: offer.roomId,
    routeId: confirmed.routeId, releaseId: confirmed.releaseId, releaseEvidenceSha256: release.releaseEvidenceSha256,
    fixtureTreasury: confirmed.treasury, allocationEpoch: 'controlled', allocationId, fundingId, approvalDigest, fundedStroops: payer.fundedStroops });
  await f.restart();
  assert.deepEqual(fundReleasedAllocation(release, f), funding);
  route.stop();
  assert.equal(f.service.read(operator).charges.fundedStroops, payer.fundedStroops);
  assert.throws(() => f.service.exportEvidence(sponsor), /role/);
  assert.throws(() => f.service.read(player), /role/);
  f.service.consent(sponsor, first.grantId);
  await assert.rejects(f.service.issue(operator, first), /consent/);
  f.service.consent(player, first.grantId);
  const beforeService = f.service.offer(player, first.grantId);
  assert.deepEqual(beforeService.consent, { grantId: first.grantId, sponsor: true, player: true });
  assert.equal(beforeService.funded, true);
  assert.equal(beforeService.stopped, false);
  await assert.rejects(f.service.issue(operator, { ...first, generation: 'another-generation' }), /Substituted/);
  const native = trialKey !== undefined;
  let worker, initial;
  if (native) {
    worker = openTrialWorker(lifetime, f, cpu, trialKey);
    initial = await worker.first();
  } else {
    const workers = [openFixtureWorker(lifetime, f, cpu), openFixtureWorker(lifetime, f, cpu)];
    const racing = await Promise.allSettled(workers.map(worker => worker.first()));
    assert.equal(racing.filter(result => result.status === 'fulfilled').length, 1);
    assert.match(racing.find(result => result.status === 'rejected').reason.message, /obligation already claimed/);
    const winner = racing.findIndex(result => result.status === 'fulfilled');
    worker = workers[winner];
    initial = racing[winner].value;
  }
  const { step: one, report } = initial;
  assert.throws(() => f.service.observe(player, one, report), /role/);
  assert.throws(() => f.service.observe(provider, one, { ...report, mode: 'final-total' }), /incremental/);
  assert.throws(() => f.service.observe(provider, one, { ...report, servedModel: 'substituted-model' }), /binding/);
  f.service.observe(provider, one, report);
  const pending = f.meter.beginAuthorization(signer, one);
  f.meter.checkAuthorization(signer, pending);
  await f.restart();
  const held = f.service.read(operator).charges;
  assert.equal(held.heldStroops, native ? '35' : '20');
  assert.equal(held.authorizedStroops, '0');
  assert.throws(() => f.meter.checkAuthorization(signer, pending), /already used/);
  await assert.rejects(f.service.issue(operator, next(one)), /continuation/);
  const original = { authorizationId: pending.authorizationId, evidenceId: 'fixture-first-confirmation', result: 'confirmed' };
  assert.throws(() => f.meter.reconcileAuthorization(operator, pending, original), /independent observation/);
  f.meter.recordAuthorization(observer, pending, original);
  f.meter.reconcileAuthorization(operator, pending, original);
  const two = await worker.continue();
  f.confirm(two);
  const { choice, evidence: workerEvidence } = await worker.release(two);
  assert.equal(await f.service.deliver(operator, two, choice), 'unknown');
  const pendingEffect = f.service.read(operator).attempts[0].effect;
  await f.restart();
  await assert.rejects(f.service.deliver(operator, two, choice), /already claimed/);
  assert.equal(await f.service.reconcileEffect(operator, two), 'unknown');
  f.room.report(pendingEffect.submissionId);
  assert.equal(await f.service.reconcileEffect(operator, two), 'accepted');
  await f.room.next();
  f.consent(second);
  const another = await f.measure(second);
  f.confirm(another);
  await f.room.next();
  assert.equal(await f.service.deliver(operator, another, 'push'), 'rejected');
  assert.deepEqual(f.room.effects(), [[pendingEffect.submissionId, 'Left:1']]);
  f.consent(interrupted);
  const interruptedStep = await f.measure(interrupted);
  await f.restart();
  f.service.stop(player);
  await f.restart();
  assert.equal(await f.service.deliver(operator, interruptedStep, 'push'), 'late');
  assert.throws(() => f.meter.beginAuthorization(signer, interruptedStep), /stopped/);
  await assert.rejects(f.service.issue(operator, interrupted), /stopped/);
  const stopped = f.meter.snapshot(operator);
  assert.equal(stopped.heldStroops, '0');
  assert.equal(stopped.authorizedStroops, payer.paidStroops);
  const close = { approvalDigest, allocationId, recipientId: plan.service.recipientId,
    finalAuthorizationId: another.stepId, paidStroops: payer.paidStroops, evidenceId: 'fixture-payer-close' };
  const returned = { approvalDigest, allocationId, recipientId: plan.service.returnRecipientId,
    closeEvidenceId: close.evidenceId, returnedStroops: payer.returnedStroops, evidenceId: 'fixture-payer-return' };
  assert.throws(() => f.meter.recordReturn(observer, returned), /close observation/);
  f.meter.recordClose(observer, close);
  f.meter.reconcileClose(operator, close);
  f.meter.recordReturn(observer, returned);
  f.meter.reconcileReturn(operator, returned);
  assert.equal((await f.room.freePlay()).status, 'applied');
  const { report: closed, observations } = f.service.exportEvidence(operator);
  assert.equal(observations.roles.returnRecipientId, fingerprint([approvalDigest, plan.service.returnRecipientId]));
  const observationsSha256 = fingerprint(observations);
  const statement = fixtureStatement(closed, plan.payerCut);
  const statementSha256 = fingerprint(statement);
  const { game, independentProof, ...payerComparison } = comparePayer({ report: closed, observations, statement },
    { observationsSha256, statementSha256 });
  assert.equal(payerComparison.status, 'held-unpriced');
  assert.deepEqual(game, { accepted: 1, rejected: 1, unknown: 0, notSubmitted: 1 });
  assert.deepEqual(closed.attempts.flatMap(attempt => attempt.increments.map(increment => increment.cumulativeStroops)), ['20', '35', '41', null]);
  assert.equal(closed.charges.fundedStroops, payer.fundedStroops);
  assert.equal(closed.charges.paidStroops, payer.paidStroops);
  assert.equal(closed.charges.returnedStroops, payer.returnedStroops);
  assert.equal(closed.attempts[1].costs.providerReportedUsd, null);
  assert.ok(closed.attempts.every(attempt => attempt.costs.collectibleUsd === null));
  return { funding, routeCut: route.routeCut, routing: { approvalSha256: route.approvalSha256, rpc: route.rpc, ...route.audit },
    payer, offer: beforeService,
    report: closed, observations, observationsSha256, statement, statementSha256, payerComparison, game, independentProof, workerEvidence,
    refusals: [...route.refusals, 'missing-player-consent', 'wrong-generation', ...native ? [] : ['duplicate-concurrent-chunk'], 'untrusted-meter',
      'final-only-usage', 'wrong-model', 'unknown-authorization-no-retry', 'unknown-effect-no-retry', 'stale-result', 'late-after-stop',
      'unpriced-not-collectible', 'return-before-close'] };
}
