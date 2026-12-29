import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { amount, effectKeys, exact, hexId, insist, itemize, opaque, positive, same, SCHEMA, scopeKeys, SOURCE,
  STAGES, TARIFF, validatePricing, validateUsage, validUsd } from './accounting.mjs';

const reportedKeys = ['schema', 'source', 'scope', 'allocationId', 'allocation', 'campaignId', 'routeId', 'capStroops', 'provider', 'servedModel',
  'activity', 'tariff', 'expiresAt', 'stopReason', 'catalog', 'services', 'attempts', 'increments', 'settlement', 'campaigns', 'funding'];
const attemptKeys = ['attemptId', 'decisionId', 'seatId', 'generation', 'revision', 'reservationStroops', 'maximumTokens', 'status',
  'reason', 'requestGroupId', 'requestGenerationId', 'usage', 'providerReportedUsd', 'gatewayEstimateUsd', 'tariffStroops',
  'receiptId', 'authorizationId', 'dispatchClaimed', 'deliveryNote', 'lateResult', 'submissionId', 'effectStatus', 'costs'];
const settlementKeys = ['phase', 'currency', 'provenance', 'closeObserved', 'effectiveAt', 'authorizedStroops', 'channelAuthorizedStroops',
  'pendingHoldStroops', 'payoutStroops', 'refundStroops', 'refundSource', 'unrecoveredStroops', 'fees', 'totalFeesStroops'];
const statuses = ['in-flight', 'measured', 'ready', 'offered', 'failed', 'uncertain', 'unmeasurable'];
const reasons = ['operator-stop', 'expired', 'exhausted', 'interrupted-restart', 'gateway-timeout', 'interrupted',
  'gateway-interrupted', 'authorization-conflict', 'duplicate-completion', 'usage-over-envelope', 'signer-confirmed-unsigned',
  'gateway-refused', 'invalid-fixture-completion', 'missing-or-invalid-usage'];
const phases = ['initial', 'reserved', 'released', 'opening', 'active', 'closing', 'waiting', 'refund-pending', 'refunding', 'reconciled'];
const nullable = (value, check) => value === null || check(value);
const tariff = ({ promptTokens, outputTokens }) => BigInt(promptTokens) + 5n * BigInt(outputTokens);
const once = (seen, id) => { insist(!seen.has(id), 'Reused evidence identity.'); seen.add(id); };
const validBinding = row => opaque(row.seatId) && positive(row.generation) && positive(row.revision);
function decisionFor(report, attempt) {
  const parts = [report.allocationId, ...scopeKeys.map(key => report.scope[key]), attempt.seatId, attempt.revision];
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32);
}

