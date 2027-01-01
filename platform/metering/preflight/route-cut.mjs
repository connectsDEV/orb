import { isDeepStrictEqual as same } from 'node:util';
import { beaconBuild } from '../../room/beacon/definition.mjs';
import { routeDigest } from '../../routes/index.mjs';
import { auditRouteRpcExport } from '../../routes/rpc-audit.mjs';
import { reviewRouteRpcFixture } from '../../routes/rpc-fixture.mjs';
import { unsignedRouteInputs } from './routes.mjs';
import { readPayerCut } from './payer.mjs';

function check(value) {
  if (!value) throw new Error('Inconsistent offline route funding evidence.');
}

/** Replay the unsigned route cut before binding its release to the service report. */
export function verifyFundingCut(fixture, local) {
  const { routeCut: { archive, review, manifest, allocations, approval }, routing, statement, report, funding } = fixture;
  const { approvalSha256, rpc, ...cachedAudit } = routing;
  // Transaction body hashes alone exclude envelope signatures. Require the
  // entire original unsigned wire image before auditing the supplied evidence.
  const expected = unsignedRouteInputs(report, local.parameters);
  check(same(archive, expected.archive) && same(approval, expected.approval) && same(manifest, expected.manifest) &&
    routeDigest(approval) === approvalSha256 &&
    same(review, reviewRouteRpcFixture(expected.archive, expected.manifest, expected.captures, local.revision)));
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

  const { comparisonRoomId, openingPoolStroops, comparisonTreasuryStroops } = local.parameters.routed;
  const { projectId, buildId, roomId, allocationId, fundingId, approvalDigest, charges, epoch } = report;
  check(projectId === beaconBuild.projectId && buildId === beaconBuild.buildId && roomId !== comparisonRoomId &&
    epoch === 'controlled' && audit.pool.openingStroops === openingPoolStroops);
  const [{ treasury }, { treasury: otherTreasury }] = approval.routes;
  const { balanceCut } = statement;
  const { releasedStroops, fundedStroops } = readPayerCut(balanceCut);
  check(release.amountStroops === releasedStroops && releasedStroops === fundedStroops &&
    fundedStroops === charges.capStroops && fundedStroops === charges.fundedStroops);
  check(same(audit.recipients, [
    { treasury, openingStroops: balanceCut.treasuryBeforeRelease, observedStroops: balanceCut.treasuryAfterRelease,
      releasedStroops, matches: true },
    { treasury: otherTreasury, openingStroops: comparisonTreasuryStroops, observedStroops: comparisonTreasuryStroops,
      releasedStroops: '0', matches: true },
  ]));
  check(same(funding, { projectId, buildId, roomId, routeId: release.routeId, releaseId: release.releaseId,
    releaseEvidenceSha256: release.digest, fixtureTreasury: treasury, allocationEpoch: epoch, allocationId, fundingId, approvalDigest, fundedStroops }));
  return { deposits, releasedStroops, fundedStroops, ledgerInclusion };
}
