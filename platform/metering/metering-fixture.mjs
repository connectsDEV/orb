import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { METERING_VERSION, openMeteringRegistry, meteringApprovalDigest } from '@bagle/service-metering';

const chunk = (chunkId, maximumPromptTokens, maximumOutputTokens) => ({ chunkId, maximumPromptTokens, maximumOutputTokens });
const terms = {
  version: METERING_VERSION, source: 'synthetic-offline', network: 'bagle-metering-offline', asset: 'test-stroop',
  projectId: 'project', buildId: 'build', roomId: 'room', epoch: 'fixture', allocationId: 'allocation', fundingId: 'funding',
  sponsorId: 'sponsor', playerId: 'player', providerId: 'provider', recipientId: 'test-payee', returnRecipientId: 'test-treasury',
  capStroops: '55', expiresAt: 100, catalogRatesUsd: { input: '0.01', cacheRead: '0.001', cacheWrite: null, output: '0.03' },
  decisions: [
    { decisionId: 'd1', generation: 'g1', chunks: [chunk('first', '10', '2'), chunk('next', '0', '3'), chunk('last', '0', '1')] },
    { decisionId: 'd2', generation: 'g2', chunks: [chunk('second-decision', '1', '2')] },
    { decisionId: 'd3', generation: 'g3', chunks: [chunk('competing', '10', '2')] },
  ],
  grants: [
    { grantId: 'grant', decisionId: 'd1', expiresAt: 90 },
    { grantId: 'alternate', decisionId: 'd1', expiresAt: 90 },
    { grantId: 'second', decisionId: 'd2', expiresAt: 90 },
    { grantId: 'competing', decisionId: 'd3', expiresAt: 90 },
  ],
};

export function meteringFixture(t, overrides) {
  const directory = mkdtempSync(join(tmpdir(), 'bagle-metering-'));
  const path = join(directory, 'metering.sqlite');
  const actors = Object.fromEntries(['owner', 'creator', 'sponsor', 'player', 'operator', 'provider', 'signer', 'observer', 'auditor', 'coder', 'playerAgent']
    .map(name => [name, Object.freeze({})]));
  const { owner, creator, sponsor, player, operator, provider, signer, observer, auditor } = actors;
  const principals = { owner, creator, sponsor, player, operator, provider, signer, observer, auditor };
  const approval = { ...structuredClone(terms), ...overrides };
  let now = 1;
  const clock = () => now;
  const registries = [];
  t.after(() => {
    for (const registry of registries) registry.close();
    rmSync(directory, { recursive: true, force: true });
  });
  function registry(at = path) {
    const result = openMeteringRegistry(at);
    registries.push(result);
    return result;
  }
  const initial = registry();
  const approvedDigest = meteringApprovalDigest(initial.id, approval);
  function connect(book = initial) {
    return book.openAllocation({ approval, approvedDigest }, principals, clock);
  }
  function consent(meter, ...grants) {
    for (const grant of grants) {
      meter.consent(sponsor, grant);
      meter.consent(player, grant);
    }
  }
  return { ...actors, path, approval, approvedDigest, principals, clock, meter: connect(), initial, consent, connect, registry,
    otherRegistry: () => registry(join(directory, 'another.sqlite')), setTime: at => { now = at; } };
}

export const firstChunk = Object.freeze({ grantId: 'grant', decisionId: 'd1', generation: 'g1', chunkId: 'first',
  sequence: 1, previousAuthorizationId: null });
export const followingChunk = authorizationId => ({ ...firstChunk, chunkId: 'next', sequence: 2, previousAuthorizationId: authorizationId });
export const secondDecision = Object.freeze({ grantId: 'second', decisionId: 'd2', generation: 'g2', chunkId: 'second-decision',
  sequence: 1, previousAuthorizationId: null });
export const competingDecision = Object.freeze({ grantId: 'competing', decisionId: 'd3', generation: 'g3', chunkId: 'competing',
  sequence: 1, previousAuthorizationId: null });
export const noCharges = Object.freeze({ input: null, cacheRead: null, cacheWrite: null, output: null });
export const tokenUsage = (promptTokens, outputTokens, cacheReadTokens = '0', cacheWriteTokens = '0') =>
  ({ promptTokens, outputTokens, cacheReadTokens, cacheWriteTokens });
export const providerReport = (step, usage, reportedChargesUsd = noCharges) => ({ mode: 'incremental-delta', evidenceId: `meter-${step.stepId}`,
  providerId: 'provider', stepId: step.stepId, usage, reportedChargesUsd });
export const authorizationOutcome = (intent, result = 'confirmed') => ({ authorizationId: intent.authorizationId, result,
  evidenceId: `outcome-${intent.authorizationId}` });
export const syntheticClose = ({ approvedDigest, approval }, finalAuthorizationId, paidStroops) => ({ approvalDigest: approvedDigest,
  allocationId: approval.allocationId, recipientId: approval.recipientId, finalAuthorizationId, paidStroops, evidenceId: 'close' });
export const syntheticReturn = ({ approvedDigest, approval }, returnedStroops) => ({ approvalDigest: approvedDigest,
  allocationId: approval.allocationId, recipientId: approval.returnRecipientId, closeEvidenceId: 'close', returnedStroops, evidenceId: 'refund' });
