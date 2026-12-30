import { isDeepStrictEqual } from 'node:util';
import { exact, hexId, insist, same, scopeKeys, validUsd } from './accounting.mjs';
import { digest } from './index.mjs';
import { reconcile } from './reconcile.mjs';

// Retain original decimal strings from the restricted export, never JS floats.
const scale = 10n ** 18n;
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

/** One complete, controlled operator cut. No statement collection, authorization or dispatch. */
export function compareManaged({ charges, effects, quote, usage, statement }, { quotePin, statementPin }) {
  const core = reconcile(charges, effects);
  insist(exact(quote, ['scope', 'allocationId', 'provider', 'model', 'capUsd', 'feeUsd', 'meterCapsUsd']) &&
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
