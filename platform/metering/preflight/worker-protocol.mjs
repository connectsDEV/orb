import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { delta, first, next } from '../../service-evidence/exercise.mjs';
import { choice, encodeFrame, readFrames } from './worker-wire.mjs';

const program = fileURLToPath(new URL('./worker-child.mjs', import.meta.url));
const source = 'synthetic-offline';
const channel = 'authenticated-inherited-ipc';
const timeoutMs = 10_000;
const lifetimeMs = 30_000;
const trial = [
  { promptIds: 10, outputIds: 2, decodeEntries: 2, sampleEntries: 2, requiredCumulativeStroops: 20 },
  { promptIds: 0, outputIds: 3, decodeEntries: 3, sampleEntries: 3, requiredCumulativeStroops: 35 },
];
const requireWorker = (condition, reason) => {
  if (!condition) throw new Error(`Offline worker: ${reason}.`);
};

const decode = (position, length, sample) => ['decode-entry', 'decode-result'].map(event => ({ event, position, length, sample }));
const sample = (position, ordinal) => ['sample-entry', 'sample-result'].map(event => ({ event, position, sample: ordinal }));
const boundary = (event, cumulativeStroops) => ({ event, cumulativeStroops });
const cuts = [
  { action: 'first', events: [...decode(0, 10, null), ...sample(9, 1), ...decode(10, 1, 1), ...sample(10, 2), boundary('paused', 20)] },
  { action: 'continue', events: [boundary('authorized', 20), ...decode(11, 1, 2), ...sample(11, 3),
    ...decode(12, 1, 3), ...sample(12, 4), ...decode(13, 1, 4), ...sample(13, 5), boundary('paused', 35)] },
  { action: 'release', events: [boundary('authorized', 35), { event: 'released' }] },
];

/** Consume the three reports in order and return only validated, redacted evidence. */
export function openWorkerTrace() {
  let cut = 0, sequence = 0, context;
  return (action, trace, reportedCounts) => {
    const expected = cuts[cut];
    requireWorker(expected && expected.action === action && Array.isArray(trace) && trace.length === expected.events.length, 'invalid trace cut');
    const binding = context ?? trace[0]?.context;
    requireWorker(typeof binding === 'string' && /^[0-9a-f]{32}$/.test(binding), 'invalid trace context');
    const counts = { promptIds: 0, outputIds: 0, decodeEntries: 0, sampleEntries: 0 };
    const events = expected.events.map((eventShape, index) => {
      const observed = trace[index];
      requireWorker(isDeepStrictEqual(observed, { ...eventShape, context: binding, sequence: sequence + index + 1 }), 'invalid trace event');
      const { context: _context, ...event } = observed;
      if (event.event === 'decode-entry') counts.decodeEntries++;
      if (event.event === 'decode-result' && event.sample === null) counts.promptIds += event.length;
      if (event.event === 'sample-entry') counts.sampleEntries++;
      if (event.event === 'sample-result') counts.outputIds++;
      return event;
    });
    requireWorker(isDeepStrictEqual(reportedCounts, action === 'release' ? undefined : counts), 'invalid trace counts');
    context = binding;
    sequence += events.length;
    cut++;
    return { events, counts };
  };
}

