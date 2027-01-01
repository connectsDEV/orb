import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { routeFixture } from '../../../tools/stellar/routes-v2-fixture.mjs';
import { auditSponsorRoutes, ROUTE_AUDIT_VERSION } from '../../routes/audit.mjs';
import { openSponsorRouteDispatch, ROUTE_DISPATCH_VERSION } from '../../routes/dispatch.mjs';
import { openSponsorRoutes, routeDigest, ROUTE_VERSION } from '../../routes/index.mjs';
import { auditRouteRpcExport } from '../../routes/rpc-audit.mjs';
import { closeTime, ledgerAnchor, makeRouteRpcFixture, reviewRouteRpcFixture } from '../../routes/rpc-fixture.mjs';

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

export function unsignedRouteInputs({ projectId, roomId }, plan) {
  const { routed, payerCut } = plan;
  const xdr = routeFixture();
  const { campaignId, comparisonRoomId, serviceRouteId, comparisonRouteId, serviceDepositStroops, comparisonDepositStroops,
    releaseStroops, openingPoolStroops, comparisonTreasuryStroops } = routed;
  assert.notEqual(comparisonRoomId, roomId);
  const gameId = 'beacon';
  const routes = [
    { routeId: serviceRouteId, sponsorId: sponsorA, source: xdr.sourceA, gameId, campaignId, roomId,
      treasury: xdr.treasury, treasuryRouteId: xdr.treasuryRouteId, limitStroops: serviceDepositStroops },
    { routeId: comparisonRouteId, sponsorId: sponsorB, source: xdr.sourceB, gameId, campaignId: routed.comparisonCampaignId, roomId: comparisonRoomId,
      treasury: xdr.otherTreasury, treasuryRouteId: xdr.otherTreasuryRouteId, limitStroops: comparisonDepositStroops },
  ];
  const request = { routeId: serviceRouteId, releaseId: xdr.releaseId, amountStroops: releaseStroops };
  const resetLedger = Number(xdr.pins.resetAnchor.ledger);
  const closingLedger = 100;
  const { resetAnchor, bind, exportArchive } = makeRouteRpcFixture(resetLedger, closingLedger);
  const pins = { ...xdr.pins, resetAnchor };
  const release = bind(xdr.release(99, { units: releaseStroops }));
  const receiverEntries = release.entries.slice(0, 2);
  const first = bind({ ...xdr.deposit(90, xdr.sourceA, xdr.w(serviceRouteId), serviceDepositStroops), entries: receiverEntries });
  const second = bind({ ...xdr.deposit(91, xdr.sourceB, xdr.w(comparisonRouteId), comparisonDepositStroops), entries: receiverEntries });
  const opening = bind(xdr.balances(resetLedger, openingPoolStroops, payerCut.treasuryBeforeRelease, comparisonTreasuryStroops));
  const poolAfterRelease = BigInt(openingPoolStroops) + BigInt(serviceDepositStroops) + BigInt(comparisonDepositStroops) - BigInt(releaseStroops);
  const closing = bind(xdr.balances(closingLedger, poolAfterRelease, payerCut.treasuryAfterRelease, comparisonTreasuryStroops));
  const captures = [first, second, release];
  const approval = { version: ROUTE_VERSION, source, projectId, expiresAt: Number.MAX_SAFE_INTEGER, pins,
    routes, releases: [request], captures: [...captures, closing].map(routeDigest), opening: routeDigest(opening) };
  const manifest = { version: ROUTE_AUDIT_VERSION, routeVersion: ROUTE_VERSION, source, projectId, pins,
    openingDigest: approval.opening, closingDigest: routeDigest(closing),
    routes: routes.map(({ limitStroops: _, ...route }) => ({ ...route, retired: false })),
    deposits: [{ routeId: serviceRouteId, amountStroops: serviceDepositStroops, digest: routeDigest(first) },
      { routeId: comparisonRouteId, amountStroops: comparisonDepositStroops, digest: routeDigest(second) }],
    releases: [{ ...request, digest: routeDigest(release) }] };
  return { approval, manifest, opening, closing, captures, archive: exportArchive(opening, closing, captures) };
}