function funding(report) {
  const { campaigns, funding: history, settlement, allocation, campaignId, routeId, capStroops } = report;
  const state = settlement.phase === 'initial' ? null : settlement.phase === 'reserved' ? 'reserved'
    : settlement.phase === 'reconciled' ? 'reconciled' : 'released';
  const confirmed = state === 'released' || state === 'reconciled';
  insist(state === null ? allocation === null
    : exact(allocation, ['campaignId', 'amountStroops', 'state']) && allocation.campaignId === campaignId &&
      allocation.amountStroops === capStroops && allocation.state === state, 'Allocation and channel phase disagree.');
  insist([1, 2].includes(campaigns.length) && Array.isArray(history) && history.length === (confirmed ? campaigns.length : 0));
  const seenCampaigns = new Set(), seenRoutes = new Set();
  const fields = ['treasuryHeldStroops', 'spentStroops', 'creditedStroops', 'reservedStroops', 'releasedStroops', 'releasableStroops'];
  const fundingKeys = ['campaignId', 'routeId', 'creditedStroops', 'releasedStroops', 'releasableStroops'];
  let replayedCredit;
  for (const row of campaigns) {
    insist(exact(row, ['campaignId', 'routeId', 'stopped', ...fields]) && hexId(row.campaignId) && amount(row.routeId) &&
      fields.every(key => amount(row[key])) && typeof row.stopped === 'boolean');
    once(seenCampaigns, row.campaignId);
    once(seenRoutes, row.routeId);
    const selected = row.campaignId === campaignId;
    insist(!selected || row.routeId === routeId);
    // Other releases may increase these totals, but this allocation's contribution cannot be absent.
    if (selected) insist(
      (state !== 'reserved' || BigInt(row.reservedStroops) >= BigInt(capStroops)) &&
      (state !== 'released' || BigInt(row.releasedStroops) >= BigInt(capStroops)) &&
      (state !== 'reconciled' || (BigInt(row.spentStroops) >= BigInt(settlement.payoutStroops) &&
        BigInt(row.treasuryHeldStroops) >= BigInt(settlement.refundStroops))),
    'Lifetime campaign balance is missing this allocation’s movement.');
    insist(fields.filter(key => key !== 'creditedStroops').reduce((sum, key) => sum + BigInt(row[key]), 0n) ===
      BigInt(row.creditedStroops), 'Lifetime campaign balance does not conserve credit.');
    if (confirmed) {
      const matches = history.filter(credit => credit?.campaignId === row.campaignId);
      const [credit] = matches;
      insist(matches.length === 1 && exact(credit, fundingKeys) && credit.routeId === row.routeId &&
        amount(credit.creditedStroops) && amount(credit.releasableStroops) &&
        credit.releasedStroops === (selected ? capStroops : '0') &&
        BigInt(credit.creditedStroops) === BigInt(credit.releasedStroops) + BigInt(credit.releasableStroops) &&
        BigInt(credit.creditedStroops) <= BigInt(row.creditedStroops), 'Allocation funding replay does not reconcile.');
      replayedCredit ??= credit.creditedStroops;
      insist(replayedCredit === credit.creditedStroops, 'Allocation deposits are not equal.');
    }
  }
  insist(seenCampaigns.has(campaignId), 'Missing selected campaign.');
}

