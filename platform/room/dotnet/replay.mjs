import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { beacon, openLocalBeacon } from '../beacon/local.mjs';
import { replayBeacon } from '../beacon/replay.mjs';

function openNative(assembly, { directory, scope, startMs, clock, label }, observeEffects) {
  const checkpoint = join(directory, `dotnet-${encodeURIComponent(scope.roomId)}.json`);
  const child = spawn('dotnet', [assembly, checkpoint, String(startMs), scope.projectId, scope.buildId, scope.roomId], {
    stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true,
  });
  const exited = once(child, 'close');
  void exited.catch(() => {}); // The exchange or stop path reports spawn failure.
  child.stdin.on('error', () => {}); // Individual writes surface pipe errors via their callbacks.
  const reader = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const replies = reader[Symbol.asyncIterator]();
  let tail = Promise.resolve();

  function send(message, sampleClock = false) {
    const reply = tail.then(async () => {
      const wire = sampleClock ? { ...message, serverTimeMs: clock() } : message;
      await new Promise((resolve, reject) => child.stdin.write(`${JSON.stringify(wire)}\n`, error => error ? reject(error) : resolve()));
      const line = await replies.next();
      if (line.done) throw new Error('Native Beacon process ended without replying');
      return JSON.parse(line.value);
    });
    tail = reply;
    return reply;
  }

  return {
    exchange: (request, { reportedOnly } = {}) => send({ request, reportedOnly,
      ...(request.op === 'membership' && { label: label(request.data.memberId) }),
    }, request.op === 'submit'),
    commit: submissionId => send({ command: 'commit', submissionId }, true),
    report: submissionId => send({ command: 'report', submissionId }, true),
    async effects() {
      const effects = await send({ command: 'effects' });
      observeEffects(directory, effects);
      return effects.map(({ submissionId, holder }) => [submissionId, holder]);
    },
    async stop() {
      child.stdin.end();
      try {
        const [code, signal] = await exited;
        assert.equal(code, 0, `Native Beacon exited with ${signal ?? code}`);
      } finally { reader.close(); }
    },
  };
}

