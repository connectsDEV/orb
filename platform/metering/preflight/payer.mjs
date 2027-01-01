import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { fingerprint, reconcile } from '../../service-evidence/reconcile.mjs';
import { amount, exact, total } from '../pricing.mjs';

function requireMatch(ok) {
  if (!ok) throw new Error('Payer evidence does not match this offline service.');
}

const balances = ['treasuryBeforeRelease', 'treasuryAfterRelease', 'treasuryAfterFunding', 'treasuryAfterReturn',
  'recipientBeforeClose', 'recipientAfterClose'];

export function readPayerCut(cut) {
  requireMatch(exact(cut, ['currency', ...balances]) && cut.currency === 'test-stroop' && balances.every(key => amount(cut[key])));
  const difference = (start, end) => {
    const delta = BigInt(cut[end]) - BigInt(cut[start]);
    requireMatch(delta >= 0n);
    return String(delta);
  };
  return { source: 'synthetic-offline', currency: cut.currency,
    releasedStroops: difference('treasuryBeforeRelease', 'treasuryAfterRelease'),
    fundedStroops: difference('treasuryAfterFunding', 'treasuryAfterRelease'),
    paidStroops: difference('recipientBeforeClose', 'recipientAfterClose'),
    returnedStroops: difference('treasuryAfterFunding', 'treasuryAfterReturn') };
}

// Compare against the validated v2 projection, not against catalog rates, the
// gateway estimate, bundled compute, or the creator's separate service fees.
function compareAttempt(attempt, entry, payer) {
  const { attemptId, requestGroupId, requestGenerationId, providerId, servedModel, increments, costs, effect } = attempt;
  const linesByMeasurement = new Map();
  for (const { evidenceId, meter, unit, quantity, rate, amount, currency, payer: customer } of costs.reported) {
    requireMatch(customer === payer && currency === 'USD');
    if (!linesByMeasurement.has(evidenceId)) linesByMeasurement.set(evidenceId, []);
    linesByMeasurement.get(evidenceId).push({ meter, unit, quantity, rate, amount });
  }
  let paid = 0n;
  const expected = increments.map(({ stepId, measurementId, sequence, phase, incrementStroops }) => {
    if (phase === 'authorized') paid += BigInt(incrementStroops);
    const lines = linesByMeasurement.get(measurementId);
    requireMatch(lines?.length === 4);
    return { stepId, measurementId, sequence, lines };
  });
  const paidStroops = String(paid);
  requireMatch(isDeepStrictEqual(entry, { attemptId, requestGroupId, requestGenerationId, providerId, servedModel,
    paidStroops, increments: expected }));
  return { attemptId, paidStroops, comparisonUsd: total(costs.reported), effect: effect.status };
}

/** A separately pinned, complete synthetic text-service statement. Never a collection or invoice verdict. */
export function comparePayer({ report, observations, statement }, { observationsSha256, statementSha256 }) {
  requireMatch(typeof observationsSha256 === 'string' && exact(statement, ['source', 'currency', 'payer',
    'approvalDigest', 'allocationId', 'fundingId', 'balanceCut', 'attempts']) && fingerprint(statement) === statementSha256 &&
    statement.source === 'synthetic-payer-statement' && statement.currency === 'USD' &&
    statement.payer === 'provider-fixture-customer' && Array.isArray(statement.attempts));
  const service = reconcile(report, observations, observationsSha256);
  const { charges } = service;
  requireMatch(service.mode === 'synthetic-not-mpp' && service.approvalDigest === statement.approvalDigest &&
    service.allocationId === statement.allocationId && service.fundingId === statement.fundingId &&
    service.attempts.length > 0 && service.attempts.length === statement.attempts.length);
  const { releasedStroops, fundedStroops, paidStroops, returnedStroops } = readPayerCut(statement.balanceCut);
  requireMatch(releasedStroops === fundedStroops && fundedStroops === charges.fundedStroops &&
    paidStroops === charges.paidStroops && returnedStroops === charges.returnedStroops && charges.unrecoveredStroops === '0');
  const attempts = service.attempts.map((attempt, i) => compareAttempt(attempt, statement.attempts[i], statement.payer));
  requireMatch(attempts.reduce((sum, row) => sum + BigInt(row.paidStroops), 0n) === BigInt(paidStroops));
  const comparisonUsd = total(attempts.map(row => ({ quantity: '1', amount: row.comparisonUsd })));
  return { status: comparisonUsd === null ? 'held-unpriced' : 'fixture-matched', paidStroops, returnedStroops,
    comparisonUsd, collectibleUsd: null, attempts, live: false, game: service.game, independentProof: service.independentProof };
}

export function readCheckOutput(path) {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path)).replaceAll('\r\n', '\n').trimEnd();
  const output = JSON.parse(text);
  // JSON.parse alone would silently discard an earlier conflicting field.
  requireMatch(text === JSON.stringify(output, null, 2) || text === JSON.stringify(output));
  return output;
}

if (import.meta.main) {
  const [path, observationsSha256, statementSha256, ...extra] = process.argv.slice(2);
  if (!path || !observationsSha256 || !statementSha256 || extra.length) {
    console.error('Usage: node platform/metering/preflight/payer.mjs check-output.json observations-sha256 statement-sha256');
    process.exitCode = 2;
  } else {
    try {
      const { fixture } = readCheckOutput(path);
      console.log(JSON.stringify(comparePayer(fixture, { observationsSha256, statementSha256 })));
    } catch {
      console.error('Offline payer comparison refused.');
      process.exitCode = 1;
    }
  }
}
