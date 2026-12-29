import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openSponsorRoutes, routeDigest, ROUTE_VERSION } from '@bagle/sponsor-routes';
import { auditSponsorRoutes, ROUTE_AUDIT_VERSION } from '@bagle/sponsor-routes/audit';
import { routeFixture } from '../../tools/stellar/routes-v2-fixture.mjs';

function fixture(t) {
  const f = routeFixture();
  const folder = mkdtempSync(join(tmpdir(), 'bagle-route-audit-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const creator = {}, operator = {}, a = {}, b = {};
  const projectId = 'project';
  const routes = [
    { routeId: '0', sponsorId: 'A', source: f.sourceA, gameId: 'game', campaignId: 'one', roomId: 'north',
      treasury: f.treasury, treasuryRouteId: f.treasuryRouteId, limitStroops: '1500' },
    { routeId: '1', sponsorId: 'B', source: f.sourceB, gameId: 'game', campaignId: 'one', roomId: 'south',
      treasury: f.treasury, treasuryRouteId: f.treasuryRouteId, limitStroops: '1500' },
    { routeId: '2', sponsorId: 'A', source: f.sourceA, gameId: 'game', campaignId: 'two', roomId: 'west',
      treasury: f.otherTreasury, treasuryRouteId: f.otherTreasuryRouteId, limitStroops: '1500' },
  ];
  const sponsors = new Map([['A', a], ['B', b]]);
  const [first, second, third] = [f.deposit(90, f.sourceA, f.w('0'), 1000), f.deposit(90, f.sourceB, f.w('1'), 1000, { position: 2n }),
    f.deposit(92, f.sourceA, f.w('2'), 250)];
  const release = f.release(99);
  const opening = f.balances(Number(f.pins.resetAnchor.ledger), 25, 3000, 4500);
  // A retired late transfer is intentionally not accepted by the SDK; its 325 remain in the pool.
  const late = f.deposit(95, f.sourceB, f.w('1'), 325);
  const closing = f.balances(100, 2500, 3100, 4500);
  const request = { routeId: '0', releaseId: f.releaseId, amountStroops: '100' };
  const held = { routeId: '1', releaseId: '0d'.repeat(16), amountStroops: '50' };
  const manifest = { version: ROUTE_AUDIT_VERSION, routeVersion: ROUTE_VERSION, source: 'synthetic-offline', projectId, pins: f.pins,
    openingDigest: routeDigest(opening), closingDigest: routeDigest(closing),
    routes: routes.map(({ limitStroops: _, ...route }) => ({ ...route, retired: route.routeId === '1' })),
    deposits: [{ routeId: '0', amountStroops: '1000', digest: routeDigest(first) },
      { routeId: '1', amountStroops: '1000', digest: routeDigest(second) },
      { routeId: '2', amountStroops: '250', digest: routeDigest(third) }],
    releases: [{ ...request, digest: routeDigest(release) }, { ...held, digest: null }] };
  const captures = [first, second, third, release];
  const scope = ({ gameId, campaignId, roomId }) => ({ projectId, gameId, campaignId, roomId });
  function record({ creditSecondCampaign = true, swapSponsors = false, depositA = first,
    confirmed = request, reserved = held, confirmation = release } = {}) {
    const bindings = swapSponsors ? routes.map(route => ({ ...route, sponsorId: route.sponsorId === 'A' ? 'B' : 'A' })) : routes;
    const approval = { version: ROUTE_VERSION, source: 'synthetic-offline', projectId, expiresAt: Number.MAX_SAFE_INTEGER,
      pins: f.pins, routes: bindings, opening: routeDigest(opening),
      captures: [depositA, second, third, confirmation, closing, late].map(routeDigest), releases: [confirmed, reserved] };
    using sdk = openSponsorRoutes({ path: join(folder, 'routes.sqlite'), approval, approvedDigest: routeDigest(approval) },
      { creator, operator, sponsors });
    for (const route of bindings) sdk.issue(sponsors.get(route.sponsorId), route.routeId);
    assert.throws(() => sdk.credit(operator, scope(routes[1]), depositA), /scope/);
    sdk.credit(operator, scope(routes[0]), depositA);
    sdk.credit(operator, scope(routes[1]), second);
    if (creditSecondCampaign) sdk.credit(operator, scope(routes[2]), third);
    assert.throws(() => sdk.credit(operator, scope(routes[0]), depositA), /Replayed/);
    sdk.reserveRelease(operator, confirmed);
    sdk.reserveRelease(operator, reserved);
    sdk.retire(sponsors.get(bindings[1].sponsorId), '1');
    assert.throws(() => sdk.credit(operator, scope(routes[1]), late), /retired/);
    sdk.confirmRelease(operator, confirmed.releaseId, confirmation);
    const legacy = sdk.reconcile(operator, opening, closing);
    assert.throws(() => sdk.auditCut(creator), /operator authority/);
    return { legacy, allocations: sdk.auditCut(operator) };
  }
  function audit(allocations, options = {}) {
    const { manifest: selected = manifest, ...overrides } = options;
    return auditSponsorRoutes({ manifest: selected, approvedDigest: routeDigest(selected), opening, closing, captures, allocations, ...overrides });
  }
  return { f, manifest, captures, record, audit, request, held };
}

test('independent cut catches the missing 250 on route C without misattributing its sponsor’s first campaign', t => {
  const { record, audit } = fixture(t);
  const { legacy, allocations } = record({ creditSecondCampaign: false });
  assert.equal(legacy.pool.matches, true);
  assert.equal(legacy.pool.unattributedStroops, '575');
  assert.equal(legacy.recipients[0].matches, true);
  assert.equal(legacy.recipients[1].matches, true);
  const result = audit(allocations);
  assert.equal(result.matches, false);
  assert.equal(result.pool.matches, true);
  assert.equal(result.pool.unattributedStroops, '325');
  assert.deepEqual(result.allocations.filter(row => !row.matches).map(row => [row.sponsorId, row.expected.campaignId,
    row.expected.roomId, row.expected.creditedStroops, row.observed.creditedStroops]), [['A', 'two', 'west', '250', '0']]);
});

test('verified releases require independent event evidence and treasury movement; real surplus stays unassigned', t => {
  const { f, manifest, captures, record, audit } = fixture(t);
  const { allocations } = record();
  const result = audit(allocations);
  assert.equal(result.matches, true);
  assert.deepEqual(result.pool, { openingStroops: '25', observedStroops: '2500', availableStroops: '2100',
    reservedStroops: '50', unattributedStroops: '325', matches: true });
  assert.deepEqual(result.allocations.map(({ expected }) => [expected.availableStroops, expected.releasedStroops]),
    [['900', '100'], ['950', '0'], ['250', '0']]);
  const [a, b, c] = allocations;
  const swapped = audit([{ ...a, roomId: b.roomId }, { ...b, roomId: a.roomId }, c]);
  assert.equal(swapped.matches, false);
  assert.deepEqual(swapped.pool, result.pool);
  assert.deepEqual(swapped.recipients, result.recipients);
  assert.deepEqual(swapped.allocations.filter(row => !row.matches).map(row =>
    [row.sponsorId, row.expected.roomId, row.observed.roomId, row.observed.creditedStroops]),
  [['A', 'north', 'south', '1000'], ['B', 'south', 'north', '1000']]);
  const release = result.evidence.find(entry => entry.kind === 'release');
  assert.deepEqual([release.routeId, release.releaseId, release.transactionHash, release.eventId],
    ['0', f.releaseId, captures[3].transaction.hash, captures[3].coordinates[0].eventId]);
  assert.throws(() => audit(allocations, { captures: captures.slice(0, 3) }), /transfer evidence/);
  const foreign = f.release(99, { id: 'ef'.repeat(16) });
  assert.throws(() => audit(allocations, { captures: [...captures.slice(0, 3), foreign] }), /transfer evidence/);
  assert.throws(() => audit(allocations, { captures: [...captures.slice(0, 3), foreign], manifest: {
    ...manifest, releases: [{ ...manifest.releases[0], digest: routeDigest(foreign) }, manifest.releases[1]],
  } }), /release|snapshot/);
  const badCut = f.balances(100, 2500, 3000, 4500);
  const mismatch = audit(allocations, { closing: badCut, manifest: { ...manifest, closingDigest: routeDigest(badCut) } });
  assert.equal(mismatch.matches, false);
  assert.equal(mismatch.pool.matches, true);
  assert.deepEqual(mismatch.recipients.map(row => [row.releasedStroops, row.matches]), [['100', false], ['0', true]]);
});

test('same-cut observations accept different positions with one ledger hash and reject conflicting intermediate hashes', t => {
  const { manifest, captures, record, audit } = fixture(t);
  const { allocations } = record();
  assert.equal(audit(allocations).matches, true);
  const [first, second, ...others] = captures;
  const conflicting = { ...second, chain: { ...second.chain, evidenceLedgerHash: 'bc'.repeat(32) } };
  const deposits = manifest.deposits.map(row => row.routeId === '1' ? { ...row, digest: routeDigest(conflicting) } : row);
  assert.throws(() => audit(allocations, { manifest: { ...manifest, deposits }, captures: [first, conflicting, ...others] }),
    /conflicting hashes for one evidence ledger/);
});

test('equal-value routing under swapped sponsor principals does not match the independent bindings', t => {
  const { record, audit } = fixture(t);
  const { legacy, allocations } = record({ swapSponsors: true });
  const result = audit(allocations);
  assert.equal(legacy.pool.matches, true);
  assert.equal(result.matches, false);
  assert.deepEqual(result.allocations.filter(row => !row.matches).map(row =>
    [row.routeId, row.expected.sponsorId, row.observed.sponsorId]), [['0', 'A', 'B'], ['1', 'B', 'A'], ['2', 'A', 'B']]);
});

test('a later equal deposit, equal confirmed release and equal reservation at different identities are detected', t => {
  const { f, request, held, captures, record, audit } = fixture(t);
  const depositA = f.deposit(94, f.sourceA, f.w('0'), 1000);
  const confirmed = { ...request, releaseId: 'f1'.repeat(16) };
  const reserved = { ...held, releaseId: 'f2'.repeat(16) };
  const { legacy, allocations } = record({ depositA, confirmed, reserved, confirmation: f.release(99, { id: confirmed.releaseId }) });
  const result = audit(allocations);
  assert.equal(legacy.pool.matches, true);
  assert.equal(result.pool.matches, true);
  assert.equal(result.recipients.every(row => row.matches), true);
  assert.equal(result.matches, false);
  const [a, b, aOtherCampaign] = result.allocations;
  assert.deepEqual(a.observed, a.expected);
  assert.deepEqual(b.observed, b.expected);
  assert.equal(aOtherCampaign.matches, true);
  assert.equal(a.deposits.matches, false);
  assert.deepEqual([a.deposits.expected[0].transactionHash, a.deposits.observed[0].transactionHash],
    [captures[0].transaction.hash, depositA.transaction.hash]);
  assert.equal(a.releases.matches, false);
  assert.deepEqual([a.releases.expected[0].releaseId, a.releases.observed[0].releaseId], [request.releaseId, confirmed.releaseId]);
  assert.equal(b.releases.matches, false);
  assert.deepEqual([b.releases.expected[0].releaseId, b.releases.observed[0].releaseId], [held.releaseId, reserved.releaseId]);
});