export async function replayNativeBeacon(pin, assembly, { browserFactory, onCase } = {}) {
  let primary;
  let trace;
  let pendingExchange;
  let checkedRecovery = false;
  const openLocal = options => openLocalBeacon({
    ...options,
    gameFactory(context) {
      primary ??= context.directory;
      const game = openNative(assembly, context, (directory, effects) => {
        if (directory === primary) trace = effects;
      });
      if (context.directory !== primary) return game;
      const { exchange } = game;
      return {
        ...game,
        async exchange(request, settings) {
          const response = await exchange(request, settings);
          if (request.op === 'submit') pendingExchange = { request, settings, response };
          if (request.op === 'restore') {
            assert.equal(response.result.restored, true);
            const prior = pendingExchange;
            assert(prior, 'no pre-restart native submission to replay');
            const replay = { ...prior.request, data: Object.fromEntries(Object.entries(prior.request.data).reverse()) };
            assert.deepEqual(await exchange(replay, prior.settings), prior.response);
            const conflict = await exchange({ ...prior.request, data: { ...prior.request.data, choice: 'hold' } }, prior.settings);
            assert.equal(conflict.error, 'conflict');
            checkedRecovery = true;
          }
          return response;
        },
      };
    },
  });
  const report = await replayBeacon(pin, { openLocal, browserFactory, onCase });
  assert(checkedRecovery, 'transcript did not replay its trusted submission after native restart');
  assert.deepEqual(trace.map(effect => effect.holder), report.effects.map(([, holder]) => holder));
  const receipts = trace.map(({ submissionId, nativeId, holder }, index) => ({ key: report.effects[index][0], holder, submissionId, nativeId }));
  assert.equal(new Set(receipts.map(r => r.nativeId)).size, pin.effects.length);
  for (const { nativeId, submissionId } of receipts) {
    assert.match(nativeId, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
    assert.notEqual(nativeId, submissionId);
  }
  await checkLostRefusal(pin, openLocal);
  await checkHold(pin, openLocal);
  return { ...report, receipts };
}

async function checkLostRefusal(pin, openLocal) {
  const directory = await mkdtemp(join(tmpdir(), 'beacon-dotnet-refusal-'));
  let elapsed = 0;
  let local, refused, restoredExchange, firstLookup;
  let submissions = 0;
  try {
    local = await openLocal({
      directory, startMs: 0, clock: () => elapsed,
      wrapExchange: exchange => async (request, signal) => {
        if (request.op === 'submit') submissions++;
        if (request.op === 'submit' && !refused) {
          elapsed = pin.turnMs; // The room checked at 2999; the trusted submit reaches the game at 3000.
          refused = { request, reply: await exchange(request, signal) };
          throw new Error('drop the durable pre-dispatch refusal');
        }
        const response = await exchange(request, signal);
        if (request.op === 'restore') restoredExchange = exchange;
        if (request.op === 'lookup' && restoredExchange && !firstLookup) {
          firstLookup = { id: request.data.submissionId, status: response.result.status };
        }
        return response;
      },
    });
    const { scope } = await local.create();
    const name = 'Holder';
    const connect = () => local.connect(name, () => {});
    const peer = connect();
    const { result: { memberId } } = await peer.request('join', {
      ...beacon, admission: local.admit(scope, name, pin.turnMs),
    }, scope);
    local.label(memberId, name);
    const { result: { offerId } } = await local.operator.request('offer', { memberId, seatId: 'L', expiresAtMs: pin.turnMs }, scope);
    const { result: authority } = await peer.request('claim', { offerId }, scope);
    elapsed = pin.turnMs - 1;
    await local.advance(scope);
    await local.checkpoint(scope);
    const { result: { revision } } = await peer.request('snapshot', {}, scope);
    const action = { ...authority, revision, key: 'lost-refusal', choice: 'push' };
    const { result: uncertain } = await peer.request('action', action, scope);
    assert.equal(uncertain.status, 'proposed');
    assert.equal(refused.reply.result.status, 'rejected');
    await local.restart(scope);
    assert.equal(submissions, 1, 'restoration must not resubmit an uncertain move');
    assert.deepEqual(firstLookup, { id: uncertain.submissionId, status: 'rejected' });
    const resumed = connect();
    await resumed.request('resume', { ...beacon, memberId, after: peer.cursor }, scope);
    const { result: recovered } = await resumed.request('action', action, scope);
    assert.deepEqual({ ...recovered }, { submissionId: uncertain.submissionId, status: 'rejected' });
    assert.equal(submissions, 1, 'caller retry must return the reconciled outcome');
    // Probe native deduplication only after observing the original lookup.
    const replayed = await restoredExchange({ ...refused.request, messageId: randomUUID() }, AbortSignal.timeout(1000));
    assert.equal(replayed.result.status, 'rejected', 'same submission with a fresh message ID retains its outcome');
    assert.deepEqual(await local.effects(scope), []);
    await local.operator.request('close', {}, scope);
  } finally {
    try { await local?.stop(); }
    finally { await rm(directory, { recursive: true, force: true }); }
  }
}

async function checkHold(pin, openLocal) {
  const directory = await mkdtemp(join(tmpdir(), 'beacon-dotnet-hold-'));
  let elapsed = 0;
  let local;
  try {
    local = await openLocal({ directory, startMs: 0, clock: () => elapsed, idleMs: pin.turnMs * (pin.maxTurns + 2) });
    const { scope } = await local.create();
    const name = 'Holder';
    const peer = local.connect(name, () => {});
    const admission = local.admit(scope, name, pin.turnMs);
    const { result: { memberId } } = await peer.request('join', { ...beacon, admission }, scope);
    local.label(memberId, name);
    const { result: { offerId } } = await local.operator.request('offer', { memberId, seatId: 'L', expiresAtMs: pin.turnMs }, scope);
    const { result: authority } = await peer.request('claim', { offerId }, scope);

    // Queue at 2999 ms, then report at 3000 without advancing the game.
    // Dispatch is not permission to commit at the deadline.
    elapsed = pin.turnMs - 1;
    await local.advance(scope);
    const { result: { revision: lateRevision } } = await peer.request('snapshot', {}, scope);
    const { result: late } = await peer.request('action', { ...authority, revision: lateRevision, key: 'late', choice: 'push' }, scope);
    assert.equal(late.status, 'proposed');
    elapsed++;
    assert.equal((await local.acknowledge(scope, late.submissionId)).status, 'rejected');
    assert.deepEqual(await local.effects(scope), []);
    await local.advance(scope);

    const { result: { revision } } = await peer.request('snapshot', {}, scope);
    const { result: proposed } = await peer.request('action', { ...authority, revision, key: 'hold', choice: 'hold' }, scope);
    assert.equal(proposed.status, 'proposed');
    assert.equal((await local.acknowledge(scope, proposed.submissionId)).status, 'applied');
    await assert.rejects(peer.request('action', { ...authority, revision, key: 'again', choice: 'push' }, scope), { code: 'already_acted' });
    elapsed = 2 * pin.turnMs;
    await local.advance(scope);
    const { result: { public: board } } = await peer.request('snapshot', {}, scope);
    assert.equal(board.resolvedTurn, 2);
    assert.equal(board.position, pin.initial.position);
    const reserveName = 'Reserve';
    const reserve = local.connect(reserveName, () => {});
    const expiresAtMs = 3 * pin.turnMs;
    const admissionForReserve = local.admit(scope, reserveName, expiresAtMs);
    const { result: { memberId: reserveId } } = await reserve.request('join', { ...beacon, admission: admissionForReserve }, scope);
    local.label(reserveId, reserveName);
    const { result: { revision: recoveryRevision } } = await peer.request('snapshot', {}, scope);
    const { result: unreported } = await peer.request('action', { ...authority, revision: recoveryRevision, key: 'recover', choice: 'hold' }, scope);
    assert.equal(unreported.status, 'proposed');
    await local.checkpoint(scope);
    assert.equal(await local.commit(scope, unreported.submissionId), 'applied');
    const { result: beforeRestart } = await local.operator.request('revoke', authority, scope);
    assert.equal(beforeRestart.status, 'draining');
    const offer = () => local.operator.request('offer', { memberId: reserveId, seatId: 'L', expiresAtMs }, scope);
    await assert.rejects(offer(), { code: 'pending_effect' });

    // Do not explicitly acknowledge this hold. The restart looks up the terminal
    // result, which must release both the room's reservation and the native game's drain.
    await local.restart(scope);
    const replacement = local.connect(reserveName, () => {});
    await replacement.request('resume', { ...beacon, memberId: reserveId, after: reserve.cursor }, scope);
    const { result: { offerId: replacementOffer } } = await offer();
    const { result: nextAuthority } = await replacement.request('claim', { offerId: replacementOffer }, scope);
    assert.equal(nextAuthority.generation, authority.generation + 1);
    const { result: replacementView } = await replacement.request('snapshot', {}, scope);
    assert.equal(replacementView.private.intent, null);
    assert.deepEqual(await local.effects(scope), [[proposed.submissionId, 'Holder:1'], [unreported.submissionId, 'Holder:1']]);

    const watcher = local.connect(name, () => {});
    await watcher.request('resume', { ...beacon, memberId, after: peer.cursor }, scope);

    elapsed = pin.maxTurns * pin.turnMs;
    await local.advance(scope);
    const { result: { public: final } } = await watcher.request('snapshot', {}, scope);
    assert.equal(final.winner, 'tie');
    assert.equal(final.L, 'Reserve:2');
    await replacement.request('leave', {}, scope);
    const { result: { public: afterLeave } } = await watcher.request('snapshot', {}, scope);
    assert.deepEqual(afterLeave, final, 'departures must not rewrite terminal controller attribution');
    await local.operator.request('close', {}, scope);
  } finally {
    try { await local?.stop(); }
    finally { await rm(directory, { recursive: true, force: true }); }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , fixturePath, assembly, mode, reportPath, ...extra] = process.argv;
  if (!fixturePath || !assembly || (mode && mode !== '--browser') || extra.length)
    throw new Error('Usage: node replay.mjs path/to/beacon-v2.json path/to/Beacon.Conformance.dll [--browser [private-report.json]]');
  const pin = JSON.parse(await readFile(fixturePath, 'utf8'));
  if (mode === '--browser') {
    const { serveBeaconBrowser } = await import('../beacon/browser-host.mjs');
    await serveBeaconBrowser(pin, { reportPath, replay: (fixture, options) => replayNativeBeacon(fixture, assembly, options) });
  } else {
    console.log(JSON.stringify(await replayNativeBeacon(pin, assembly)));
  }
}
