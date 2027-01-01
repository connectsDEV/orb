import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { takeNativeTrial } from './native-trial.mjs';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { delta, first, next } from '../../service-evidence/exercise.mjs';
import { checkBinding, choice, encodeCommand, pipeId, profile, readFrames, validScope } from './worker-wire.mjs';

const program = fileURLToPath(new URL('./worker-child.mjs', import.meta.url));
const source = 'synthetic-offline';
const channel = 'authenticated-inherited-ipc';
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
  return (action, trace, reportedCounts, firstChallenge) => {
    const expected = cuts[cut];
    requireWorker(expected && expected.action === action && Array.isArray(trace) && trace.length === expected.events.length, 'invalid trace cut');
    const binding = context ?? firstChallenge;
    requireWorker(pipeId(binding), 'invalid trace context');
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

function authorizationCut(row) {
  return { stepId: row.stepId, measurementId: row.measurement.evidenceId,
    authorizationEvidenceId: row.authorizationEvidenceId, cumulativeStroops: row.authorization.cumulativeStroops };
}

/** Check the saved redacted cuts against the independently reconciled service
 * book. These are worker-reported counters, not out-of-process observations. */
export function verifyWorkerEvidence(evidence, book, native) {
  const rows = book.steps.slice(0, 2);
  const trace = [];
  for (const cut of cuts) {
    for (const event of cut.events) trace.push({ ...event, sequence: trace.length + 1 });
  }
  requireWorker(rows.length === 2, 'incomplete generation');
  const requests = [first, next(rows[0])];
  const authorizationCuts = rows.map((row, index) => {
    const { promptIds, outputIds, requiredCumulativeStroops } = trial[index];
    const { promptTokens, outputTokens } = row.measurement.usage;
    requireWorker(Object.entries(requests[index]).every(([name, value]) => row[name] === value), 'unrelated generation');
    requireWorker(row.phase === 'authorized' && row.authorizationEvidenceId &&
      row.authorization.authorizationSequence === index + 1 && row.authorization.authorizationId === row.stepId &&
      row.authorization.measurementId === row.measurement.evidenceId && row.authorization.cumulativeStroops === String(requiredCumulativeStroops) &&
      promptTokens === String(promptIds) && outputTokens === String(outputIds), 'unmatched worker authorization');
    return authorizationCut(row);
  });
  const origin = native ? { source: 'native-worker-reported', native } : { source };
  requireWorker(isDeepStrictEqual(evidence, { ...origin, channel, steps: trial, trace, authorizationCuts }), 'substituted worker evidence');
  return { ...origin, authorizationPauses: authorizationCuts.length, authorizedStroops: authorizationCuts.at(-1).cumulativeStroops,
    observedPhysicalPause: false };
}

export function openFixtureWorker(lifetime, f, cpu) {
  return openWorkerHost(lifetime, f, cpu);
}

export function openTrialWorker(lifetime, f, cpu, key) {
  return openWorkerHost(lifetime, f, cpu, takeNativeTrial(key));
}

function lostReply() {
  // Never disclose raw output, stream/parser diagnostics, or a local path.
  return new Error('Offline worker: invalid or lost pipe reply.');
}

function openWorkerHost(lifetime, f, cpu, native) {
  requireWorker(cpu?.status === 'proposal-only' && cpu.limits?.channel === channel && cpu.limits.externalEgress === false &&
    cpu.limits.generationsInFlight === 1 && cpu.limits.retries === 0 &&
    cpu.limits.nativeStepSeconds * 1000 === profile.stepMs && cpu.limits.runSeconds * 1000 === profile.runMs &&
    cpu.trial?.tariff === 'synthetic-only' &&
    cpu.trial.maximumStroops === 35 && isDeepStrictEqual(cpu.trial.steps, trial), 'unreviewed fixture trial');
  const { operator, provider, player } = f.roles;
  let state = 'new', child, exited, endOfReplies, runTimer, runUntil, request, scope, one, two, firstCommand, secondCommand;
  const steps = [], trace = [];
  const acceptTrace = openWorkerTrace();
  const abort = native && addAbortListener(native.signal, close);

  function close() {
    state = 'closed';
    clearTimeout(runTimer);
    abort?.[Symbol.dispose]();
    request?.reject(lostReply());
    request = undefined;
    if (child) {
      child.stdin?.destroy();
      if (child.exitCode === null && child.signalCode === null && !child.killed) child.kill();
    }
    return exited;
  }
  lifetime.after(close);

  function openPipe() {
    runUntil = performance.now() + profile.runMs;
    child = native ? native.start(scope, one.stepId) :
      spawn(process.execPath, [program], { stdio: ['pipe', 'pipe', 'ignore'], env: {}, windowsHide: true });
    exited = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
    child.on('error', close);
    child.stdin?.on('error', close);
    runTimer = setTimeout(close, Math.min(runUntil - performance.now(), native ? native.expiresAt - Date.now() : profile.runMs));
    endOfReplies = collectReplies();
  }

  async function collectReplies() {
    try {
      for await (const frame of readFrames(child.stdout, { onBytes: () => requireWorker(request, 'unsolicited pipe bytes') })) {
        const { resolve } = request;
        request = undefined;
        resolve(frame);
      }
      if (state === 'releasing' && !request) return true;
    } catch {
      // Partial frames and framing or stream errors never qualify.
    }
    close();
    return false;
  }

  async function exchange(action, step, authorization) {
    requireWorker(!request && state !== 'closed' && child.exitCode === null && child.signalCode === null, 'pipe closed');
    const now = performance.now();
    const until = Math.min(now + profile.stepMs, runUntil);
    requireWorker(now < until, 'pipe deadline expired');
    const release = action === 'release';
    const command = { action, scope, stepId: step.stepId, authorization, challenge: randomUUID().replaceAll('-', '') };
    requireWorker(checkBinding(command, firstCommand, secondCommand), 'invalid command binding');
    const frame = encodeCommand(command);
    native?.check(action, child.pid, step.stepId, authorization);
    requireWorker(state !== 'closed' && performance.now() < until, 'pipe closed or step deadline expired');
    const timer = setTimeout(close, until - performance.now());
    try {
      const reply = new Promise((resolve, reject) => {
        request = { resolve, reject };
        if (release) child.stdin.end(frame); // The real worker waits for EOF before replying.
        else child.stdin.write(frame);
      });
      const { trace: events, counts: reportedCounts, ...envelope } = await reply;
      const { stepId, challenge } = command;
      const expected = { action, stepId, challenge, ...(release ? { choice } : {}) };
      requireWorker(state !== 'closed' && performance.now() < until && isDeepStrictEqual(envelope, expected), 'invalid or lost pipe reply');
      const accepted = acceptTrace(action, events, reportedCounts, challenge);
      if (release) {
        const cleanEof = await endOfReplies;
        const { code, signal } = await exited;
        requireWorker(state !== 'closed' && performance.now() < until && cleanEof && child.stdin.writableFinished &&
          code === 0 && signal === null, 'unclean pipe release');
        native?.check('closed', child.pid, step.stepId, authorization);
        requireWorker(state !== 'closed' && performance.now() < until, 'pipe closed or step deadline expired');
        clearTimeout(runTimer);
      } else if (action === 'first') firstCommand = command;
      else secondCommand = command;
      trace.push(...accepted.events);
      return { choice: envelope.choice, counts: accepted.counts };
    } catch {
      throw lostReply();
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
    native?.active();
    requireWorker(state !== 'closed' && (runUntil === undefined || performance.now() < runUntil), 'pipe closed or run deadline expired');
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
    else {
      requireWorker(validScope(binding), 'invalid worker scope');
      scope = Object.freeze(binding);
    }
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
    const cut = steps[step.sequence - 1];
    requireWorker(cut && measurement?.usage?.promptTokens === String(cut.promptIds) &&
      measurement.usage.outputTokens === String(cut.outputIds) && measurement.providerId === scope.providerId &&
      measurement.tariffStroops === increment && authorizationEvidenceId && proof?.authorizationId === step.stepId &&
      proof.measurementId === measurement.evidenceId &&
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
      if (native) {
        requireWorker(f.meter.holdContinuation(operator, one) === '15', 'missing continuation hold');
        const reserved = gate();
        boundStep(reserved, one, 'issued');
        requireWorker(reserved.heldStroops === '35', 'incomplete generation reserve');
      }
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
      const book = gate();
      authorize(book, two, '20', '15', '35');
      const authorizationCuts = [one, two].map(row => authorizationCut(boundStep(book, row, 'authorized')));
      const origin = native ? { source: 'native-worker-reported', native: native.evidence() } : { source };
      return { choice: result.choice, evidence: { ...origin, channel, steps, trace, authorizationCuts } };
    }),
    async stop() {
      try { f.service.stop(player); }
      finally { await close(); }
    },
    close,
  });
}
