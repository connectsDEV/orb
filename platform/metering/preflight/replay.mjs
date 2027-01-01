import { isDeepStrictEqual } from 'node:util';
import { fingerprint } from '../../service-evidence/reconcile.mjs';
import { inspectPackage } from './index.mjs';
import { comparePayer, readCheckOutput, readPayerCut } from './payer.mjs';
import { verifyFundingCut } from './route-cut.mjs';
import { verifyWorkerEvidence } from './worker-protocol.mjs';

function check(value) {
  if (!value) throw new Error('Inconsistent offline sponsor evidence.');
}

/** Replay the original evidence, without opening a journal, running a worker, or contacting a provider. */
export function replay(output, trustedSha256) {
  return replayCut(output, trustedSha256);
}

/** Separate pins and evidence type: never upgrade a check output into a trial. */
export function replayNativeTrial(output, { replaySha256, approvalSha256, receiptSha256 }) {
  check([approvalSha256, receiptSha256].every(pin => typeof pin === 'string' && pin.length === 64 && !/[^0-9a-f]/.test(pin)));
  const { terms, book } = output.fixture.observations;
  const { projectId, buildId, roomId, service, allocationId, providerId } = terms;
  const { grantId, decisionId, generation, stepId } = book.steps[0];
  const scope = { projectId, buildId, roomId, seatId: service.seatId, seatGeneration: service.generation,
    approvalDigest: book.approvalDigest, allocationId, grantId, decisionId, generation, providerId, servedModel: service.servedModel };
  const obligationSha256 = fingerprint({ scope, stepId });
  return replayCut(output, replaySha256, { approvalSha256, receiptSha256, obligationSha256, observedPhysicalPause: false });
}

function replayCut({ local, fixture }, trustedSha256, native) {
  check(fingerprint({ local, fixture }) === trustedSha256 && isDeepStrictEqual(local, inspectPackage().local));
  const { observationsSha256, statementSha256, payer, statement, payerComparison, game, independentProof } = fixture;
  const { terms, roles } = fixture.observations;
  const plan = local.parameters.service;
  const role = id => fingerprint([fixture.report.approvalDigest, id]);
  check(roles.recipientId === role(plan.recipientId) && roles.returnRecipientId === role(plan.returnRecipientId) &&
    roles.sponsorId === role('sponsor') && terms.providerId === plan.providerId && terms.service.servedModel === plan.modelId &&
    terms.service.mode === plan.mode && fixture.report.tariff === plan.tariff);
  const { game: actualGame, independentProof: proof, ...comparison } = comparePayer(fixture, { observationsSha256, statementSha256 });
  check(isDeepStrictEqual(game, actualGame) && isDeepStrictEqual(independentProof, proof) &&
    isDeepStrictEqual(payerComparison, comparison) && isDeepStrictEqual(statement.balanceCut, local.parameters.payerCut) &&
    isDeepStrictEqual(payer, readPayerCut(statement.balanceCut)));
  const funding = verifyFundingCut(fixture, local);
  const worker = verifyWorkerEvidence(fixture.workerEvidence, fixture.observations.book, native);
  const { status: pricing, ...costs } = comparison;
  const status = native ? 'native-worker-reported-synthetic-only-replayed' : 'offline-replayed';
  return { status, ...funding, ...costs, pricing, worker, game: actualGame, independentProof: proof };
}

if (import.meta.main) {
  const [path, pin, ...extra] = process.argv.slice(2);
  if (!path || !pin || extra.length) {
    console.error('Usage: node platform/metering/preflight/replay.mjs check-output.json trusted-sha256');
    process.exitCode = 2;
  } else {
    try {
      console.log(JSON.stringify(replay(readCheckOutput(path), pin)));
    } catch {
      console.error('Offline sponsor replay refused. Check the evidence, retained digest and local package.');
      process.exitCode = 1;
    }
  }
}
