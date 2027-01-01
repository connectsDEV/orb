import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { reviewService } from './index.mjs';
import { exact, measurement, opaque, tariff } from '../metering/pricing.mjs';
import { SCHEMA, itemize, validUsd } from '../sponsor/accounting.mjs';
import { reconcile as historical } from '../sponsor/reconcile.mjs';
import { fingerprint, project, reportId, refusals, SERVICE_VERSION } from './projection.mjs';

export { fingerprint };
const digest = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const same = (actual, expected) => check(isDeepStrictEqual(actual, expected));
function check(ok) { if (!ok) throw new Error('Invalid or incomplete local service evidence.'); }
function once(ids, value) { check(opaque(value) && !ids.has(value)); ids.add(value); }

function verifyMeasurement(step, observed, terms, final) {
  const { result, usage, costs, evidenceId } = observed;
  check(exact(result, ['servedModel', 'gatewayEstimateUsd', 'choiceDigest']) && result.servedModel === terms.service.servedModel &&
    validUsd(result.gatewayEstimateUsd) && (final ? digest(result.choiceDigest) : result.choiceDigest === null));
  const reportedChargesUsd = Object.fromEntries(costs.providerReported.lines.map(({ meter, rate, amount }) =>
    [meter, rate === null ? null : { rate, charge: amount }]));
  const { providerId, catalogRatesUsd } = terms;
  check(evidenceId === reportId(step.stepId, providerId, usage, reportedChargesUsd, result));
  const report = { mode: 'incremental-delta', evidenceId, providerId, stepId: step.stepId, usage, reportedChargesUsd };
  same(observed, { ...measurement(step, providerId, catalogRatesUsd, report), result });
  // Cross-check against the older sponsorship itemizer's independent cache and decimal arithmetic.
  const comparison = itemize({ usage, gatewayEstimateUsd: result.gatewayEstimateUsd, providerReportedUsd: costs.providerReported.total },
    { ...catalogRatesUsd, other: null }, terms.service.services);
  for (const line of costs.catalogEstimate.lines) {
    const reference = comparison.providerCatalog.find(entry => entry.kind === line.meter);
    check(reference.quantity === line.quantity && reference.lineCost === line.amount);
  }
  check(comparison.tariffs.reduce((sum, line) => sum + BigInt(line.lineCost), 0n) === BigInt(observed.tariffStroops));
}

function verifyEvent(event, step, terms, ids) {
  const { projectId, buildId, roomId, service: { seatId, generation } } = terms;
  const { disposition, submissionId, outcome } = event;
  same(event, { projectId, buildId, roomId, seatId, generation, revision: Number(step.decisionId.slice(seatId.length + 1)),
    stepId: step.stepId, disposition, submissionId, outcome });
  check(disposition === null || disposition === 'late' || (step.phase === 'authorized' &&
    (disposition === 'claimed' || refusals.includes(disposition))));
  if (submissionId === null) check(outcome === null);
  else {
    once(ids, submissionId);
    check(disposition === 'claimed' && ['proposed', 'applied', 'rejected'].includes(outcome));
  }
}

function verifySettlement({ terms, book, channel }, last, authorized, held) {
  const { capStroops, paidStroops, returnedStroops, closeEvidenceId, returnEvidenceId, approvalDigest } = book;
  check(book.source === 'synthetic-offline' && book.evidenceMode === 'synthetic-not-mpp' && book.signedStroops === null &&
    digest(approvalDigest) && typeof book.stopped === 'boolean' && book.allocationId === terms.allocationId &&
    book.fundingId === terms.fundingId && capStroops === terms.capStroops && book.lastAuthorizationId === last &&
    book.authorizedStroops === String(authorized) && book.heldStroops === String(held) && authorized + held <= BigInt(capStroops) &&
    (book.fundedStroops === capStroops || (book.fundedStroops === '0' && !book.steps.length)));
  if (terms.service.mode === 'synthetic-not-mpp') check(channel === null);
  else {
    check(exact(channel, ['deposit', 'handoffs', 'close']) && Array.isArray(channel.handoffs));
    const deposit = { balance: capStroops, paid: '0', returned: '0', closed: false };
    if (channel.deposit === null) check(book.fundedStroops === '0');
    else {
      // The SDK binds the host's serialized field order, not our expected object's.
      const { evidenceId, ...observed } = channel.deposit;
      same(observed, deposit);
      check(evidenceId === fingerprint(['deposit', approvalDigest, terms.allocationId, terms.fundingId, observed]));
    }
    if (channel.close !== null) {
      check(book.stopped && !held && last);
      same(channel.close, { balance: '0', paid: String(authorized), returned: String(BigInt(capStroops) - authorized), closed: true });
    }
  }
  if (paidStroops === null) check(closeEvidenceId === null && returnedStroops === null);
  else {
    check(book.stopped && !held && paidStroops === String(authorized) && opaque(closeEvidenceId));
    if (channel) check(channel.close && closeEvidenceId === fingerprint(['recipient', approvalDigest, last, channel.close]));
  }
  if (returnedStroops === null) check(returnEvidenceId === null);
  else {
    check(opaque(returnEvidenceId) && closeEvidenceId !== returnEvidenceId && BigInt(capStroops) - authorized === BigInt(returnedStroops));
    if (channel) check(returnEvidenceId === fingerprint(['funder', approvalDigest, closeEvidenceId, channel.close]));
  }
}

