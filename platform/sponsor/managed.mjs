import { isDeepStrictEqual } from 'node:util';
import { costs, distinctPrincipals, fixture, isHash, openOfflineDispatch, token } from '../offline-dispatch.mjs';
import { exact, hexId, insist, opaque, same, scopeKeys, servedModelId, validUsd } from './accounting.mjs';
import { digest, openSponsorship } from './index.mjs';
import { reconcile } from './reconcile.mjs';

// Retain original decimal strings from the restricted export, never JS floats.
const scale = 10n ** 18n;
const micro = scale / 1_000_000n;
const ceilingMicros = amount => (amount + micro - 1n) / micro;
function units(value) {
  insist(value !== null && validUsd(value), 'Expected exact USD decimal.');
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole) * scale + BigInt(fraction.padEnd(18, '0'));
}
function usd(value) {
  return `${value / scale}.${String(value % scale).padStart(18, '0')}`.replace(/\.?0+$/, '');
}
const meters = ['input', 'cache_read', 'cache_write', 'output'];
const rowFields = ['id', 'request_group_id', 'attempt_count', 'attempt_position', 'source', 'status', 'deployment_paid',
  'provider', 'model', 'billing_meters', 'pricing_breakdown', 'cost'];

const quoteKeys = ['scope', 'allocationId', 'provider', 'model', 'capUsd', 'feeUsd', 'meterCapsUsd'];
export const MANAGED_DISPATCH_VERSION = 'bagle/managed-inference/dispatch/v1';
const consents = ['creator', 'payer', 'recipient'];
const roles = ['owner', 'operator', 'auditor', ...consents];
const usdOnly = value => costs(value) && value.assetStroops === '0' && value.feeStroops === '0';

function validAction(action, policy) {
  if (!exact(action, ['adapterId', 'payer', 'recipient', 'obligation', 'quote', 'sponsorshipDigest', 'costs']) ||
      !policy.adapters.includes(action.adapterId) || action.payer !== policy.payer || action.recipient !== policy.recipient ||
      !isHash(action.sponsorshipDigest) || !usdOnly(action.costs)) return false;
  const { quote } = action;
  if (!exact(quote, quoteKeys) || !exact(quote.scope, scopeKeys) || !scopeKeys.every(key => opaque(quote.scope[key])) ||
      !hexId(quote.allocationId) || action.obligation !== quote.allocationId || !opaque(quote.provider) || !servedModelId(quote.model) ||
      !exact(quote.meterCapsUsd, meters)) return false;
  // The allocation-wide cap includes the separate fee. Never round a fractional micro down.
  const cap = units(quote.capUsd);
  const maximum = meters.reduce((sum, name) => sum + units(quote.meterCapsUsd[name]), units(quote.feeUsd));
  return maximum > 0n && maximum <= cap && BigInt(action.costs.usdMicros) === ceilingMicros(cap);
}

const profile = {
  version: MANAGED_DISPATCH_VERSION, label: 'Offline managed inference', digest,
  requestMismatch: 'request differs from the reviewed managed allocation',
  stopped: 'managed inference stopped', consentRequired: 'creator, payer and recipient consent required',
  validPolicy: p => exact(p, ['version', 'source', 'network', 'exercise', 'revision', 'executableHash',
    'payer', 'recipient', 'adapters', 'ceilings']) && p.exercise === 'managed-inference' &&
    token(p.revision) && isHash(p.executableHash) && fixture(p.payer) && fixture(p.recipient) &&
    p.payer !== p.recipient && usdOnly(p.ceilings),
  principals(actors, check) {
    check(exact(actors, roles) && distinctPrincipals(roles.map(role => actors[role])), 'separate fixture principals required');
    return { ...actors };
  },
  validGrant: (grant, policy) => grant.actions.length === 1 && grant.revision === policy.revision &&
    grant.executableHash === policy.executableHash && validAction(grant.actions[0], policy) &&
    grant.parameterHash === digest(grant.actions[0]),
  claimScope: () => '',
  validAttempt: hexId,
  reportFields: ['attemptId'],
  validObservation: observation => hexId(observation.obligation) && hexId(observation.attemptId) &&
    observation.outcome === 'confirmed' && usdOnly(observation.actual),
  canConsent: (actor, actors) => consents.some(role => actors[role] === actor),
  consentRole: (actor, actors) => consents.find(role => actors[role] === actor),
  stopScope(actor, actors, authorize) { authorize(actor, 'owner', 'operator', ...consents); },
};

