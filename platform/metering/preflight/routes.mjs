import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { routeFixture } from '../../../tools/stellar/routes-v2-fixture.mjs';
import { auditSponsorRoutes, ROUTE_AUDIT_VERSION } from '../../routes/audit.mjs';
import { openSponsorRouteDispatch, ROUTE_DISPATCH_VERSION } from '../../routes/dispatch.mjs';
import { openSponsorRoutes, routeDigest, ROUTE_VERSION } from '../../routes/index.mjs';

const source = 'synthetic-offline';
const sponsorA = 'fixture:sponsor-a', sponsorB = 'fixture:sponsor-b';
const costs = (assetStroops, feeStroops, usdMicros) => ({ assetStroops, feeStroops, usdMicros });

// This separate synthetic journal simulates a lost reply without sending anything.
// Only the fixture captures below can establish the service's funding cut.
function checkRouteRefusals(path, actors, pins, routeId) {
  const version = ROUTE_DISPATCH_VERSION;
  const policy = { version, source, exercise: 'w-routing', network: 'offline', projectId: 'fixture:beacon',
    poolId: 'fixture:pool', epochId: 'fixture:reset', asset: 'fixture:native-sac', adapters: ['primary', 'secondary'],
    ceilings: costs('10', '5', '6') };
  const policyDigest = routeDigest(policy);
  let now = 100;
  const open = adapterId => openSponsorRouteDispatch({ path, policy, policyDigest, adapterId }, actors, () => now);
  using first = open('primary');
  using second = open('secondary');
  const { owner, signer, feePayer, operator, sponsors } = actors;
  function approve(book, grantId, adapterId, actionCosts, obligation, { expiresAt = 200, sponsorId = sponsorA } = {}) {
    const action = { obligation, operation: 'release', routeId, sponsorId, account: 'fixture:release-authority',
      feeAccount: 'fixture:fee-account', recipient: 'fixture:campaign-treasury', adapterId, costs: actionCosts };
    const { revision, executableHash, parameterHash } = pins;
    const grant = { version, policyDigest, grantId, ownerDecision: 'fixture:preflight-only', issuedAt: 90, expiresAt,
      revision, executableHash, parameterHash, actions: [action] };
    const grantDigest = book.approve(owner, { grant, approvedDigest: routeDigest(grant) });
    return { grantDigest, revision, executableHash, parameterHash, action };
  }
  function consent(book, request) {
    for (const actor of [sponsors.get(request.action.sponsorId), signer, feePayer]) book.consent(actor, request);
    return request;
  }
  const expired = consent(first, approve(first, 'expiring', 'primary', costs('1', '0', '0'), '01'.repeat(16), { expiresAt: 110 }));
  now = 110;
  assert.throws(() => first.reserve(operator, expired), /approval is not current/);
  const claim = approve(first, 'primary-claim', 'primary', costs('6', '3', '4'), '02'.repeat(16));
  assert.throws(() => first.reserve(operator, claim), /consent/);
  assert.throws(() => first.reserve(operator, { ...claim, action: { ...claim.action, recipient: 'fixture:wrong-recipient' } }), /reviewed adapter/);
  assert.throws(() => first.reserve(operator, { ...claim, revision: 'other-candidate' }), /candidate has changed/);
  first.reserve(operator, consent(first, claim));
  first.dispatch(operator, claim); // Discard the simulated reply.
  const unknown = second.read(actors.auditor, claim.action.obligation);
  assert.equal(unknown.phase, 'unknown');
  assert.deepEqual(unknown.costs, claim.action.costs);
  assert.throws(() => first.dispatch(operator, claim), /reservation or replay/);
  const duplicate = consent(second, approve(second, 'second-grant', 'secondary', claim.action.costs, claim.action.obligation, { sponsorId: sponsorB }));
  assert.throws(() => second.reserve(operator, duplicate), /obligation already claimed/);
  const excess = [costs('5', '1', '1'), costs('1', '3', '1'), costs('1', '1', '3')];
  for (const [i, actionCosts] of excess.entries()) {
    const request = consent(second, approve(second, `excess-${i}`, 'secondary', actionCosts, String(i + 3).padStart(2, '0').repeat(16), { sponsorId: sponsorB }));
    assert.throws(() => second.reserve(operator, request), /aggregate/);
  }
  const last = consent(second, approve(second, 'last-credit', 'secondary', costs('4', '2', '2'), '06'.repeat(16), { sponsorId: sponsorB }));
  assert.equal(second.reserve(operator, last).phase, 'reserved');
  first.stop(feePayer);
  assert.equal(second.read(actors.auditor, last.action.obligation).phase, 'stopped');
  assert.equal(second.read(actors.auditor, unknown.obligation).phase, 'unknown');
  const observation = { obligation: unknown.obligation, dispatchId: unknown.dispatchId, outcome: 'not-applied',
    evidenceDigest: routeDigest({ fixture: 'lost-release', dispatchId: unknown.dispatchId }), actual: costs('0', '1', '0') };
  assert.throws(() => second.reconcile(operator, observation), /independent attestation/);
  const attestation = second.attest(actors.auditor, observation);
  const settled = second.reconcile(operator, attestation);
  assert.equal(settled.phase, 'not-applied');
  assert.deepEqual(settled.costs, observation.actual);
  assert.throws(() => second.reconcile(operator, attestation), /unknown dispatch/);
  return ['changed-candidate', 'wrong-recipient', 'missing-route-consent', 'expired-approval', 'duplicate-cross-adapter-obligation',
    'aggregate-asset-fee-and-usd', 'fee-payer-stop', 'unknown-release-no-retry', 'unattested-release', 'duplicate-release-reconciliation'];
}

