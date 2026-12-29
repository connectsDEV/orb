export const TARIFF = 'xlm-stroops-tokens-v1';
export const amount = value => typeof value === 'string' && /^(0|[1-9]\d{0,38})$/.test(value) && BigInt(value) < 1n << 127n;
export const opaque = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(value);
export const exact = (value, keys) => !!value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
export function insist(condition, reason) {
  if (!condition) throw new Error(reason);
}

const meters = ['input', 'cacheRead', 'cacheWrite', 'output'];
const usageKeys = ['promptTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'];
const usd = value => typeof value === 'string' && /^(0|[1-9]\d{0,30})(\.\d{1,18})?$/.test(value);
export const validCatalog = value => exact(value, meters) && meters.every(meter => value[meter] === null || usd(value[meter]));
export const tariff = (prompt, output) => BigInt(prompt) + 5n * BigInt(output);

const SCALE = 10n ** 18n;
function units(value) {
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole) * SCALE + BigInt(fraction.padEnd(18, '0'));
}

function decimal(value) {
  const whole = value / SCALE;
  const fraction = String(value % SCALE).padStart(18, '0').replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : String(whole);
}

export function total(lines) {
  if (lines.some(line => line.amount === null && line.quantity !== '0')) return null;
  return decimal(lines.reduce((sum, line) => sum + (line.amount === null ? 0n : units(line.amount)), 0n));
}

export function measurement(step, provider, catalog, report) {
  insist(exact(report, ['mode', 'evidenceId', 'providerId', 'stepId', 'usage', 'reportedChargesUsd']) &&
    report.mode === 'incremental-delta' && opaque(report.evidenceId), 'An incremental usage delta and evidence ID are required.');
  insist(report.providerId === provider && report.stepId === step.stepId, 'Provider report binding does not match the issued step.');
  const { usage, reportedChargesUsd, evidenceId } = report;
  insist(exact(usage, usageKeys) && amount(usage.promptTokens) && amount(usage.outputTokens) &&
    [usage.cacheReadTokens, usage.cacheWriteTokens].every(value => value === null || amount(value)) &&
    BigInt(usage.promptTokens) <= BigInt(step.maximumPromptTokens) && BigInt(usage.outputTokens) <= BigInt(step.maximumOutputTokens),
  'Token delta is outside the step bounds.');
  const { promptTokens, outputTokens, cacheReadTokens, cacheWriteTokens } = usage;
  const uncached = BigInt(promptTokens) - BigInt(cacheReadTokens ?? '0') - BigInt(cacheWriteTokens ?? '0');
  insist(uncached >= 0n, 'Provider token meters overlap.');
  const stroops = tariff(promptTokens, outputTokens);
  insist(stroops > 0n, 'An empty token delta cannot authorize a charge or continuation.');
  insist(exact(reportedChargesUsd, meters), 'Provider charge meters must be disjoint and complete in shape.');
  const quantities = [cacheReadTokens === null || cacheWriteTokens === null ? null : String(uncached),
    cacheReadTokens, cacheWriteTokens, outputTokens];
  const estimates = [], reported = [];
  for (let i = 0; i < meters.length; i++) {
    const meter = meters[i], quantity = quantities[i], estimateRate = catalog[meter], charge = reportedChargesUsd[meter];
    const common = { meter, unit: 'token', currency: 'USD', evidenceId, quantity };
    estimates.push({ ...common, provenance: 'synthetic-catalog-estimate', rate: estimateRate,
      amount: quantity === null || estimateRate === null ? null : decimal(BigInt(quantity) * units(estimateRate)) });
    insist(charge === null || (quantity !== null && exact(charge, ['rate', 'charge']) && usd(charge.rate) && usd(charge.charge) &&
      BigInt(quantity) * units(charge.rate) === units(charge.charge)), 'Provider charge contradicts the usage quantity or reported rate.');
    reported.push({ ...common, provenance: 'synthetic-provider-report', rate: charge?.rate ?? null, amount: charge?.charge ?? null });
  }
  return { evidenceId, providerId: provider, mode: report.mode, usage, tariff: TARIFF, tariffStroops: String(stroops), costs: {
    currency: 'USD', catalogEstimate: { lines: estimates, total: total(estimates) },
    providerReported: { lines: reported, total: total(reported) }, providerActualInvoice: null,
  } };
}