/** One synthetic hosted attempt per allocation. Only a reserved request can reach the fixture. */
export function openManagedDispatch(config, principals, clock = Date.now) {
  const { operator, auditor } = principals;
  const book = openOfflineDispatch(config, principals, clock, profile);
  function openAllocation(actor, request, sponsorship, hooks) {
    const pinned = structuredClone(request);
    const { quote, sponsorshipDigest } = pinned.action;
    const { approval, approvedDigest } = sponsorship;
    const { services, funding, otari, scope } = approval;
    const { completeSynthetic } = hooks;
    insist(actor === operator && hooks.operator === operator && typeof completeSynthetic === 'function' &&
      sponsorshipDigest === approvedDigest && !services.agentService && !services.bundledCompute &&
      quote.allocationId === funding.pins.releaseId && same(quote.scope, scope, scopeKeys) &&
      quote.provider === otari.provider && quote.model === otari.servedModel &&
      units(quote.feeUsd) === (services.bagleFee ? BigInt(services.bagleFee.quantity) * units(services.bagleFee.rate) : 0n),
    'Managed request differs from sponsorship.');
    const recoveryOnly = book.reservationPhase(actor, pinned) !== 'reserved';
    let decisionDeadline, attemptId;
    const allocation = openSponsorship(sponsorship, {
      ...hooks, recoveryOnly,
      admitAttempt(deadline, id) {
        if (book.reservationPhase(actor, pinned) !== 'reserved') return false;
        decisionDeadline = deadline;
        attemptId = id;
        return true;
      },
      completeSynthetic(body, signal) {
        // Recheck atomically at handoff. A gateway reply is not independent payer evidence.
        book.dispatch(actor, pinned, attemptId);
        insist(Date.now() < decisionDeadline, 'Managed decision expired during dispatch.');
        return completeSynthetic(body, signal);
      },
    });

    // The auditor pins the original statement, not a caller-supplied comparison
    // or amount. Only the operator can read the allocation and apply the cut.
    const pins = new WeakMap();
    const obligation = pinned.action.obligation;
    function attestStatement(actor, { dispatchId, statementPin }) {
      insist(actor === auditor && isHash(statementPin), 'Independent payer statement pin required.');
      const claim = book.read(actor, obligation);
      insist(claim?.phase === 'unknown' && claim.dispatchId === dispatchId, 'Expected the original unknown dispatch.');
      const attestation = Object.freeze({});
      pins.set(attestation, { dispatchId, statementPin });
      return attestation;
    }
    function reconcileStatement(actor, attestation, { usage, statement }) {
      const pin = pins.get(attestation);
      insist(actor === operator && pin, 'Operator and matching statement attestation required.');
      insist(book.reservationPhase(actor, pinned) === 'unknown', 'Expected the original unknown dispatch.');
      const result = compareManaged({ charges: allocation.read(actor), effects: allocation.readEffects(actor),
        quote, usage: structuredClone(usage), statement: structuredClone(statement) },
      { quotePin: digest(quote), statementPin: pin.statementPin });
      insist(result.status === 'fixture-matched' && result.rows.length === 1, 'Managed statement remains unresolved.');
      const actual = { assetStroops: '0', feeStroops: '0', usdMicros: String(ceilingMicros(units(result.comparisonUsd))) };
      const evidence = book.attest(auditor, { obligation, dispatchId: pin.dispatchId, outcome: 'confirmed',
        attemptId: result.rows[0].attemptId, evidenceDigest: pin.statementPin, actual });
      return book.reconcile(actor, evidence);
    }
    return Object.freeze({ ...allocation, attestStatement, reconcileStatement });
  }
  const { approve, revoke, consent, reserve, read, stop, close } = book;
  return Object.freeze({ approve, revoke, consent, reserve, read, stop, close, [Symbol.dispose]: close, openAllocation });
}

