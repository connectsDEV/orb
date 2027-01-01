import { createHash } from 'node:crypto';
import { canonical } from '../room/protocol.mjs';
import { TARIFF, tariff, total } from '../metering/pricing.mjs';
import { itemize } from '../sponsor/accounting.mjs';

export const SERVICE_VERSION = 'bagle/service-evidence/v2';
export const fingerprint = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const reportId = (stepId, providerId, usage, charges, result) =>
  createHash('sha256').update(canonical([stepId, providerId, usage, charges, result])).digest('hex');
const stale = ['stale', 'expired', 'revoked', 'already_acted'];
export const refusals = Object.freeze([...stale, 'illegal_choice', 'pending_effect', 'closed']);
const withPayer = line => ({ ...line, payer: 'provider-fixture-customer' });

function outcome(event) {
  const submissionId = event?.submissionId ?? null;
  const disposition = event?.disposition ?? null;
  const status = event?.outcome === 'applied' ? 'accepted' : event?.outcome === 'rejected' || refusals.includes(disposition)
    ? 'rejected' : disposition === 'claimed' ? 'unknown' : 'not-submitted';
  return { status, submissionId, disposition, late: disposition === 'late' || stale.includes(disposition) };
}

function costs(steps, { catalogRatesUsd, service }) {
  const catalog = [], reported = [], gateway = [], tariffs = [];
  let otherCosts, providerActual, other;
  let reservation = 0n;
  for (const { stepId, maximumPromptTokens, maximumOutputTokens, measurement } of steps) {
    const bound = tariff(maximumPromptTokens, maximumOutputTokens);
    reservation += bound;
    const lines = itemize({ usage: measurement?.usage ?? null, providerReportedUsd: measurement?.costs.providerReported.total ?? null,
      gatewayEstimateUsd: measurement?.result.gatewayEstimateUsd ?? null, maximumTokens: { maximumPromptTokens, maximumOutputTokens },
      reservationStroops: String(bound), tariffStroops: measurement?.tariffStroops ?? null },
    { ...catalogRatesUsd, other: null }, service.services);
    // Service terms apply once per attempt, not once per bounded token request.
    otherCosts ??= lines.otherCosts;
    providerActual ??= lines.providerActual;
    other ??= lines.providerCatalog.at(-1);
    gateway.push({ stepId, ...lines.gatewayEstimate });
    tariffs.push({ stepId, ...lines.reservation, lines: lines.tariffs, tariffStroops: lines.tariffStroops });
    if (!measurement) continue;
    catalog.push(...measurement.costs.catalogEstimate.lines.map(withPayer));
    reported.push(...measurement.costs.providerReported.lines.map(withPayer));
  }
  const subtotal = lines => steps.every(step => step.measurement) ? total(lines) : null;
  return { reservationStroops: String(reservation), tariffs, currency: 'USD', catalog, catalogEstimateUsd: subtotal(catalog),
    reported, providerReportedUsd: subtotal(reported), gateway, providerActual, other, otherCosts,
    recoveredUsd: null, unrecoveredUsd: null, collectibleUsd: null };
}

export function project({ terms, roles, book, channel, effects, consents }, viewer) {
  const { projectId, buildId, roomId, epoch, allocationId, fundingId, providerId, service } = terms;
  const { mode, seatId, generation, servedModel } = service;
  const attempts = new Map();
  const events = new Map(effects.map(event => [event.stepId, event]));
  const proofs = new Map(channel?.handoffs.filter(Boolean).map(row => [row.externalId, row]));
  for (const step of book.steps) {
    if (!attempts.has(step.decisionId)) attempts.set(step.decisionId, []);
    attempts.get(step.decisionId).push(step);
  }
  const { capStroops, fundedStroops, heldStroops, measuredStroops, authorizedStroops, paidStroops, returnedStroops,
    stopped, lastAuthorizationId, closeEvidenceId, returnEvidenceId, approvalDigest } = book;
  const unknown = book.steps.some(step => step.phase === 'authorization-unknown');
  return { schema: SERVICE_VERSION, source: 'synthetic-offline', mode, viewer, projectId, buildId, roomId, epoch,
    allocationId, fundingId, approvalDigest, tariff: TARIFF, stopped,
    ...(viewer === 'operator' ? { roles, consents, ...(book.continuations ? { continuations: book.continuations } : {}) } :
      { sponsor: roles.sponsorId }),
    charges: { currency: 'XLM:stroop', capStroops, fundedStroops, heldStroops, measuredStroops, authorizedStroops,
      signedStroops: channel && !unknown ? authorizedStroops : null, lastAuthorizationId, paidStroops, returnedStroops,
      depositEvidenceId: channel?.deposit?.evidenceId ?? null, observedDepositStroops: channel?.deposit?.balance ?? null,
      feeStroops: channel ? '0' : null, closeEvidenceId, returnEvidenceId,
      unrecoveredStroops: returnedStroops === null ? null : String(BigInt(fundedStroops) - BigInt(paidStroops) - BigInt(returnedStroops)),
      providerInvoicesVerified: false, live: false },
    attempts: Array.from(attempts.values(), steps => {
      const [first] = steps;
      const last = steps.at(-1);
      return { attemptId: first.stepId, seatId, generation, revision: Number(first.decisionId.slice(seatId.length + 1)),
        decisionId: first.decisionId, requestGroupId: first.grantId, requestGenerationId: first.generation, providerId, servedModel,
        increments: steps.map(({ stepId, sequence, chunkId, phase, measurement, authorization, authorizationEvidenceId, discardEvidenceId }) => ({
          stepId, sequence, chunkId, phase, measurementId: measurement?.evidenceId ?? null,
          incrementStroops: measurement?.tariffStroops ?? null, authorizationId: authorization?.authorizationId ?? null,
          authorizationSequence: authorization?.authorizationSequence ?? null, challengeDigest: proofs.get(stepId)?.challengeDigest ?? null,
          cumulativeStroops: authorization?.cumulativeStroops ?? null, authorizationEvidenceId, discardEvidenceId,
        })), costs: costs(steps, terms), effect: outcome(events.get(last.stepId)) };
    }) };
}