function checkSettlement(report, authorized, offered, held) {
  const s = report.settlement;
  insist(exact(s, settlementKeys) && s.currency === 'XLM:stroop' && s.provenance === SOURCE && phases.includes(s.phase) &&
    typeof s.closeObserved === 'boolean' && nullable(s.effectiveAt, positive) &&
    s.authorizedStroops === String(authorized) && amount(s.channelAuthorizedStroops) &&
    (BigInt(s.channelAuthorizedStroops) === authorized || (offered !== null && BigInt(s.channelAuthorizedStroops) === offered)) &&
    s.pendingHoldStroops === String(held) && authorized + held <= BigInt(report.capStroops), 'Invalid settlement balances.');
  insist(Array.isArray(s.fees) && s.fees.length <= STAGES.length &&
    s.fees.every(row => exact(row, ['kind', 'transactionId', 'feeStroops']) && STAGES.includes(row.kind) &&
      hexId(row.transactionId) && amount(row.feeStroops)));
  const kinds = new Set(), tx = new Set();
  let fees = 0n;
  for (const row of s.fees) {
    once(kinds, row.kind); once(tx, row.transactionId);
    fees += BigInt(row.feeStroops);
  }
  const open = phases.indexOf(s.phase) >= phases.indexOf('active');
  const closed = phases.indexOf(s.phase) >= phases.indexOf('refund-pending');
  const closing = phases.indexOf(s.phase) >= phases.indexOf('closing');
  insist(open || (report.attempts.length === 0 && report.increments.length === 0), 'Attempts require an observed channel open.');
  insist(!closing || report.stopReason !== null, 'Cannot close without Stop evidence.');
  insist(!closing || (offered === null && held === 0n), 'Cannot close with pending paid work.');
  insist((s.phase !== 'closing' || authorized > 0n) && (s.phase !== 'waiting' || authorized === 0n),
    'Prepared close phase does not match the acknowledged commitment.');
  insist(Array.isArray(report.campaigns) &&
    (report.campaigns.length === 2 ? kinds.has('deposit-a') === kinds.has('deposit-b') : !kinds.has('deposit-b')) &&
    (s.phase === 'initial' || kinds.has('deposit-a')) && kinds.has('open') === open &&
    kinds.has('release') === !['initial', 'reserved'].includes(s.phase) &&
    Number(kinds.has('close')) + Number(kinds.has('close_start')) === Number(closed) &&
    s.closeObserved === closed && (s.effectiveAt !== null) === closed &&
    s.totalFeesStroops === String(fees) && (!kinds.has('refund') || s.phase === 'reconciled'), 'Invalid staged settlement evidence.');
  insist(closed ? (s.payoutStroops === String(authorized) && (authorized === 0n) === kinds.has('close_start')) : s.payoutStroops === null,
    'Observed payout is not an acknowledged commitment.');
  insist(s.phase === 'reconciled' ? amount(s.refundStroops) : s.refundStroops === null, 'Refund is not a confirmed return.');
  const differentRefund = kinds.has('refund');
  insist(s.refundStroops === null || s.refundStroops === '0' ? s.refundSource === null && !differentRefund
    : differentRefund ? s.refundSource === 'refund' : kinds.has('close') && s.refundSource === 'close',
  'Refund is missing a distinct observed stage or claims a zero return transfer.');
  const remaining = BigInt(report.capStroops) - BigInt(s.payoutStroops ?? 0) - BigInt(s.refundStroops ?? 0);
  insist(remaining >= 0n && (!open ? s.unrecoveredStroops === null : s.unrecoveredStroops === String(remaining)) &&
    (s.phase !== 'reconciled' || remaining === 0n) &&
    (!['refund-pending', 'refunding'].includes(s.phase) || remaining > 0n), 'Unrecovered funds do not reconcile.');
  funding(report);
}