function verifyContinuations(book, decisions, grants, progress) {
  if (!Object.hasOwn(book, 'continuations')) return 0n;
  const { continuations } = book;
  check(!book.stopped && exact(continuations, ['asOf', 'holds']));
  const { asOf, holds } = continuations;
  check(Number.isSafeInteger(asOf) && asOf > 0 && Array.isArray(holds) && holds.length > 0);
  let held = 0n, previousDecision = null;
  for (const row of holds) {
    check(row && typeof row === 'object');
    const { decisionId, grantId } = row;
    const step = progress.get(decisionId), decision = decisions.get(decisionId), grant = grants.get(grantId);
    check(step && grant && step.grantId === grantId && grant.decisionId === decisionId && asOf < grant.expiresAt &&
      (step.phase === 'reserved' ? step.sequence > 1 : ['issued', 'measured', 'authorization-unknown', 'authorized'].includes(step.phase)) &&
      (previousDecision === null || previousDecision < decisionId));
    let remaining = 0n;
    for (let index = step.sequence; index < decision.chunks.length; index++) {
      const { maximumPromptTokens, maximumOutputTokens } = decision.chunks[index];
      remaining += tariff(maximumPromptTokens, maximumOutputTokens);
    }
    check(remaining > 0n);
    same(row, { decisionId, grantId, expiresAt: grant.expiresAt, afterStepId: step.stepId,
      nextSequence: step.sequence + 1, heldStroops: String(remaining) });
    held += remaining;
    previousDecision = decisionId;
  }
  return held;
}

