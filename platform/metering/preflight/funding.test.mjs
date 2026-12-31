import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { routeFixture } from '../../../tools/stellar/routes-v2-fixture.mjs';
import { openSponsorRoutes, routeDigest, ROUTE_VERSION } from '../../routes/index.mjs';
import { exercise, first } from '../../service-evidence/exercise.mjs';
import { fundReleasedAllocation } from './funding.mjs';

function journal(t) {
  const directory = mkdtempSync(join(tmpdir(), 'bagle-funding-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return join(directory, 'routes.sqlite');
}

function releaseFixture(path, f, { epochByte, phase = 'released' } = {}) {
  const xdr = routeFixture(epochByte);
  const { creator, operator, sponsor } = f.roles;
  const { projectId, roomId } = f.service.offer(operator, first.grantId);
  const { treasury, treasuryRouteId, releaseId, sourceA, pins } = xdr;
  const scope = { projectId, roomId, gameId: 'beacon', campaignId: 'fixture-campaign' };
  const routeId = '0', sponsorId = 'fixture:sponsor';
  const release = { routeId, releaseId, amountStroops: '100' };
  const deposit = xdr.deposit(90, sourceA, xdr.w(routeId), '150');
  const capture = xdr.release(99);
  const releaseEvidenceSha256 = routeDigest(capture);
  const approval = { version: ROUTE_VERSION, source: 'synthetic-offline', projectId, expiresAt: Number.MAX_SAFE_INTEGER,
    pins, routes: [{ routeId, sponsorId, source: sourceA, gameId: scope.gameId, campaignId: scope.campaignId,
      roomId, treasury, treasuryRouteId, limitStroops: '150' }],
    releases: [release], captures: [routeDigest(deposit), releaseEvidenceSha256],
    opening: routeDigest(xdr.balances(Number(pins.resetAnchor.ledger), '25', '3000', '4500')) };
  const sponsors = new Map([[sponsorId, sponsor]]);
  const book = { path, approval, approvedDigest: routeDigest(approval), operator, sponsorFor: id => sponsors.get(id) };
  using routes = openSponsorRoutes(book, { creator, operator, sponsors });
  routes.issue(sponsor, routeId);
  routes.credit(operator, scope, deposit);
  if (phase !== 'unknown') routes.reserveRelease(operator, release);
  if (phase !== 'unknown' && phase !== 'reserved') routes.confirmRelease(operator, releaseId, capture);
  if (phase === 'retired') routes.retire(sponsor, routeId);
  if (phase === 'stopped') routes.stop(creator);
  return { book, routeId, releaseId, releaseEvidenceSha256 };
}

const funded = f => f.service.read(f.roles.operator).charges.fundedStroops;

for (const afterMeter of [false, true]) {
  test(`only the original routed allocation recovers an interruption ${afterMeter ? 'after' : 'before'} meter funding`, async t => {
    const f = await exercise(t, undefined, { fund: false });
    const release = releaseFixture(journal(t), f);
    const { projectId, buildId, roomId, allocationId, fundingId, approvalDigest } = f.service.read(f.roles.operator);
    const interruption = new Error('Interrupted before completing the handoff');
    const interrupted = { ...f, meter: { fund(actor) {
      if (afterMeter) f.meter.fund(actor);
      throw interruption;
    } } };
    assert.throws(() => fundReleasedAllocation(release, interrupted), error => error === interruption);
    assert.equal(funded(f), afterMeter ? '100' : '0');
    await f.restart();
    const expected = { projectId, buildId, roomId, routeId: release.routeId, releaseId: release.releaseId,
      releaseEvidenceSha256: release.releaseEvidenceSha256, fixtureTreasury: release.book.approval.routes[0].treasury,
      allocationId, fundingId, approvalDigest, fundedStroops: '100' };
    assert.deepEqual(fundReleasedAllocation(release, f), expected);
    assert.deepEqual(fundReleasedAllocation(release, f), expected);
    assert.equal(funded(f), '100');
  });
}

test('a release used by one allocation cannot fund another allocation in the same book or a fresh epoch', async t => {
  const path = journal(t);
  const a = await exercise(t, undefined, { fund: false });
  const original = releaseFixture(path, a);
  fundReleasedAllocation(original, a);
  const b = await exercise(t, undefined, { fund: false });
  assert.throws(() => fundReleasedAllocation(original, b), /principal|binding/);
  const replay = releaseFixture(path, b, { epochByte: 'a9' });
  assert.throws(() => fundReleasedAllocation(replay, b), /already bound/);
  assert.equal(funded(b), '0');
});

for (const phase of ['stopped', 'retired', 'unknown', 'reserved']) {
  test(`a ${phase} route or release does not fund the allocation`, async t => {
    const f = await exercise(t, undefined, { fund: false });
    const release = releaseFixture(journal(t), f, { phase });
    assert.throws(() => fundReleasedAllocation(release, f), /stopped|retired|not confirmed/);
    assert.equal(funded(f), '0');
  });
}

test('wrong route, capture, approval, sponsor, and missing journals cannot fund an allocation', async t => {
  const f = await exercise(t, undefined, { fund: false });
  const path = journal(t);
  const release = releaseFixture(path, f);
  const { book } = release;
  const approval = { ...book.approval, routes: book.approval.routes.map(route => ({ ...route, campaignId: 'substituted' })) };
  for (const invalid of [
    { ...release, routeId: '1' },
    { ...release, releaseId: 'malformed' },
    { ...release, releaseEvidenceSha256: '0'.repeat(64) },
    { ...release, releaseEvidenceSha256: book.approval.captures[0] },
    { ...release, releaseEvidenceSha256: true },
    { ...release, book: { ...book, approval: null } },
    { ...release, book: { ...book, approval, approvedDigest: routeDigest(approval) } },
    { ...release, book: { ...book, sponsorFor: () => f.roles.player } },
    { ...release, book: { ...book, path: `${path}.missing` } },
  ]) {
    assert.throws(() => fundReleasedAllocation(invalid, f), /approval|principal|journal|release|binding/i);
  }
  assert.equal(funded(f), '0');
  assert.equal(fundReleasedAllocation(release, f).fundedStroops, '100');
});

test('stopping the route after an interrupted claim prevents recovery from funding it', async t => {
  const f = await exercise(t, undefined, { fund: false });
  const release = releaseFixture(journal(t), f);
  const { creator, operator, sponsor } = f.roles;
  const interruption = new Error('Interrupted before meter funding');
  assert.throws(() => fundReleasedAllocation(release, { ...f, meter: { fund() { throw interruption; } } }),
    error => error === interruption);
  const sponsors = new Map([[release.book.approval.routes[0].sponsorId, sponsor]]);
  using routes = openSponsorRoutes(release.book, { creator, operator, sponsors });
  routes.stop(creator);
  await f.restart();
  assert.throws(() => fundReleasedAllocation(release, f), /stopped/);
  assert.equal(funded(f), '0');
});

test('pre-existing meter funding does not become the receipt for a fresh route handoff', async t => {
  const f = await exercise(t, undefined, { fund: true });
  const release = releaseFixture(journal(t), f);
  assert.throws(() => fundReleasedAllocation(release, f), /unexplained/i);
  await f.restart();
  assert.throws(() => fundReleasedAllocation(release, f), /unexplained/i);
});