export function checkRoutes({ after, retainIn }, { projectId, roomId }, plan, auditPins, roles) {
  const retained = retainIn !== undefined;
  const directory = retained ? join(retainIn, 'routes') : mkdtempSync(join(tmpdir(), 'bagle-metering-routes-'));
  if (retained) mkdirSync(directory, { mode: 0o700 });
  else after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'routes.sqlite');
  const { routed: { serviceRouteId, comparisonRouteId, comparisonRoomId, comparisonCampaignId, releaseStroops }, payerCut } = plan;
  const { creator, operator, sponsor, owner, signer, auditor } = roles;
  const sponsors = new Map([[sponsorA, sponsor], [sponsorB, Object.freeze({})]]);
  const refusals = checkRouteRefusals(path, { owner, creator, operator, signer, auditor, feePayer: Object.freeze({}), sponsors }, auditPins, serviceRouteId);
  const { approval, manifest, opening, closing, captures, archive } = unsignedRouteInputs({ projectId, roomId }, plan);
  const { routes, releases: [request] } = approval;
  const [first, second, release] = captures;
  const gameId = routes[0].gameId;
  const approvedDigest = routeDigest(approval);
  const config = { path, approval, approvedDigest };
  const reopen = () => openSponsorRoutes(config, { creator, operator, sponsors });
  using book = reopen();
  const scope = route => ({ projectId, gameId, campaignId: route.campaignId, roomId: route.roomId });
  assert.throws(() => book.issue(creator, serviceRouteId), /Sponsor consent/);
  for (const { routeId, sponsorId } of routes) book.issue(sponsors.get(sponsorId), routeId);
  assert.throws(() => book.read(sponsor, comparisonRouteId), /authority/);
  assert.throws(() => book.credit(operator, { ...scope(routes[0]), roomId: comparisonRoomId }, first), /scope/);
  assert.throws(() => book.credit(operator, { ...scope(routes[0]), campaignId: comparisonCampaignId }, first), /scope/);
  book.credit(operator, scope(routes[0]), first);
  book.credit(operator, scope(routes[1]), second);
  assert.throws(() => book.credit(operator, scope(routes[0]), first), /Replayed/);
  assert.throws(() => book.reserveRelease(operator, { ...request, amountStroops: String(BigInt(releaseStroops) + 1n) }), /approved release/);
  assert.equal(book.reserveRelease(operator, request).state, 'reserved');
  const confirmed = book.confirmRelease(operator, request.releaseId, release);
  assert.equal(confirmed.state, 'released');
  assert.throws(() => book.confirmRelease(operator, request.releaseId, release), /already confirmed/);
  const allocations = book.auditCut(operator);
  const audit = auditSponsorRoutes({ manifest, approvedDigest: routeDigest(manifest), opening, closing, captures, allocations });
  assert.ok(audit.matches && audit.pool.unattributedStroops === '0', 'The independent fixture route cut did not reconcile.');
  const [treasury] = audit.recipients;
  assert.equal(treasury.treasury, confirmed.treasury);
  assert.equal(treasury.observedStroops, payerCut.treasuryAfterRelease);

  const review = reviewRouteRpcFixture(archive, manifest, captures, auditPins.revision);
  const raw = auditRouteRpcExport({ archive, review, reviewDigest: routeDigest(review), manifest, allocations });
  assert.ok(raw.matches && raw.pool.unattributedStroops === '0', 'The raw fixture route cut did not reconcile.');
  assert.equal(raw.provenance.status, 'local-fixture-only');
  assert.equal(raw.provenance.ledgerInclusion, 'not-established');
  const deposits = raw.evidence.filter(row => row.kind === 'deposit').length;
  const confirmedReleases = raw.evidence.filter(row => row.kind === 'release').length;
  assert.equal(deposits, 2);
  assert.equal(confirmedReleases, 1);

  function rejectRaw(change, reason) {
    const altered = structuredClone(archive);
    change(altered);
    // Re-pin only the archive bytes, not the reviewed ledger, transfer or allocation identities.
    const alteredReview = { ...review, archiveDigest: routeDigest(altered) };
    assert.throws(() => auditRouteRpcExport({ archive: altered, review: alteredReview,
      reviewDigest: routeDigest(alteredReview), manifest, allocations }), reason);
  }
  rejectRaw(altered => {
    const { ledger } = altered.transfers[0].transaction.result;
    const reply = altered.ledgers.find(({ result }) => result.ledgers[0].sequence === ledger);
    reply.result.ledgers[0] = ledgerAnchor(ledger, closeTime(ledger), 101);
  }, /reviewed ledger/);
  rejectRaw(altered => {
    altered.transfers[0].events.result.events[0].value = altered.transfers[1].events.result.events[0].value;
  }, /event/);

  const { status, ledgerInclusion, candidateRevision: preparationRevision, reviewDigest, archiveDigest } = raw.provenance;
  function stop() {
    using reopened = reopen();
    reopened.stop(creator);
  }
  return { confirmed, approvalSha256: approvedDigest, audit, rpc: { status, ledgerInclusion, preparationRevision,
    reviewSha256: reviewDigest, archiveSha256: archiveDigest, deposits, confirmedReleases },
    routeCut: { archive, review, manifest, allocations, approval },
    book: { ...config, operator, sponsorFor: sponsorId => sponsors.get(sponsorId) }, stop,
    refusals: [...refusals, 'wrong-room', 'wrong-campaign', 'wrong-sponsor', 'replayed-deposit', 'changed-release-amount',
      'replayed-release', 'wrong-rpc-ledger', 'mutated-rpc-transfer'] };
}