function verify({ terms, roles, book, consents, channel, effects }) {
  check(exact(roles, ['sponsorId', 'playerId', 'recipientId', 'returnRecipientId']) && Object.values(roles).every(digest) &&
    terms.version === SERVICE_VERSION && !Object.keys(roles).some(key => Object.hasOwn(terms, key)));
  const { decisions, grants } = reviewService({ ...terms, ...roles });
  const approved = new Set(), ids = new Set(), progress = new Map(), handed = [];
  check(Array.isArray(consents) && Array.isArray(book.steps) && Array.isArray(effects));
  check(exact(book, ['source', 'evidenceMode', 'approvalDigest', 'allocationId', 'fundingId', 'capStroops', 'fundedStroops',
    'stopped', 'heldStroops', 'measuredStroops', 'authorizedStroops', 'lastAuthorizationId', 'signedStroops', 'paidStroops',
    'returnedStroops', 'closeEvidenceId', 'returnEvidenceId', 'steps',
    ...(Object.hasOwn(book, 'continuations') ? ['continuations'] : [])]));
  for (const row of consents) {
    check(exact(row, ['grantId', 'sponsor', 'player']) && grants.has(row.grantId) &&
      typeof row.sponsor === 'boolean' && typeof row.player === 'boolean');
    once(ids, row.grantId);
    if (row.sponsor && row.player) approved.add(row.grantId);
  }
  let measured = 0n, held = 0n, events = 0, unresolved = 0;
  for (const row of book.steps) {
    const { phase, measurement: observed, authorization, authorizationEvidenceId, discardEvidenceId, ...step } = row;
    const { stepId, grantId, decisionId, sequence } = step;
    const decision = decisions.get(decisionId), prior = progress.get(decisionId);
    check(approved.has(grantId) && grants.get(grantId).decisionId === decisionId && /^[0-9a-f]{32}$/.test(stepId));
    once(ids, stepId);
    check(sequence === (prior?.sequence ?? 0) + 1 && (!prior || prior.phase === 'authorized' && prior.grantId === grantId));
    const chunk = decision.chunks[sequence - 1];
    check(chunk);
    same(step, { approvalDigest: book.approvalDigest, allocationId: terms.allocationId, stepId, grantId, decisionId,
      generation: decision.generation, sequence, previousAuthorizationId: prior?.stepId ?? null, ...chunk });
    progress.set(decisionId, row);
    const sent = ['authorization-unknown', 'authorized', 'absent'].includes(phase);
    check(sent || ['reserved', 'issued', 'measured', 'void', 'discarded'].includes(phase));
    check(!book.stopped || !['reserved', 'measured'].includes(phase));
    if (phase === 'discarded') once(ids, discardEvidenceId);
    else check(discardEvidenceId === null);
    if (observed !== null) {
      check(sent || phase === 'measured' || phase === 'void');
      once(ids, observed.evidenceId);
      verifyMeasurement(step, observed, terms, sequence === decision.chunks.length);
      measured += BigInt(observed.tariffStroops);
      if (observed.result.choiceDigest) verifyEvent(effects[events++], row, terms, ids);
    } else check(!sent && phase !== 'measured');
    if (['reserved', 'issued', 'measured', 'authorization-unknown'].includes(phase)) {
      held += observed ? BigInt(observed.tariffStroops) : tariff(step.maximumPromptTokens, step.maximumOutputTokens);
      if (phase !== 'reserved') unresolved++;
    }
    if (['authorized', 'absent'].includes(phase)) once(ids, authorizationEvidenceId);
    else check(authorizationEvidenceId === null);
    if (sent) handed.push({ step, row, proof: channel?.handoffs[handed.length] });
    else check(authorization === null);
  }
  check(unresolved <= 1 && events === effects.length && String(measured) === book.measuredStroops &&
    (!channel || channel.handoffs.length === handed.length));
  let authorized = 0n, last = null;
  handed.sort((a, b) => a.row.authorization.authorizationSequence - b.row.authorization.authorizationSequence);
  const confirmed = new Set();
  for (const [index, { step, row, proof }] of handed.entries()) {
    const { authorization, measurement, phase, authorizationEvidenceId } = row;
    const next = authorized + BigInt(measurement.tariffStroops);
    check(next <= BigInt(terms.capStroops) && (!step.previousAuthorizationId || confirmed.has(step.previousAuthorizationId)) &&
      (phase !== 'authorization-unknown' || index === handed.length - 1));
    same(authorization, { ...step, authorizationId: step.stepId, authorizationSequence: index + 1,
      measurementId: measurement.evidenceId, incrementStroops: measurement.tariffStroops,
      previousCumulativeStroops: String(authorized), cumulativeStroops: String(next) });
    if (channel) {
      if (proof === null) check(phase !== 'authorized');
      else {
        check(exact(proof, ['challengeDigest', 'binding', 'intentDigest', 'channel', 'externalId', 'amount', 'previous', 'receipt']) &&
          digest(proof.challengeDigest) && proof.binding === fingerprint([authorization, proof.challengeDigest]) &&
          proof.intentDigest === fingerprint(authorization) &&
          proof.channel === terms.allocationId && proof.externalId === step.stepId && proof.amount === measurement.tariffStroops &&
          proof.previous === String(authorized) && (proof.receipt === null || digest(proof.receipt)) &&
          (phase !== 'authorized' || proof.receipt === authorizationEvidenceId) && (phase !== 'absent' || !proof.receipt));
        once(ids, proof.challengeDigest);
      }
    }
    if (phase === 'authorized') {
      authorized = next;
      last = step.stepId;
      confirmed.add(last);
    }
  }
  verifySettlement({ terms, book, channel }, last, authorized, held + verifyContinuations(book, decisions, grants, progress));
}

export function reconcile(report, observations, trustedDigest) {
  if (report?.schema === SCHEMA && trustedDigest === undefined) return historical(report, observations);
  check(report?.schema === SERVICE_VERSION && observations?.schema === SERVICE_VERSION &&
    exact(observations, ['schema', 'terms', 'roles', 'consents', 'book', 'channel', 'effects']) &&
    fingerprint(observations) === trustedDigest);
  verify(observations);
  same(report, project(observations, 'operator'));
  const game = { accepted: 0, rejected: 0, unknown: 0, notSubmitted: 0 };
  for (const { effect } of report.attempts) game[effect.status === 'not-submitted' ? 'notSubmitted' : effect.status]++;
  return { ...report, game, independentProof: { liveLedger: false, usdSettlement: false, fairGameplay: false } };
}

function read(path) {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path));
  const value = JSON.parse(text);
  const canonical = JSON.stringify(value);
  check(text === canonical || text === canonical + '\n');
  return value;
}
if (import.meta.main) {
  const args = process.argv.slice(2);
  if (![2, 3].includes(args.length)) {
    console.error('Usage: node platform/service-evidence/reconcile.mjs report.json observations.json [trusted-v2-observations-sha256]');
    process.exitCode = 2;
  } else {
    try { console.log(JSON.stringify(reconcile(read(args[0]), read(args[1]), args[2]))); }
    catch { console.error('Local service reconciliation failed.'); process.exitCode = 1; }
  }
}