/** Compare redacted charge and room evidence without the operator, SQLite or a network. */
export function reconcile(report, room) {
  insist(exact(report, reportedKeys) && exact(room, ['schema', 'source', 'scope', 'allocationId', 'effects']) &&
    report.schema === SCHEMA && room.schema === SCHEMA && report.source === SOURCE && room.source === SOURCE &&
    exact(report.scope, scopeKeys) && exact(room.scope, scopeKeys) && scopeKeys.every(key => opaque(report.scope[key])) &&
    same(report.scope, room.scope, scopeKeys) && hexId(report.allocationId) && report.allocationId === room.allocationId &&
    hexId(report.campaignId) && amount(report.routeId) && amount(report.capStroops) && report.capStroops !== '0' &&
    [report.provider, report.activity].every(opaque) && typeof report.servedModel === 'string' &&
    /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,159}$/.test(report.servedModel) && positive(report.expiresAt) &&
    report.tariff === TARIFF && nullable(report.stopReason, value => reasons.includes(value)) &&
    Array.isArray(report.attempts) && Array.isArray(report.increments) && Array.isArray(room.effects));
  validatePricing(report.catalog, report.services);
  const decisions = new Set(), requests = new Set(), generations = new Set(), receipts = new Set();
  const attempts = new Map(), payments = new Map(), effects = new Map(), submissions = new Set();
  const cap = BigInt(report.capStroops);
  let held = 0n, minimumPriorExposure = 0n, unknownProvider = 0, authorized = 0n, offered = null, unsigned = false;
  for (const row of room.effects) {
    insist(exact(row, ['attemptId', ...effectKeys]) && same(row, report.scope, scopeKeys) && validBinding(row) &&
      hexId(row.attemptId) && !effects.has(row.attemptId) && ['accepted', 'rejected', 'unknown'].includes(row.status) &&
      (row.status === 'unknown' ? nullable(row.submissionId, opaque) : opaque(row.submissionId)), 'Mismatched room evidence.');
    if (row.submissionId !== null) once(submissions, row.submissionId);
    effects.set(row.attemptId, row);
  }
  for (const row of report.attempts) {
    insist(exact(row, attemptKeys) && validBinding(row) && hexId(row.attemptId) && !attempts.has(row.attemptId) &&
      row.decisionId === decisionFor(report, row) && nullable(row.receiptId, hexId) && nullable(row.authorizationId, hexId) &&
      statuses.includes(row.status) &&
      nullable(row.reason, value => reasons.includes(value)) && nullable(row.deliveryNote, value => ['late', 'stopped', 'invalid-choice'].includes(value)) &&
      typeof row.dispatchClaimed === 'boolean' && typeof row.lateResult === 'boolean' &&
      (!row.lateResult || (row.status === 'failed' && !row.dispatchClaimed)) &&
      nullable(row.requestGroupId, hexId) && nullable(row.requestGenerationId, hexId) &&
      validUsd(row.providerReportedUsd) && validUsd(row.gatewayEstimateUsd) &&
      (row.providerReportedUsd === null || row.providerReportedUsd !== row.gatewayEstimateUsd) &&
      exact(row.maximumTokens, ['promptTokens', 'outputTokens']) && Object.values(row.maximumTokens).every(value => amount(value) && value !== '0') &&
      amount(row.reservationStroops) && BigInt(row.reservationStroops) === tariff(row.maximumTokens) &&
      BigInt(row.reservationStroops) <= cap && nullable(row.tariffStroops, amount), 'Invalid redacted attempt.');
    attempts.set(row.attemptId, row);
    once(decisions, row.decisionId);
    if (row.requestGroupId) once(requests, row.requestGroupId);
    if (row.requestGenerationId) once(generations, row.requestGenerationId);
    if (row.receiptId) once(receipts, row.receiptId);
    validateUsage(row.usage);
    const releasedUnsigned = row.reason === 'signer-confirmed-unsigned';
    const hasIntentWithoutReceipt = row.status === 'offered' || releasedUnsigned;
    const priced = row.usage === null ? null : tariff(row.usage);
    if (releasedUnsigned || ['ready', 'offered', 'measured'].includes(row.status)) insist(
      priced !== null && row.requestGroupId && row.requestGenerationId &&
      BigInt(row.usage.promptTokens) <= BigInt(row.maximumTokens.promptTokens) &&
      BigInt(row.usage.outputTokens) <= BigInt(row.maximumTokens.outputTokens), 'Measurement is missing or outside its envelope.');
    insist(row.status === 'measured'
      ? row.receiptId !== null && row.tariffStroops === String(priced) && (row.authorizationId === null) === (priced === 0n)
      : row.receiptId === null && (row.authorizationId !== null) === hasIntentWithoutReceipt && row.tariffStroops === null,
    'Receipt or intent does not match the attempt.');
    const reserved = BigInt(row.reservationStroops);
    insist(minimumPriorExposure + reserved <= cap, 'Admission history exceeds the funded cap.');
    // Failed or unsigned work only releases exposure after the session is fenced,
    // so it still occupied at least this much when subsequent rows were admitted.
    minimumPriorExposure += row.lateResult || priced === null || ['in-flight', 'uncertain', 'unmeasurable'].includes(row.status)
      ? reserved : priced;
    if (row.status === 'in-flight') held += reserved;
    if (row.status === 'ready') held += priced;
    if (row.providerReportedUsd === null) unknownProvider++;
    insist(isDeepStrictEqual(row.costs, itemize(row, report.catalog, report.services)), 'Accounting lines disagree with inputs.');
    const effect = effects.get(row.attemptId);
    if (row.dispatchClaimed) {
      insist(row.status === 'measured' && priced > 0n && row.deliveryNote === null && effect &&
        same(row, effect, ['seatId', 'generation', 'revision', 'submissionId']) && row.effectStatus === effect.status,
      'Room effect does not match the original paid attempt.');
    } else insist(!effect && row.submissionId === null && row.effectStatus === 'not-submitted', 'Unclaimed room dispatch.');
  }
  for (const key of effects.keys()) insist(attempts.has(key), 'Room evidence has no originating attempt.');
  const authorizationIds = new Set();
  for (const entry of report.increments) {
    insist(exact(entry, ['authorizationId', 'attemptId', 'incrementStroops', 'cumulativeStroops', 'status']) &&
      hexId(entry.authorizationId) && amount(entry.incrementStroops) && entry.incrementStroops !== '0' &&
      amount(entry.cumulativeStroops) && offered === null && !unsigned && !payments.has(entry.attemptId),
    'Reused or invalid authorization.');
    once(authorizationIds, entry.authorizationId);
    const row = attempts.get(entry.attemptId);
    const increment = BigInt(entry.incrementStroops), cumulative = BigInt(entry.cumulativeStroops);
    insist(row?.usage && increment === tariff(row.usage) && cumulative === authorized + increment && cumulative <= cap,
      'Authorization does not reconcile with usage and prior increments.');
    payments.set(entry.attemptId, entry.status);
    if (entry.status === 'acknowledged') {
      insist(row.status === 'measured' && row.tariffStroops === entry.incrementStroops && row.authorizationId === entry.authorizationId,
        'Acknowledged authorization does not match the original receipt.');
      authorized = cumulative;
    } else {
      insist(row.authorizationId === entry.authorizationId, 'Authorization does not match the original intent.');
      if (entry.status === 'offered') {
        insist(row.status === 'offered'); offered = cumulative; held += increment;
      } else {
        insist(entry.status === 'unsigned' && row.status === 'failed' && row.reason === 'signer-confirmed-unsigned' &&
          report.stopReason !== null, 'An unsigned disposition requires a stopped meter.');
        unsigned = true;
      }
    }
  }
  for (const [key, row] of attempts) {
    if (row.status === 'offered') insist(payments.get(key) === 'offered');
    if (row.reason === 'signer-confirmed-unsigned') insist(payments.get(key) === 'unsigned',
      'The released unsigned attempt is missing its original authorization.');
    if (row.tariffStroops !== null && row.tariffStroops !== '0') insist(payments.get(key) === 'acknowledged');
  }
  checkSettlement(report, authorized, offered, held);
  const game = { accepted: 0, rejected: 0, unknown: 0, notSubmitted: 0 };
  for (const row of attempts.values()) {
    if (row.effectStatus === 'not-submitted') game.notSubmitted++;
    else game[row.effectStatus]++;
  }
  return {
    source: SOURCE, scope: { ...report.scope },
    charges: { authorizedStroops: String(authorized), unresolvedAuthorizationStroops: String(offered === null ? 0n : offered - authorized),
      missingProviderReports: unknownProvider, providerInvoicesVerified: false, ...report.settlement },
    game, assertions: ['operator eligibility and consent', 'synthetic provider measurements', 'room journal observations'],
    independentlyProven: { ledgerInclusion: false, usdSettlement: false, fairGameplay: false },
  };
}

function readRedacted(path) {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path));
  const value = JSON.parse(text);
  // Canonical exported JSON rejects duplicate keys, alternate encodings and ambiguous input.
  const canonical = JSON.stringify(value);
  insist(text === canonical || text === `${canonical}\n`);
  return value;
}

if (import.meta.main) {
  const paths = process.argv.slice(2);
  if (paths.length !== 2) {
    console.error('Usage: node platform/sponsor/reconcile.mjs <charges.json> <room-effects.json>');
    process.exitCode = 2;
  } else {
    try { console.log(JSON.stringify(reconcile(readRedacted(paths[0]), readRedacted(paths[1])))); }
    catch { console.error('Sponsorship reconciliation failed. Check the two redacted offline exports.'); process.exitCode = 1; }
  }
}