/** A single-use controller for the fixed first-party child and existing fixture ledger. */
export function openFixtureWorker(lifetime, f, cpu) {
  requireWorker(cpu?.status === 'proposal-only' && cpu.limits?.channel === channel && cpu.limits.externalEgress === false &&
    cpu.limits.generationsInFlight === 1 && cpu.limits.retries === 0 && cpu.trial?.tariff === 'synthetic-only' &&
    cpu.trial.maximumStroops === 35 && isDeepStrictEqual(cpu.trial.steps, trial), 'unreviewed fixture trial');
  const { operator, provider, player } = f.roles;
  let state = 'new', child, replies, exited, runTimer, scope, one, two;
  const steps = [], trace = [];
  const acceptTrace = openWorkerTrace();

  function close() {
    state = 'closed';
    clearTimeout(runTimer);
    if (child && child.exitCode === null && child.signalCode === null && !child.killed) child.kill();
    return exited;
  }
  lifetime.after(close);

  function openPipe() {
    child = spawn(process.execPath, [program], { stdio: ['pipe', 'pipe', 'ignore'], env: {}, windowsHide: true });
    exited = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
    child.on('error', close);
    child.stdin.on('error', close);
    replies = readFrames(child.stdout);
    runTimer = setTimeout(close, lifetimeMs);
  }

  async function exchange(action, step, authorization) {
    requireWorker(state !== 'closed' && child.exitCode === null && child.signalCode === null, 'pipe closed');
    const release = action === 'release';
    const challenge = randomUUID().replaceAll('-', '');
    const command = encodeFrame({ action, scope, stepId: step.stepId, authorization, challenge });
    const timer = setTimeout(close, timeoutMs);
    try {
      if (release) child.stdin.end(command);
      else child.stdin.write(command);
      const { value: response } = await replies.next();
      const { trace: events, counts: reportedCounts, ...envelope } = response ?? {};
      const expected = { action, stepId: step.stepId, challenge, ...(release ? { choice } : {}) };
      requireWorker(state !== 'closed' && isDeepStrictEqual(envelope, expected), 'invalid or lost pipe reply');
      const accepted = acceptTrace(action, events, reportedCounts);
      if (release) {
        const end = await replies.next();
        const { code, signal } = await exited;
        requireWorker(state !== 'closed' && end.done && code === 0 && signal === null, 'unclean pipe release');
        clearTimeout(runTimer);
      }
      trace.push(...accepted.events);
      return { choice: envelope.choice, counts: accepted.counts };
    } catch {
      // A stream or parser failure can contain unreviewed bytes; report only loss.
      throw new Error('Offline worker: invalid or lost pipe reply.');
    } finally {
      clearTimeout(timer);
    }
  }

  async function transition(from, busy, to, run) {
    requireWorker(state === from, 'operation out of order or already claimed');
    state = busy;
    try {
      const result = await run();
      requireWorker(state === busy, 'pipe closed');
      state = to;
      return result;
    } catch (error) {
      await close();
      throw error;
    }
  }

  function gate() {
    const offer = f.service.offer(operator, first.grantId);
    const book = f.meter.snapshot(operator);
    requireWorker(!offer.stopped && !book.stopped && !offer.expired && offer.funded && offer.consent.sponsor &&
      offer.consent.player && offer.mode === 'synthetic-not-mpp' && book.source === source && book.evidenceMode === offer.mode &&
      offer.maximumLiabilityStroops === '35' && offer.route === book.allocationId, 'stopped or unauthorized fixture');
    const binding = { projectId: offer.projectId, buildId: offer.buildId, roomId: offer.roomId, seatId: offer.seatId,
      seatGeneration: offer.generation, approvalDigest: book.approvalDigest, allocationId: book.allocationId,
      grantId: offer.grantId, decisionId: offer.decisionId, generation: offer.requestGeneration,
      providerId: offer.providerId, servedModel: offer.servedModel };
    if (scope) requireWorker(isDeepStrictEqual(scope, binding), 'replaced worker scope');
    else scope = binding;
    return book;
  }

  function boundStep(book, step, phase) {
    const row = book.steps.find(entry => entry.stepId === step.stepId);
    requireWorker(row?.phase === phase, `matching ${phase} step required`);
    requireWorker(Object.keys(step).every(key => row[key] === step[key]), 'replaced step scope');
    return row;
  }

  function authorize(book, step, previous, increment, cumulative) {
    const { measurement, authorization: proof, authorizationEvidenceId } = boundStep(book, step, 'authorized');
    requireWorker(authorizationEvidenceId && proof?.authorizationId === step.stepId && proof.measurementId === measurement?.evidenceId &&
      proof.previousCumulativeStroops === previous && proof.incrementStroops === increment && proof.cumulativeStroops === cumulative &&
      book.lastAuthorizationId === step.stepId && book.authorizedStroops === cumulative, 'matching durable cumulative authorization required');
    return { stepId: step.stepId, cumulativeStroops: cumulative };
  }

  async function observeChunk(action, step, authorization, index) {
    const { requiredCumulativeStroops, ...expected } = trial[index];
    const { counts } = await exchange(action, step, authorization);
    requireWorker(isDeepStrictEqual(counts, expected), 'unreviewed fixture counts');
    steps.push({ ...counts, requiredCumulativeStroops });
    const report = delta(step);
    report.usage.promptTokens = String(counts.promptIds);
    report.usage.outputTokens = String(counts.outputIds);
    return report;
  }

  return Object.freeze({
    first: () => transition('new', 'issuing', 'paused', async () => {
      gate();
      one = Object.freeze(await f.service.issue(operator, first));
      const book = gate();
      boundStep(book, one, 'issued');
      requireWorker(book.authorizedStroops === '0' && book.lastAuthorizationId === null, 'nonempty starting authorization');
      // The durable service claim must precede the only spawn for this obligation.
      requireWorker(state === 'issuing', 'pipe closed');
      openPipe();
      const report = await observeChunk('first', one, null, 0);
      boundStep(gate(), one, 'issued');
      return { step: one, report };
    }),
    continue: () => transition('paused', 'continuing', 'measured', async () => {
      authorize(gate(), one, '0', '20', '20');
      two = Object.freeze(await f.service.issue(operator, next(one)));
      const book = gate();
      boundStep(book, two, 'issued');
      const authorization = authorize(book, one, '0', '20', '20');
      const report = await observeChunk('continue', two, authorization, 1);
      boundStep(gate(), two, 'issued');
      // The fixture's fixed choice binds the existing metering evidence only.
      // No child choice is received or forwarded to the game at this stage.
      f.service.observe(provider, two, report);
      return two;
    }),
    release: step => transition('measured', 'releasing', 'finished', async () => {
      requireWorker(isDeepStrictEqual(step, two), 'replaced step scope');
      const authorization = authorize(gate(), two, '20', '15', '35');
      const result = await exchange('release', two, authorization);
      authorize(gate(), two, '20', '15', '35');
      return { choice: result.choice, evidence: { source, channel, steps, trace } };
    }),
    async stop() {
      try { f.service.stop(player); }
      finally { await close(); }
    },
    close,
  });
}