/** One complete, controlled operator cut. No statement collection, authorization or dispatch. */
export function compareManaged({ charges, effects, quote, usage, statement }, { quotePin, statementPin }) {
  const core = reconcile(charges, effects);
  insist(exact(quote, quoteKeys) &&
    exact(quote.meterCapsUsd, meters) && digest(quote) === quotePin &&
    exact(quote.scope, scopeKeys) && same(quote.scope, charges.scope, scopeKeys) && quote.allocationId === charges.allocationId &&
    quote.provider === charges.provider && quote.model === charges.servedModel, 'Wrong managed quote.');
  insist(exact(statement, ['source', 'allocationId', 'currency', 'rows']) && digest(statement) === statementPin &&
    statement.source === 'synthetic-operator-statement' && statement.currency === 'USD' &&
    statement.allocationId === charges.allocationId && Array.isArray(statement.rows), 'Wrong payer statement.');
  const cap = units(quote.capUsd), fee = units(quote.feeUsd);
  const remaining = new Map(meters.map(name => [name, units(quote.meterCapsUsd[name])]));
  const hold = reason => ({ status: 'held', reason, comparisonUsd: null, collectibleUsd: null, core });
  if (charges.services.agentService || charges.services.bundledCompute) return hold('compute-already-included');
  if (!charges.attempts.length || !Array.isArray(usage) || usage.length !== charges.attempts.length ||
      statement.rows.length !== usage.length) return hold('incomplete-group');
  const byGroup = new Map(), ids = new Set(), rows = [];
  for (const row of usage) {
    insist(exact(row, rowFields) && hexId(row.id) && hexId(row.request_group_id) &&
      !ids.has(row.id) && !byGroup.has(row.request_group_id), 'Invalid or duplicate Otari attempt.');
    ids.add(row.id);
    byGroup.set(row.request_group_id, row);
  }
  let total = 0n;
  for (const attempt of charges.attempts) {
    const row = byGroup.get(attempt.requestGroupId);
    if (!row || row.attempt_count !== 1 || row.attempt_position !== 1) return hold('unsupported-group');
    if (row.source !== 'gateway' || row.deployment_paid !== true) return hold('not-hosted');
    if (attempt.status !== 'measured' || !attempt.receiptId || attempt.lateResult || attempt.deliveryNote === 'late' ||
        row.status !== 'success') return hold('late-or-unconfirmed');
    insist(row.provider === charges.provider && row.model === charges.servedModel, 'Served route differs.');
    if (!exact(row.billing_meters, meters) || !Array.isArray(row.pricing_breakdown) || row.cost === null) return hold('unpriced-or-unsupported');
    const { promptTokens, cacheReadTokens, cacheWriteTokens, outputTokens } = attempt.usage;
    if (cacheReadTokens === null || cacheWriteTokens === null) return hold('unattributed-cache');
    const quantities = { input: String(BigInt(promptTokens) - BigInt(cacheReadTokens) - BigInt(cacheWriteTokens)),
      cache_read: cacheReadTokens, cache_write: cacheWriteTokens, output: outputTokens };
    const seen = new Set();
    let cost = 0n;
    for (const line of row.pricing_breakdown) {
      if (!exact(line, ['meter', 'units', 'rate_per_million', 'cost']) || !meters.includes(line.meter) ||
          line.cost === null || line.rate_per_million === null) return hold('unpriced-or-unsupported');
      const name = line.meter;
      insist(!seen.has(name) && line.units === quantities[name] && line.units === row.billing_meters[name] &&
        BigInt(line.units) * units(line.rate_per_million) === units(line.cost) * 1_000_000n, 'Duplicate or inconsistent token line.');
      const amount = units(line.cost);
      if (amount > remaining.get(name)) return hold('over-meter-cap');
      remaining.set(name, remaining.get(name) - amount);
      seen.add(name);
      cost += amount;
    }
    if (seen.size !== meters.length) return hold('incomplete-pricing');
    insist(cost === units(row.cost) && (attempt.providerReportedUsd === null || units(attempt.providerReportedUsd) === cost),
      'Provider and usage charges disagree.');
    const entry = statement.rows[rows.length];
    insist(exact(entry, ['receiptId', 'generationId', 'payer', 'usageRow']) && entry.receiptId === attempt.receiptId &&
      attempt.requestGenerationId && entry.generationId === attempt.requestGenerationId && isDeepStrictEqual(entry.usageRow, row),
    'Payer evidence differs from the attempt.');
    if (entry.payer !== 'operator-balance') return hold('not-paid-from-balance');
    const quoted = attempt.costs.otherCosts.find(line => line.kind === 'bagleFee');
    insist(units(quoted.lineCost ?? '0') === fee, 'Separate fee differs from terms.');
    total += cost + fee;
    if (total > cap) return hold('over-cap');
    rows.push({ attemptId: attempt.attemptId, receiptId: attempt.receiptId, providerUsd: usd(cost), feeUsd: usd(fee),
      tariffStroops: attempt.tariffStroops, effect: attempt.effectStatus });
  }
  return { status: 'fixture-matched', rows, comparisonUsd: usd(total), collectibleUsd: null, core };
}
