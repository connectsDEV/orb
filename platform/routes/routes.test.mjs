import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { routeFixture } from '../../tools/stellar/routes-v2-fixture.mjs';
import { ROUTE_VERSION, openSponsorRoutes, routeDigest } from '@bagle/sponsor-routes';

const tagA = '0', tagB = '18446744073709551615', tagC = '42', successor = '43';
const projectId = 'project';
const scope = (roomId, campaignId = 'shared-campaign') => ({ projectId, gameId: 'game', campaignId, roomId });
const roomA = scope('room-a'), roomB = scope('room-b'), roomC = scope('room-c', 'other-campaign');
const creator = {}, operator = {}, sponsorA = {}, sponsorB = {}, auditor = {}, playerAgent = {};
const principals = { creator, operator, sponsors: new Map([['sponsor-a', sponsorA], ['sponsor-b', sponsorB]]) };
const settings = f => {
  const a = { sponsorId: 'sponsor-a', source: f.sourceA, treasury: f.treasury, treasuryRouteId: f.treasuryRouteId,
    gameId: 'game', campaignId: roomA.campaignId, roomId: roomA.roomId, limitStroops: '1500' };
  return [{ ...a, routeId: tagA }, { ...a, routeId: tagB, sponsorId: 'sponsor-b', source: f.sourceB, roomId: roomB.roomId },
    { ...a, routeId: tagC, treasury: f.otherTreasury, treasuryRouteId: f.otherTreasuryRouteId,
      campaignId: roomC.campaignId, roomId: roomC.roomId }, { ...a, routeId: successor }];
};