export function checkRoutes({ after }, { projectId, roomId }, plan, auditPins, roles) {
  const directory = mkdtempSync(join(tmpdir(), 'bagle-metering-routes-'));
  after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'routes.sqlite');
  const { routed, payerCut } = plan;
  const xdr = routeFixture();
  const { campaignId, comparisonRoomId, serviceRouteId, comparisonRouteId, serviceDepositStroops, comparisonDepositStroops,
    releaseStroops, openingPoolStroops, comparisonTreasuryStroops } = routed;
  assert.notEqual(comparisonRoomId, roomId);
  const { creator, operator, sponsor, owner, signer, auditor } = roles;
  const sponsors = new Map([[sponsorA, sponsor], [sponsorB, Object.freeze({})]]);
  const refusals = checkRouteRefusals(path, { owner, creator, operator, signer, auditor, feePayer: Object.freeze({}), sponsors }, auditPins, serviceRouteId);
  const gameId = 'beacon';
  const routes = [
    { routeId: serviceRouteId, sponsorId: sponsorA, source: xdr.sourceA, gameId, campaignId, roomId,
      treasury: xdr.treasury, treasuryRouteId: xdr.treasuryRouteId, limitStroops: serviceDepositStroops },
    { routeId: comparisonRouteId, sponsorId: sponsorB, source: xdr.sourceB, gameId, campaignId: routed.comparisonCampaignId, roomId: comparisonRoomId,
      treasury: xdr.otherTreasury, treasuryRouteId: xdr.otherTreasuryRouteId, limitStroops: comparisonDepositStroops },
  ];
  const request = { routeId: serviceRouteId, releaseId: xdr.releaseId, amountStroops: releaseStroops };
  const first = xdr.deposit(90, xdr.sourceA, xdr.w(serviceRouteId), serviceDepositStroops);
  const second = xdr.deposit(91, xdr.sourceB, xdr.w(comparisonRouteId), comparisonDepositStroops);
  const release = xdr.release(99, { units: releaseStroops });
  const opening = xdr.balances(Number(xdr.pins.resetAnchor.ledger), openingPoolStroops, payerCut.treasuryBeforeRelease, comparisonTreasuryStroops);
  const poolAfterRelease = BigInt(openingPoolStroops) + BigInt(serviceDepositStroops) + BigInt(comparisonDepositStroops) - BigInt(releaseStroops);
  const closing = xdr.balances(100, poolAfterRelease, payerCut.treasuryAfterRelease, comparisonTreasuryStroops);
  const captures = [first, second, release];
  const approval = { version: ROUTE_VERSION, source, projectId, expiresAt: Number.MAX_SAFE_INTEGER, pins: xdr.pins,
    routes, releases: [request], captures: [...captures, closing].map(routeDigest), opening: routeDigest(opening) };
  const approvedDigest = routeDigest(approval);
  using book = openSponsorRoutes({ path, approval, approvedDigest }, { creator, operator, sponsors });
  const scope = route => ({ projectId, gameId, campaignId: route.campaignId, roomId: route.roomId });
  assert.throws(() => book.issue(creator, serviceRouteId), /Sponsor consent/);
  for (const { routeId, sponsorId } of routes) book.issue(sponsors.get(sponsorId), routeId);
  assert.throws(() => book.read(sponsor, comparisonRouteId), /authority/);
  assert.throws(() => book.credit(operator, { ...scope(routes[0]), roomId: comparisonRoomId }, first), /scope/);
  assert.throws(() => book.credit(operator, { ...scope(routes[0]), campaignId: routed.comparisonCampaignId }, first), /scope/);
  book.credit(operator, scope(routes[0]), first);
  book.credit(operator, scope(routes[1]), second);
  assert.throws(() => book.credit(operator, scope(routes[0]), first), /Replayed/);
  assert.throws(() => book.reserveRelease(operator, { ...request, amountStroops: String(BigInt(releaseStroops) + 1n) }), /approved release/);
  assert.equal(book.reserveRelease(operator, request).state, 'reserved');
  const confirmed = book.confirmRelease(operator, request.releaseId, release);
  assert.equal(confirmed.state, 'released');
  assert.throws(() => book.confirmRelease(operator, request.releaseId, release), /already confirmed/);
  book.stop(creator);
  const manifest = { version: ROUTE_AUDIT_VERSION, routeVersion: ROUTE_VERSION, source, projectId, pins: xdr.pins,
    openingDigest: approval.opening, closingDigest: routeDigest(closing),
    routes: routes.map(({ limitStroops: _, ...route }) => ({ ...route, retired: false })),
    deposits: [{ routeId: serviceRouteId, amountStroops: serviceDepositStroops, digest: routeDigest(first) },
      { routeId: comparisonRouteId, amountStroops: comparisonDepositStroops, digest: routeDigest(second) }],
    releases: [{ ...request, digest: routeDigest(release) }] };
  const audit = auditSponsorRoutes({ manifest, approvedDigest: routeDigest(manifest), opening, closing, captures,
    allocations: book.auditCut(operator) });
  assert.ok(audit.matches && audit.pool.unattributedStroops === '0', 'The independent fixture route cut did not reconcile.');
  const [treasury] = audit.recipients;
  assert.equal(treasury.treasury, confirmed.treasury);
  assert.equal(treasury.observedStroops, payerCut.treasuryAfterRelease);
  return { confirmed, approvalSha256: approvedDigest, audit, refusals: [...refusals, 'wrong-room', 'wrong-campaign', 'wrong-sponsor',
    'replayed-deposit', 'changed-release-amount', 'replayed-release'] };
}
