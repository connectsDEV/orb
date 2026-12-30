import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkPackage, inspectPackage, reviewedPlan } from './index.mjs';
import { reconcile } from '../../service-evidence/reconcile.mjs';

test('rejects substituted scope and extra private fields without reflecting their values', () => {
  const plan = inspectPackage().local.parameters;
  const encode = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');
  assert.deepEqual(reviewedPlan(encode(plan)), plan);
  for (const changed of [{ ...plan, network: 'mainnet' }, { ...plan, service: { ...plan.service, prompt: 'sensitive' } }]) {
    assert.throws(() => reviewedPlan(encode(changed)), { message: 'Unreviewed offline plan.' });
  }
});

test('inspection separates the local byte closure from missing live inputs', () => {
  const report = inspectPackage();
  assert.equal(report.status, 'live-blocked');
  assert.equal(report.live.mayDispatch, false);
  assert.deepEqual(report.live.supportedEndpoints, []);
  assert.ok(report.live.blockers.some(({ id, missing }) => id === 'provider' && /incremental usage/.test(missing)));
  assert.ok(report.live.blockers.some(({ id, missing }) => id === 'consent-and-authority' && /separate provider-cost and testnet decisions/.test(missing)));
  assert.deepEqual(report.exposure, { externalAssets: '0', fees: '0', usd: '0' });
});

test('the joined fixture releases only its room’s route, reconciles pay and return, and neither signs nor collects unknown costs', async () => {
  const run = await checkPackage();
  const { funding, routing, payer, report, observations, observationsSha256 } = run.fixture;
  const [service, comparison] = routing.allocations;
  assert.equal(run.live.mayDispatch, false);
  assert.equal(service.observed.roomId, report.roomId);
  assert.notEqual(comparison.observed.roomId, report.roomId);
  assert.deepEqual(routing.allocations.map(({ observed }) => [observed.creditedStroops, observed.availableStroops, observed.releasedStroops]),
    [['150', '50', '100'], ['80', '80', '0']]);
  assert.equal(funding.releaseId, routing.evidence.find(row => row.kind === 'release').releaseId);
  assert.equal(funding.approvalDigest, report.approvalDigest);
  assert.deepEqual([payer.fundedStroops, payer.paidStroops, payer.returnedStroops], ['100', '41', '59']);
  const verified = reconcile(report, observations, observationsSha256);
  assert.deepEqual([verified.charges.authorizedStroops, verified.charges.signedStroops, verified.charges.paidStroops, verified.charges.returnedStroops,
    verified.charges.heldStroops], ['41', null, '41', '59', '0']);
  assert.deepEqual(verified.attempts.map(({ increments, effect }) => [increments.map(row => row.cumulativeStroops), effect.status, effect.late]),
    [[['20', '35'], 'accepted', false], [['41'], 'rejected', true], [[null], 'not-submitted', true]]);
  assert.equal(verified.attempts[0].costs.providerReportedUsd, '0.348');
  assert.equal(verified.attempts[1].costs.providerReportedUsd, null);
  assert.deepEqual(verified.attempts.map(attempt => attempt.costs.collectibleUsd), [null, null, null]);
  const substituted = structuredClone(observations);
  substituted.book.returnEvidenceId = 'another-fixture-return';
  assert.throws(() => reconcile(report, substituted, observationsSha256), /Invalid or incomplete/);
});
