import { isDeepStrictEqual as same } from 'node:util';
import { routeFixture } from '../../../tools/stellar/routes-v2-fixture.mjs';
import { beacon, beaconBuild } from '../../room/beacon/definition.mjs';
import { routeDigest, ROUTE_VERSION } from '../../routes/index.mjs';
import { auditRouteRpcExport } from '../../routes/rpc-audit.mjs';
import { ledgerAnchor } from '../../routes/rpc-fixture.mjs';
import { readPayerCut } from './payer.mjs';

function check(value) {
  if (!value) throw new Error('Inconsistent offline route funding evidence.');
}

/** Replay the unsigned route cut before binding its release to the service report. */
export function verifyFundingCut(fixture, local) {
  const { routeCut: { archive, review, manifest, allocations, approval }, routing, statement, report, funding } = fixture;
  const { approvalSha256, rpc, ...cachedAudit } = routing;
  const { provenance, evidence: rpcEvidence, ...audit } = auditRouteRpcExport({ archive, review, manifest, allocations,
    reviewDigest: rpc.reviewSha256 });
  const { status, ledgerInclusion, candidateRevision: preparationRevision, reviewDigest, archiveDigest } = provenance;
  check(status === 'local-fixture-only' && ledgerInclusion === 'not-established' && preparationRevision === local.revision);
  // RPC adds coordinates and ledger metadata to the allocation audit's transfer records.
  const evidence = rpcEvidence.map(({ ledger, ledgerHash, applicationOrder, operationIndex, eventIndex, feeStroops, ...row }) => row);
  check(audit.matches && audit.pool.unattributedStroops === '0' && same(cachedAudit, { ...audit, evidence }));
  const [first, second, release] = evidence;
  check(evidence.length === 3 && first.kind === 'deposit' && second.kind === 'deposit' && release.kind === 'release');
  const deposits = 2;
  check(same(rpc, { status, ledgerInclusion, preparationRevision, reviewSha256: reviewDigest, archiveSha256: archiveDigest,
    deposits, confirmedReleases: 1 }));

  const { source, routed } = local.parameters;
  const { campaignId, comparisonCampaignId, comparisonRoomId, serviceRouteId, comparisonRouteId,
    serviceDepositStroops, comparisonDepositStroops, releaseStroops, openingPoolStroops, comparisonTreasuryStroops } = routed;
  const { projectId, buildId, roomId, allocationId, fundingId, approvalDigest, charges } = report;
  check(projectId === beaconBuild.projectId && buildId === beaconBuild.buildId && roomId !== comparisonRoomId &&
    manifest.projectId === projectId && audit.pool.openingStroops === openingPoolStroops);
  const xdr = routeFixture();
  const { gameId } = beacon;
  const routes = [
    { routeId: serviceRouteId, sponsorId: 'fixture:sponsor-a', source: xdr.sourceA, gameId, campaignId, roomId,
      treasury: xdr.treasury, treasuryRouteId: xdr.treasuryRouteId, limitStroops: serviceDepositStroops },
    { routeId: comparisonRouteId, sponsorId: 'fixture:sponsor-b', source: xdr.sourceB, gameId, campaignId: comparisonCampaignId,
      roomId: comparisonRoomId, treasury: xdr.otherTreasury, treasuryRouteId: xdr.otherTreasuryRouteId, limitStroops: comparisonDepositStroops },
  ];
  const request = { routeId: serviceRouteId, releaseId: xdr.releaseId, amountStroops: releaseStroops };
  const { ledger } = xdr.pins.resetAnchor;
  const pins = { ...xdr.pins, resetAnchor: { ledger, ledgerHash: ledgerAnchor(Number(ledger)).hash } };
  check(same(manifest.pins, pins) && same(manifest.routes, routes.map(({ limitStroops, ...route }) => ({ ...route, retired: false }))) &&
    same(manifest.deposits, [
      { routeId: serviceRouteId, amountStroops: serviceDepositStroops, digest: first.digest },
      { routeId: comparisonRouteId, amountStroops: comparisonDepositStroops, digest: second.digest },
    ]) && same(manifest.releases, [{ ...request, digest: release.digest }]));
  check(routeDigest(approval) === approvalSha256 && same(approval, { version: ROUTE_VERSION, source, projectId,
    expiresAt: Number.MAX_SAFE_INTEGER, pins, routes, releases: [request],
    captures: [first.digest, second.digest, release.digest, manifest.closingDigest], opening: manifest.openingDigest }));

  const { balanceCut } = statement;
  const { releasedStroops, fundedStroops } = readPayerCut(balanceCut);
  check(release.amountStroops === releasedStroops && releasedStroops === fundedStroops &&
    fundedStroops === charges.capStroops && fundedStroops === charges.fundedStroops);
  check(same(audit.recipients, [
    { treasury: xdr.treasury, openingStroops: balanceCut.treasuryBeforeRelease, observedStroops: balanceCut.treasuryAfterRelease,
      releasedStroops, matches: true },
    { treasury: xdr.otherTreasury, openingStroops: comparisonTreasuryStroops, observedStroops: comparisonTreasuryStroops,
      releasedStroops: '0', matches: true },
  ]));
  check(same(funding, { projectId, buildId, roomId, routeId: release.routeId, releaseId: release.releaseId,
    releaseEvidenceSha256: release.digest, fixtureTreasury: xdr.treasury, allocationId, fundingId, approvalDigest, fundedStroops }));
  return { deposits, releasedStroops, fundedStroops, ledgerInclusion };
}