function setup(t, f, captures, options = {}) {
  const folder = mkdtempSync(join(tmpdir(), 'bagle-w-routes-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const path = join(folder, 'routes.sqlite');
  const opening = f.balances(Number(f.pins.resetAnchor.ledger), 25, 3000, 4500);
  const approval = { version: ROUTE_VERSION, source: 'synthetic-offline', projectId,
    expiresAt: Number.MAX_SAFE_INTEGER, pins: f.pins, routes: settings(f), opening: routeDigest(opening),
    captures: captures.map(routeDigest), releases: [], ...options };
  const open = (config = approval) => openSponsorRoutes({ path, approval: config, approvedDigest: routeDigest(config) }, principals);
  return { open, approval, opening };
}

function monetary(view) {
  const { creditedStroops, availableStroops, reservedStroops, releasedStroops } = view;
  return [creditedStroops, availableStroops, reservedStroops, releasedStroops];
}

test('two sponsors fund separate rooms in one campaign; one sponsor funds a second campaign; release and recovery stay scoped', t => {
  const f = routeFixture();
  const first = f.deposit(90, f.sourceA, f.w(tagA), 1000);
  const second = f.deposit(91, f.sourceB, f.w(tagB), 1000);
  const third = f.deposit(92, f.sourceA, f.w(tagC), 250);
  const release = f.release(99);
  const beforeRelease = f.balances(98, 2275, 3000, 4500);
  const afterRelease = f.balances(99, 2175, 3100, 4500);
  const badPool = f.balances(100, 2075, 3100, 4500);
  const badTreasury = f.balances(100, 2175, 3101, 4500);
  const movedOtherTreasury = f.balances(100, 2175, 3100, 4501);
  const request = { routeId: tagA, releaseId: f.releaseId, amountStroops: '100' };
  const held = { routeId: tagB, releaseId: '77'.repeat(16), amountStroops: '100' };
  const unfunded = { ...request, releaseId: '44'.repeat(16), amountStroops: '1001' };
  const { open, opening } = setup(t, f, [first, second, third, release, beforeRelease, afterRelease, badPool, badTreasury,
    movedOtherTreasury], { releases: [request, held, unfunded] });
  {
    using sdk = open();
    assert.throws(() => sdk.issue(creator, tagA), /Sponsor consent/);
    assert.throws(() => sdk.issue(sponsorB, tagA), /Sponsor consent/);
    const a = sdk.issue(sponsorA, tagA);
    const b = sdk.issue(sponsorB, tagB);
    const c = sdk.issue(sponsorA, tagC);
    assert.deepEqual([a.roomId, b.roomId, c.campaignId], ['room-a', 'room-b', 'other-campaign']);
    assert.equal(a.kind, 'deposit-reference');
    assert.ok(!Object.hasOwn(a, 'availableStroops') && !Object.hasOwn(a, 'entitlement'));
    assert.ok([a, b, c].every(result => result.address.startsWith('W')));
    assert.equal(new Set([a.address, b.address, c.address]).size, 3);
    assert.deepEqual(monetary(sdk.read(sponsorA, tagA)), ['0', '0', '0', '0']);
    assert.throws(() => sdk.read(sponsorA, tagB), /authority/);
    assert.throws(() => sdk.credit(operator, roomB, first), /scope/);
    assert.throws(() => sdk.credit(creator, roomA, first), /authority/);
    assert.equal(sdk.credit(operator, roomA, f.deposit(90, f.sourceA, a.address, 1000)).amountStroops, '1000');
    assert.equal(sdk.credit(operator, roomB, f.deposit(91, f.sourceB, b.address, 1000)).amountStroops, '1000');
    assert.equal(sdk.credit(operator, roomC, f.deposit(92, f.sourceA, c.address, 250)).amountStroops, '250');
    assert.throws(() => sdk.reserveRelease(operator, unfunded), /Insufficient/);
    assert.equal(sdk.reserveRelease(operator, request).state, 'reserved');
    assert.equal(sdk.reserveRelease(operator, held).state, 'reserved');
    const before = sdk.reconcile(operator, opening, beforeRelease);
    assert.deepEqual(before.pool, { openingStroops: '25', observedStroops: '2275', availableStroops: '2050',
      reservedStroops: '200', unattributedStroops: '0', matches: true });
    assert.deepEqual(before.recipients, [
      { treasury: f.treasury, openingStroops: '3000', observedStroops: '3000', releasedStroops: '0', matches: true },
      { treasury: f.otherTreasury, openingStroops: '4500', observedStroops: '4500', releasedStroops: '0', matches: true },
    ]);
    assert.throws(() => sdk.confirmRelease(sponsorA, f.releaseId, release), /authority/);
  }
  {
    using sdk = open();
    assert.equal(sdk.reserveRelease(operator, request).applied, false);
    // Stop fences new work; existing reservations are still recoverable without authorizing a resend.
    sdk.stop(creator);
    assert.throws(() => sdk.reserveRelease(operator, unfunded), /stopped/);
    assert.throws(() => sdk.confirmRelease(operator, held.releaseId, release), /snapshot entries/);
    const observed = sdk.confirmRelease(operator, f.releaseId, release);
    assert.equal(observed.state, 'released');
    assert.equal(observed.treasury, f.treasury);
    assert.equal(observed.roomId, 'room-a');
    assert.throws(() => sdk.reconcile(operator, opening, beforeRelease), /predates/);
    assert.throws(() => sdk.reconcile(auditor, opening, afterRelease), /authority/);
    const cut = sdk.reconcile(operator, opening, afterRelease);
    assert.deepEqual(cut.pool, { openingStroops: '25', observedStroops: '2175', availableStroops: '2050',
      reservedStroops: '100', unattributedStroops: '0', matches: true });
    assert.deepEqual(cut.recipients, [
      { treasury: f.treasury, openingStroops: '3000', observedStroops: '3100', releasedStroops: '100', matches: true },
      { treasury: f.otherTreasury, openingStroops: '4500', observedStroops: '4500', releasedStroops: '0', matches: true },
    ]);
    const deficit = sdk.reconcile(operator, opening, badPool);
    assert.equal(deficit.pool.matches, false);
    assert.ok(deficit.recipients.every(recipient => recipient.matches));
    const wrongReceiverBalance = sdk.reconcile(operator, opening, badTreasury);
    assert.equal(wrongReceiverBalance.pool.matches, true);
    assert.equal(wrongReceiverBalance.recipients[0].matches, false);
    assert.equal(sdk.reconcile(operator, opening, movedOtherTreasury).recipients[1].matches, false);
  }
  {
    using sdk = open();
    assert.equal(sdk.reserveRelease(operator, request).state, 'released');
    assert.throws(() => sdk.confirmRelease(operator, f.releaseId, release), /already confirmed/);
    assert.throws(() => sdk.credit(operator, roomA, first), /stopped/);
    assert.deepEqual(monetary(sdk.read(sponsorA, tagA)), ['1000', '900', '0', '100']);
    assert.deepEqual(monetary(sdk.read(sponsorB, tagB)), ['1000', '900', '100', '0']);
    assert.deepEqual(monetary(sdk.read(sponsorA, tagC)), ['250', '250', '0', '0']);
  }
});

test('wrong scope, tags, senders, forwarding, authorization, asset and epoch never credit; retirement cannot reassign late funds', t => {
  const f = routeFixture(), replacementEpoch = routeFixture('ad');
  const first = f.deposit(90, f.sourceA, f.w(tagA), 500);
  const late = f.deposit(98, f.sourceA, f.w(tagA), 325);
  const successorDeposit = f.deposit(99, f.sourceA, f.w(successor), 200);
  const alternateCursor = f.deposit(90, f.sourceA, f.w(tagA), 500, { position: 2n });
  const reusedCursor = f.deposit(90, f.sourceA, f.w(tagA), 499);
  const bad = [
    [{ ...first, version: 'bagle/sponsor-routes/v1' }, /wrong version/],
    [f.deposit(91, f.sourceA, f.pins.receivingContract, 500), /positive routed/],
    [f.deposit(92, f.sourceA, f.w('999'), 500), /tag, source or room/],
    [f.deposit(93, f.foreignSource, f.w(tagA), 500), /tag, source or room/],
    [f.deposit(94, f.sourceA, f.w(tagA), 500, { wrapper: true }), /not direct/],
    [f.deposit(95, f.sourceA, f.w(tagA), 500, { signer: f.sourceB }), /sender authority/],
    [f.deposit(96, f.sourceA, f.w(tagA), 500, { token: f.foreignSac }), /direct deposit/],
    [f.deposit(97, f.sourceA, f.w(tagA), 500, { eventTag: successor }), /does not match/],
    [replacementEpoch.deposit(97, f.sourceA, f.w(tagA), 500), /reset epoch/],
    [f.deposit(97, f.sourceA, f.w(tagA), 0), /positive routed/],
    [f.deposit(97, f.sourceA, f.foreignReceiver, 500), /positive routed/],
  ];
  const observed = f.balances(100, 1050, 3000, 4500);
  const { open, approval, opening } = setup(t, f, [first, alternateCursor, reusedCursor, late, successorDeposit, observed,
    ...bad.map(([capture]) => capture)]);
  {
    using sdk = open();
    assert.throws(() => sdk.credit(operator, roomA, first), /not issued/);
    sdk.issue(sponsorA, tagA);
    for (const [capture, reason] of bad) assert.throws(() => sdk.credit(operator, roomA, capture), reason);
    assert.throws(() => sdk.credit(operator, { ...roomA, gameId: 'other' }, first), /scope/);
    assert.throws(() => sdk.credit(operator, { ...roomA, projectId: 'other' }, first), /scope/);
    assert.throws(() => sdk.credit(operator, roomA, f.deposit(101, f.sourceA, f.w(tagA), 1)), /not an approved/);
    // The object properties cannot substitute a different transfer for the approved bytes.
    sdk.credit(operator, roomA, { ...successorDeposit, toJSON: () => first });
    assert.deepEqual(monetary(sdk.read(sponsorA, tagA)), ['500', '500', '0', '0']);
    assert.throws(() => sdk.credit(operator, roomA, alternateCursor), /coordinates/);
    assert.throws(() => sdk.credit(operator, roomA, reusedCursor), /coordinates/);
  }
  {
    using sdk = open();
    assert.throws(() => sdk.credit(operator, roomA, first), /Replayed/);
    assert.throws(() => sdk.retire(playerAgent, tagA), /authority/);
    sdk.retire(sponsorA, tagA);
    sdk.issue(sponsorA, successor);
    assert.throws(() => sdk.credit(operator, roomA, late), /retired/);
    assert.throws(() => sdk.issue(sponsorA, tagA), /retired/);
    assert.deepEqual(monetary(sdk.read(sponsorA, successor)), ['0', '0', '0', '0']);
    sdk.credit(operator, roomA, successorDeposit);
    assert.deepEqual(sdk.reconcile(operator, opening, observed).pool, { openingStroops: '25', observedStroops: '1050',
      availableStroops: '700', reservedStroops: '0', unattributedStroops: '325', matches: true });
  }
  assert.throws(() => open({ ...approval, routes: approval.routes.map(route => route.routeId === tagA
    ? { ...route, roomId: roomB.roomId } : route) }), /pinned epoch/);
  const next = replacementEpoch.deposit(90, f.sourceA, f.w(tagA), 500);
  using reset = open({ ...approval, pins: replacementEpoch.pins, captures: [routeDigest(next)],
    opening: routeDigest(replacementEpoch.balances(Number(f.pins.resetAnchor.ledger), 25, 3000, 4500)) });
  assert.throws(() => reset.read(sponsorA, tagA), /not issued/);
  reset.issue(sponsorA, tagA);
  reset.credit(operator, roomA, next); // Same transaction hash and RPC coordinates, but a different reset epoch.
  assert.deepEqual(monetary(reset.read(sponsorA, tagA)), ['500', '500', '0', '0']);
});

test('conflicting native transfer positions in the same envelope cannot credit again after restart', t => {
  const f = routeFixture();
  const conventional = f.deposit(90, f.sourceA, f.w(tagA), 500);
  const shifted = f.deposit(90, f.sourceA, f.w(tagA), 500, { shiftEvent: true, position: 2n });
  const observed = f.balances(91, 525, 3000, 4500);
  assert.equal(shifted.transaction.hash, conventional.transaction.hash);
  assert.notEqual(shifted.coordinates[0].eventIndex, conventional.coordinates[0].eventIndex);
  for (const [initial, conflicting] of [[conventional, shifted], [shifted, conventional]]) {
    const { open, opening } = setup(t, f, [conventional, shifted, observed]);
    {
      using sdk = open();
      sdk.issue(sponsorA, tagA);
      sdk.credit(operator, roomA, initial);
    }
    {
      using sdk = open();
      assert.throws(() => sdk.credit(operator, roomA, conflicting), /Replayed transaction/);
      assert.deepEqual(monetary(sdk.read(sponsorA, tagA)), ['500', '500', '0', '0']);
      const cut = sdk.reconcile(operator, opening, observed);
      assert.equal(cut.pool.matches, true);
      assert.equal(cut.pool.observedStroops, '525');
      assert(cut.recipients.every(row => row.matches));
    }
  }
});

test('a ledger application position belongs to one envelope across restart, independent of transfer index', t => {
  const f = routeFixture();
  const first = f.deposit(90, f.sourceA, f.w(tagA), 500);
  const conflict = f.deposit(90, f.sourceB, f.w(tagB), 200, { shiftEvent: true });
  const second = f.deposit(90, f.sourceB, f.w(tagB), 200, { position: 2n });
  const { open } = setup(t, f, [first, conflict, second]);
  {
    using sdk = open();
    sdk.issue(sponsorA, tagA);
    sdk.issue(sponsorB, tagB);
    sdk.credit(operator, roomA, first);
  }
  {
    using sdk = open();
    assert.throws(() => sdk.credit(operator, roomB, conflict), /event coordinates/);
    assert.deepEqual(monetary(sdk.read(sponsorB, tagB)), ['0', '0', '0', '0']);
    sdk.credit(operator, roomB, second);
    assert.deepEqual(monetary(sdk.read(sponsorB, tagB)), ['200', '200', '0', '0']);
    assert.deepEqual(monetary(sdk.read(sponsorA, tagA)), ['500', '500', '0', '0']);
  }
});

test('reviewed release IDs cannot debit a different W allocation or amount on the first request', t => {
  const f = routeFixture();
  const requestA = { routeId: tagA, releaseId: f.releaseId, amountStroops: '100' };
  const requestB = { routeId: tagB, releaseId: '77'.repeat(16), amountStroops: '100' };
  const depositA = f.deposit(90, f.sourceA, f.w(tagA), 500);
  const depositB = f.deposit(91, f.sourceB, f.w(tagB), 500);
  const releaseA = f.release(98);
  const releaseB = f.release(99, { id: requestB.releaseId });
  const snapshot = f.balances(99, 825, 3200, 4500);
  const { open, approval, opening } = setup(t, f, [depositA, depositB, releaseA, releaseB, snapshot],
    { releases: [requestA, requestB] });
  const swappedA = { ...requestA, routeId: tagB }, swappedB = { ...requestB, routeId: tagA };
  {
    using sdk = open();
    sdk.issue(sponsorA, tagA);
    sdk.issue(sponsorB, tagB);
    sdk.credit(operator, roomA, depositA);
    sdk.credit(operator, roomB, depositB);
    assert.throws(() => sdk.reserveRelease(operator, swappedA), /approved/);
    assert.throws(() => sdk.reserveRelease(operator, swappedB), /approved/);
    assert.throws(() => sdk.reserveRelease(operator, { ...requestA, amountStroops: '101' }), /approved/);
    assert.throws(() => sdk.reserveRelease(operator, { ...requestA, amountStroops: '99' }), /approved/);
    assert.throws(() => sdk.reserveRelease(operator, { ...requestA, releaseId: 'ab'.repeat(16) }), /approved/);
    assert.deepEqual(monetary(sdk.read(sponsorA, tagA)), ['500', '500', '0', '0']);
    assert.deepEqual(monetary(sdk.read(sponsorB, tagB)), ['500', '500', '0', '0']);
  }
  assert.throws(() => open({ ...approval, releases: [swappedA, swappedB] }), /pinned epoch/);
  {
    using sdk = open();
    assert.throws(() => sdk.confirmRelease(operator, requestA.releaseId, releaseA), /not reserved/);
    assert.throws(() => sdk.confirmRelease(operator, requestB.releaseId, releaseB), /not reserved/);
    assert.equal(sdk.reserveRelease(operator, requestA).roomId, roomA.roomId);
    assert.equal(sdk.reserveRelease(operator, requestB).roomId, roomB.roomId);
  }
  {
    using sdk = open();
    assert.equal(sdk.reserveRelease(operator, requestA).applied, false);
    assert.equal(sdk.reserveRelease(operator, requestB).applied, false);
    assert.equal(sdk.confirmRelease(operator, requestA.releaseId, releaseA).roomId, roomA.roomId);
    assert.equal(sdk.confirmRelease(operator, requestB.releaseId, releaseB).roomId, roomB.roomId);
    assert.deepEqual(monetary(sdk.read(sponsorA, tagA)), ['500', '400', '0', '100']);
    assert.deepEqual(monetary(sdk.read(sponsorB, tagB)), ['500', '400', '0', '100']);
    const cut = sdk.reconcile(operator, opening, snapshot);
    assert.deepEqual(cut.pool, { openingStroops: '25', observedStroops: '825', availableStroops: '800',
      reservedStroops: '0', unattributedStroops: '0', matches: true });
    assert.deepEqual(cut.recipients, [
      { treasury: f.treasury, openingStroops: '3000', observedStroops: '3200', releasedStroops: '200', matches: true },
      { treasury: f.otherTreasury, openingStroops: '4500', observedStroops: '4500', releasedStroops: '0', matches: true },
    ]);
  }
});

test('a sponsor source cannot also be any configured treasury', t => {
  const f = routeFixture();
  const { open, approval } = setup(t, f, []);
  const routes = approval.routes.map(route => route.routeId === tagB ? { ...route, source: f.otherTreasury } : route);
  assert.throws(() => open({ ...approval, routes }), /treasury.*sponsor source/i);
  assert.throws(() => open({ ...approval, routes: [...routes].reverse() }), /treasury.*sponsor source/i);
  assert.throws(() => open({ ...approval, routes: approval.routes.map(route => route.routeId === tagB
    ? { ...route, source: f.treasury } : route) }), /treasury.*sponsor source/i);
  using sdk = open();
  assert.equal(sdk.issue(sponsorB, tagB).source, f.sourceB);
});

test('approval must define unique release IDs against known W allocations', t => {
  const f = routeFixture();
  const { open, approval } = setup(t, f, []);
  const release = { routeId: tagA, releaseId: f.releaseId, amountStroops: '100' };
  const { releases, ...legacyApproval } = approval;
  assert.throws(() => open(legacyApproval), /Invalid offline route approval/);
  for (const invalid of [[release, { ...release, routeId: tagB }], [{ ...release, routeId: '999' }],
    [{ ...release, amountStroops: '0' }], [{ ...release, releaseId: 'invalid' }]]) {
    assert.throws(() => open({ ...approval, releases: invalid }), /Invalid or reused approved release/);
  }
  using sdk = open({ ...approval, releases: [release] });
  assert.equal(sdk.issue(sponsorA, tagA).applied, true);
});

test('only the exact operator-authorized release clears a held reservation', t => {
  const f = routeFixture();
  const deposit = f.deposit(91, f.sourceA, f.w(tagA), 1000);
  const excess = f.deposit(92, f.sourceA, f.w(tagA), 501);
  const early = f.release(90), permitted = f.release(99), sameReservationAgain = f.release(100);
  const newerConfig = f.release(98, { receiverConfigLedger: 99 });
  const denied = [f.release(93, { signer: f.sourceA }), f.release(94, { to: f.otherTreasury }),
    f.release(95, { id: '23'.repeat(16) }), f.release(96, { tag: f.otherTreasuryRouteId }), f.release(97, { units: 99 })];
  const unknown = f.balances(100, 925, 3100, 4500);
  const request = { routeId: tagA, releaseId: f.releaseId, amountStroops: '100' };
  const pending = { ...request, releaseId: '55'.repeat(16) };
  const { open, opening } = setup(t, f, [deposit, excess, early, permitted, sameReservationAgain, newerConfig, unknown, ...denied],
    { releases: [request, pending] });
  {
    using sdk = open();
    sdk.issue(sponsorA, tagA);
    sdk.credit(operator, roomA, deposit);
    assert.throws(() => sdk.credit(operator, roomA, excess), /exceeds/);
    assert.throws(() => sdk.confirmRelease(operator, f.releaseId, permitted), /not reserved/);
    assert.throws(() => sdk.reserveRelease(operator, { ...request, treasury: f.otherTreasury }), /Invalid release/);
    sdk.reserveRelease(operator, request);
    assert.throws(() => sdk.reserveRelease(operator, { ...request, routeId: tagB }), /Conflicting/);
    assert.throws(() => sdk.confirmRelease(operator, f.releaseId, early), /predates/);
    assert.throws(() => sdk.confirmRelease(operator, f.releaseId, newerConfig), /configuration snapshot is newer/);
    for (const capture of denied) assert.throws(() => sdk.confirmRelease(operator, f.releaseId, capture), /Ledger:/);
    assert.deepEqual(monetary(sdk.read(sponsorA, tagA)), ['1000', '900', '100', '0']);
    assert.equal(sdk.reconcile(operator, opening, unknown).pool.matches, false);
  }
  {
    using sdk = open();
    assert.throws(() => sdk.reserveRelease(operator, pending), /stopped/);
    assert.deepEqual(monetary(sdk.read(sponsorA, tagA)), ['1000', '900', '100', '0']);
    sdk.confirmRelease(operator, f.releaseId, permitted);
    assert.throws(() => sdk.confirmRelease(operator, f.releaseId, sameReservationAgain), /already confirmed/);
    assert.deepEqual(monetary(sdk.read(sponsorA, tagA)), ['1000', '900', '0', '100']);
    assert.equal(sdk.reconcile(operator, opening, unknown).pool.matches, true);
  }
});
