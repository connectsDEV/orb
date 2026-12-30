export const TARIFF = 'xlm-stroops-tokens-v1';
export const SCHEMA = 'bagle/sponsor/v1';
export const SOURCE = 'synthetic-offline';
export const DEPOSIT_STAGES = Object.freeze(['deposit-a', 'deposit-b']);
export const CHANNEL_STAGES = Object.freeze(['release', 'open', 'close', 'close_start', 'refund']);
export const STAGES = Object.freeze([...DEPOSIT_STAGES, ...CHANNEL_STAGES]);
export const exact = (value, keys) => !!value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
export const amount = value => typeof value === 'string' && /^(0|[1-9]\d{0,38})$/.test(value) && BigInt(value) < 1n << 127n;
export const opaque = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(value);
export const hexId = value => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);
export const servedModelId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,159}$/.test(value);
export const positive = value => Number.isSafeInteger(value) && value > 0;
export const scopeKeys = ['projectId', 'buildId', 'roomId'];
export const effectKeys = [...scopeKeys, 'seatId', 'generation', 'revision', 'submissionId', 'status'];
export const scopeOf = ({ projectId, buildId, roomId }) => ({ projectId, buildId, roomId });
export const same = (left, right, keys) => !!left && !!right && keys.every(key => left[key] === right[key]);
export const tokenKeys = ['promptTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'];
const meters = ['input', 'cacheRead', 'cacheWrite', 'output', 'other'];
const serviceKeys = ['agentService', 'bundledCompute', 'bagleFee', 'conversion'];
const rate = value => typeof value === 'string' && /^(0|[1-9]\d{0,30})(\.\d{1,18})?$/.test(value);
export function insist(ok, message = 'Invalid sponsorship evidence.') {
  if (!ok) throw new Error(message);
}

function decimal(units, places) {
  const digits = String(units).padStart(places + 1, '0');
  if (!places) return digits;
  const fraction = digits.slice(-places).replace(/0+$/, '');
  return `${digits.slice(0, -places)}${fraction ? `.${fraction}` : ''}`;
}

export function usd(value) {
  return value === null ? null : decimal(value.units, value.decimalPlaces);
}

function multiply(quantity, unitRate) {
  if (quantity === null || unitRate === null) return null;
  const [whole, fraction = ''] = unitRate.split('.');
  return decimal(BigInt(quantity) * BigInt(whole + fraction), fraction.length);
}

function line(kind, quantity, unitRate, unit, currency, payer, provenance) {
  return { kind, quantity, rate: unitRate, unit, currency, payer, provenance, lineCost: multiply(quantity, unitRate) };
}

export function validatePricing(catalog, services) {
  insist(exact(catalog, meters) && meters.every(key => catalog[key] === null || rate(catalog[key])) && catalog.other === null);
  insist(exact(services, serviceKeys) && services.bundledCompute === null);
  for (const key of ['agentService', 'bagleFee', 'conversion']) {
    const service = services[key];
    insist(service === null || (exact(service, ['quantity', 'rate']) && amount(service.quantity) && rate(service.rate)));
  }
}

export function validateUsage(usage) {
  if (usage === null) return;
  insist(exact(usage, tokenKeys) && amount(usage.promptTokens) && amount(usage.outputTokens) &&
    [usage.cacheReadTokens, usage.cacheWriteTokens].every(value => value === null || amount(value)) &&
    BigInt(usage.cacheReadTokens ?? '0') + BigInt(usage.cacheWriteTokens ?? '0') <= BigInt(usage.promptTokens));
}

export function itemize({ usage, providerReportedUsd, gatewayEstimateUsd, maximumTokens, reservationStroops, tariffStroops }, catalog, services) {
  const read = usage?.cacheReadTokens ?? null;
  const write = usage?.cacheWriteTokens ?? null;
  const input = read !== null && write !== null ? String(BigInt(usage.promptTokens) - BigInt(read) - BigInt(write)) : null;
  const quantities = { input, cacheRead: read, cacheWrite: write, output: usage?.outputTokens ?? null, other: null };
  const providerCatalog = meters.map(key => line(key, quantities[key], catalog[key], key === 'other' ? 'other' : 'token',
    'USD', 'provider-fixture-customer', key === 'other' ? 'ineligible-text-route' :
      quantities[key] === null || catalog[key] === null ? 'missing' : 'synthetic-catalog-estimate'));
  const separate = (kind, value, provenance) => ({ kind, quantity: null, rate: null, unit: 'total', currency: 'USD',
    payer: 'provider-fixture-customer', provenance: value === null ? 'missing' : provenance, lineCost: value });
  const tariffs = [
    line('total-input-including-cache', usage?.promptTokens ?? null, '1', 'token', 'XLM:stroop', 'sponsor', 'sponsor-tariff'),
    line('output', usage?.outputTokens ?? null, '5', 'token', 'XLM:stroop', 'sponsor', 'sponsor-tariff'),
  ];
  return {
    providerCatalog,
    providerReported: separate('provider-reported-charge', providerReportedUsd, 'synthetic-provider-report'),
    providerActual: separate('provider-actual-invoice', null, 'missing'),
    gatewayEstimate: separate('gateway-estimate', gatewayEstimateUsd, 'synthetic-gateway-estimate'),
    tariffs,
    tariffStroops,
    reservation: { maximumTokens, maximumLiabilityStroops: reservationStroops, currency: 'XLM:stroop', payer: 'sponsor' },
    otherCosts: serviceKeys.map(key => {
      const value = services[key];
      return line(key, value?.quantity ?? null, value?.rate ?? null, 'service', 'USD', 'creator',
        key === 'bundledCompute' && services.agentService ? 'included-in-agent-service' : value ? 'synthetic-terms' : 'missing');
    }),
  };
}

export const validUsd = value => value === null || rate(value);
