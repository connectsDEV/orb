const providerId = 'controlled-text';
const servedModel = 'bounded-v1';
const meters = ['input', 'cacheRead', 'cacheWrite', 'output'];

// Fixed payer-side quantities, rates, and USD extensions, in token-meter order.
// The three decisions pay 20 + 15, 6, and 0 test stroops, respectively.
const schedule = [
  ['grant-1', 'generation-1', '35', [
    ['start', [['7', '0.02', '0.14'], ['2', '0.002', '0.004'], ['1', '0.004', '0.004'], ['2', '0.04', '0.08']]],
    ['finish', [['0', null, null], ['0', null, null], ['0', null, null], ['3', '0.04', '0.12']]],
  ]],
  ['grant-2', 'generation-2', '6', [
    ['another', [['1', null, null], ['0', null, null], ['0', null, null], ['1', null, null]]],
  ]],
  ['grant-3', 'generation-3', '0', [
    ['interrupt', [['2', null, null], ['0', null, null], ['0', null, null], ['1', null, null]]],
  ]],
];

function scope(condition) {
  if (!condition) throw new Error('Unexpected scope for the synthetic payer statement fixture.');
}

function reference(value) {
  scope(typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(value));
  return value;
}

export function fixtureStatement(report, balanceCut) {
  scope(report?.source === 'synthetic-offline' && report.mode === 'synthetic-not-mpp' && report.stopped === true &&
    Array.isArray(report.attempts) && report.attempts.length === schedule.length);
  return { source: 'synthetic-payer-statement', currency: 'USD', payer: 'provider-fixture-customer',
    approvalDigest: reference(report.approvalDigest), allocationId: reference(report.allocationId),
    fundingId: reference(report.fundingId), balanceCut,
    attempts: schedule.map(([requestGroupId, requestGenerationId, paidStroops, steps], index) => {
      const attempt = report.attempts[index];
      scope(attempt?.requestGroupId === requestGroupId && attempt.requestGenerationId === requestGenerationId &&
        attempt.providerId === providerId && attempt.servedModel === servedModel &&
        Array.isArray(attempt.increments) && attempt.increments.length === steps.length);
      return { attemptId: reference(attempt.attemptId), requestGroupId, requestGenerationId, providerId, servedModel, paidStroops,
        increments: steps.map(([chunkId, charges], offset) => {
          const increment = attempt.increments[offset], sequence = offset + 1;
          scope(increment?.chunkId === chunkId && increment.sequence === sequence);
          return { stepId: reference(increment.stepId), measurementId: reference(increment.measurementId), sequence,
            lines: charges.map(([quantity, rate, amount], meter) => ({ meter: meters[meter], unit: 'token', quantity, rate, amount })) };
        }) };
    }) };
}
