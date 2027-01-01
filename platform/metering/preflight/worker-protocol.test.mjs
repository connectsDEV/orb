import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { exercise, first, next } from '../../service-evidence/exercise.mjs';
import cpu from './cpu.json' with { type: 'json' };
import { openFixtureWorker, openWorkerTrace, verifyWorkerEvidence } from './worker-protocol.mjs';
import { encodeCommand, encodeFrame, profile, readFrames, scopeFields } from './worker-wire.mjs';

async function start(t) {
  const f = await exercise(t);
  f.consent(first);
  const worker = openFixtureWorker(t, f, cpu);
  const { step, report } = await worker.first();
  assert.equal(report.choice, null);
  f.service.observe(f.roles.provider, step, report);
  return { f, worker, step };
}

async function finish(t) {
  const { f, worker, step } = await start(t);
  f.confirm(step);
  await f.restart();
  const final = await worker.continue();
  f.confirm(final);
  await f.restart();
  return { f, worker, final };
}

const book = f => f.meter.snapshot(f.roles.operator);

test('one fixture context releases only after both durable cumulative authorizations', async t => {
  const { f, worker, final } = await finish(t);
  const { choice, evidence: { trace, authorizationCuts, ...meter } } = await worker.release(final);
  assert.deepEqual(authorizationCuts.map(row => row.stepId), book(f).steps.map(row => row.stepId));
  assert.deepEqual(authorizationCuts.map(row => row.cumulativeStroops), ['20', '35']);
  assert.equal(choice, 'push');
  assert.deepEqual(meter, { source: 'synthetic-offline', channel: 'authenticated-inherited-ipc', steps: [
    { promptIds: 10, outputIds: 2, decodeEntries: 2, sampleEntries: 2, requiredCumulativeStroops: 20 },
    { promptIds: 0, outputIds: 3, decodeEntries: 3, sampleEntries: 3, requiredCumulativeStroops: 35 },
  ] });
  assert.deepEqual(trace.map(({ sequence, ...event }) => event), [
    { event: 'decode-entry', position: 0, length: 10, sample: null },
    { event: 'decode-result', position: 0, length: 10, sample: null },
    { event: 'sample-entry', position: 9, sample: 1 },
    { event: 'sample-result', position: 9, sample: 1 },
    { event: 'decode-entry', position: 10, length: 1, sample: 1 },
    { event: 'decode-result', position: 10, length: 1, sample: 1 },
    { event: 'sample-entry', position: 10, sample: 2 },
    { event: 'sample-result', position: 10, sample: 2 },
    { event: 'paused', cumulativeStroops: 20 },
    { event: 'authorized', cumulativeStroops: 20 },
    { event: 'decode-entry', position: 11, length: 1, sample: 2 },
    { event: 'decode-result', position: 11, length: 1, sample: 2 },
    { event: 'sample-entry', position: 11, sample: 3 },
    { event: 'sample-result', position: 11, sample: 3 },
    { event: 'decode-entry', position: 12, length: 1, sample: 3 },
    { event: 'decode-result', position: 12, length: 1, sample: 3 },
    { event: 'sample-entry', position: 12, sample: 4 },
    { event: 'sample-result', position: 12, sample: 4 },
    { event: 'decode-entry', position: 13, length: 1, sample: 4 },
    { event: 'decode-result', position: 13, length: 1, sample: 4 },
    { event: 'sample-entry', position: 13, sample: 5 },
    { event: 'sample-result', position: 13, sample: 5 },
    { event: 'paused', cumulativeStroops: 35 },
    { event: 'authorized', cumulativeStroops: 35 },
    { event: 'released' },
  ]);
  assert.equal(book(f).lastAuthorizationId, final.stepId);
  await assert.rejects(worker.release(final), /already claimed/);
});

test('two internally matching increments cannot reassign the worker to another request generation', async t => {
  const { f, worker, final } = await finish(t);
  const { evidence } = await worker.release(final);
  const snapshot = structuredClone(book(f));
  assert.equal(verifyWorkerEvidence(evidence, snapshot).authorizedStroops, '35');
  for (const step of snapshot.steps) {
    step.generation = 'other-generation';
    step.authorization.generation = step.generation;
  }
  assert.throws(() => verifyWorkerEvidence(evidence, snapshot), /unrelated generation/);
});

function openPipe(t) {
  const child = spawn(process.execPath, [fileURLToPath(new URL('./worker-child.mjs', import.meta.url))],
    { stdio: ['pipe', 'pipe', 'ignore'], env: {}, windowsHide: true });
  const closed = once(child, 'close');
  child.stdin.on('error', () => {}); // A refused command can close stdin before the write drains.
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  });
  const replies = readFrames(child.stdout);
  const scope = Object.fromEntries(scopeFields.map(field => [field, field === 'seatGeneration' ? 1 : `fixture-${field}`]));
  const command = (action, n, authorization, challenge = n) =>
    ({ action, scope, stepId: String(n).repeat(32), authorization, challenge: String(challenge).repeat(32) });
  const send = (raw, end = false) => end ? child.stdin.end(raw) : child.stdin.write(raw);
  return { closed, replies, command, send, async request(action, n, authorization, end = false) {
    send(encodeFrame(command(action, n, authorization, n + Number(end))), end);
    return (await replies.next()).value;
  } };
}

const proof = (n, total) => ({ stepId: String(n).repeat(32), cumulativeStroops: total });

test('trace consumer refuses reordered or replaced child observations even with unchanged counts', { timeout: 10_000 }, async t => {
  const pipe = openPipe(t);
  const one = await pipe.request('first', 1, null);
  const two = await pipe.request('continue', 2, proof(1, '20'));
  const release = await pipe.request('release', 2, proof(2, '35'), true);
  assert.equal((await pipe.replies.next()).done, true);
  assert.deepEqual(await pipe.closed, [0, null]);

  const afterFirst = () => {
    const accept = openWorkerTrace();
    accept('first', one.trace, one.counts, one.challenge);
    return accept;
  };
  assert.throws(() => openWorkerTrace()('first', one.trace, one.counts, 'a'.repeat(32)), /invalid trace event/);
  const [gate, ...work] = two.trace;
  const renumber = events => events.map((event, i) => ({ ...event, sequence: gate.sequence + i }));
  const wrongContext = work[0].context === 'a'.repeat(32) ? 'b'.repeat(32) : 'a'.repeat(32);
  for (const [label, events] of [
    ['same-count reordering', renumber([gate, work[1], work[0], ...work.slice(2)])],
    ['work before authorization', renumber([work[0], work[1], gate, ...work.slice(2)])],
    ['new context', two.trace.map(event => ({ ...event, context: wrongContext }))],
    ['wrong position', [gate, { ...work[0], position: 10 }, ...work.slice(1)]],
    ['stale sequence', two.trace.map(event => ({ ...event, sequence: event.sequence - one.trace.length }))],
    ['missing result', two.trace.filter((_, i) => i !== 2)],
    ['missing report', undefined],
    ['extra private field', [gate, { ...work[0], token: 'private test marker' }, ...work.slice(1)]],
    ['failed native entry', [gate, work[0], { ...work[1], ok: false }, ...work.slice(2)]],
  ]) {
    assert.throws(() => afterFirst()('continue', events, two.counts), { message: /^Offline worker: invalid trace/ }, label);
  }
  assert.throws(() => afterFirst()('continue', two.trace, { ...two.counts, outputIds: 4 }), /invalid trace counts/);
  const accept = afterFirst();
  assert.throws(() => accept('release', release.trace, release.counts), /invalid trace cut/);
  accept('continue', two.trace, two.counts);
  assert.throws(() => accept('continue', two.trace, two.counts), /invalid trace cut/);
  assert.throws(() => accept('release', [...release.trace].reverse().map((event, i) =>
    ({ ...event, sequence: release.trace[i].sequence })), release.counts), /invalid trace event/);
  accept('release', release.trace, release.counts);
});

test('the child emits no continuation report for an inexact 20-stroop gate', { timeout: 10_000 }, async t => {
  const pipe = openPipe(t);
  assert.ok(await pipe.request('first', 1, null));
  assert.equal(await pipe.request('continue', 2, proof(1, '19'), true), undefined);
  assert.deepEqual(await pipe.closed, [1, null]);
});

test('the fixed peer accepts the full native frame budget and holds one context across fresh challenges', { timeout: 10_000 }, async t => {
  const pipe = openPipe(t);
  const command = pipe.command('first', 1, null);
  command.scope.seatGeneration = Number.MAX_SAFE_INTEGER;
  command.scope.servedModel = 'Qwen-0.5B_Instruct~:/@+=';
  const frame = encodeCommand(command).trimEnd();
  pipe.send(frame + ' '.repeat(profile.maxFrameBytes - frame.length - 1) + '\n');
  const { value: started } = await pipe.replies.next();
  assert.equal(started.challenge, command.challenge);
  assert.ok(started.trace.every(event => event.context === command.challenge));
  const { trace } = await pipe.request('continue', 2, proof(1, '20'));
  assert.ok(trace.every(event => event.context === command.challenge));
  assert.equal((await pipe.request('release', 2, proof(2, '35'), true)).choice, 'push');
  assert.equal((await pipe.replies.next()).done, true);
  assert.deepEqual(await pipe.closed, [0, null]);
});

test('the fixed peer refuses whitespace inside tokens even with stdin open', { timeout: 10_000 }, async t => {
  for (const [token, split] of [['"seatGeneration":1', '"seatGeneration":1 2'], ['"authorization":null', '"authorization":n\tull']]) {
    const pipe = openPipe(t);
    pipe.send(encodeCommand(pipe.command('first', 1, null)).replace(token, split));
    assert.equal((await pipe.replies.next()).done, true, split);
    assert.deepEqual(await pipe.closed, [1, null], split);
  }
});

test('the fixed peer rejects malformed commands before reporting work', { timeout: 10_000 }, async t => {
  const probes = [
    ['duplicate key', (frame) => frame.replace('{', '{"action":"first",')],
    ['escaped key', (frame) => frame.replace('action', '\\u0061ction')],
    ['CRLF', (frame) => frame.replace('\n', '\r\n')],
    ['illegal scope ASCII', (frame) => frame.replace('fixture-servedModel', 'bad!name')],
    ['unsafe generation', (frame) => frame.replace('"seatGeneration":1', '"seatGeneration":9007199254740992')],
    ['missing LF', (frame) => frame.trimEnd()],
    ['oversized', (frame) => frame.trimEnd().padEnd(profile.maxFrameBytes) + '\n'],
    ['pipelined', (frame) => frame + frame],
  ];
  for (const [label, corrupt] of probes) {
    const pipe = openPipe(t);
    pipe.send(corrupt(encodeCommand(pipe.command('first', 1, null))), true);
    assert.equal((await pipe.replies.next()).done, true, label);
    assert.deepEqual(await pipe.closed, [1, null], label);
  }
});

test('the fixed peer rejects a replayed challenge, replaced scope and trailing data after release', { timeout: 10_000 }, async t => {
  for (const replace of [
    command => ({ ...command, challenge: '1'.repeat(32) }),
    command => ({ ...command, scope: { ...command.scope, roomId: 'elsewhere' } }),
  ]) {
    const pipe = openPipe(t);
    assert.ok(await pipe.request('first', 1, null));
    pipe.send(encodeCommand(replace(pipe.command('continue', 2, proof(1, '20')))), true);
    assert.equal((await pipe.replies.next()).done, true);
    assert.deepEqual(await pipe.closed, [1, null]);
  }
  const pipe = openPipe(t);
  assert.ok(await pipe.request('first', 1, null));
  assert.ok(await pipe.request('continue', 2, proof(1, '20')));
  pipe.send(encodeCommand(pipe.command('release', 2, proof(2, '35'), 3)));
  pipe.send('x', true);
  assert.equal((await pipe.replies.next()).done, true);
  assert.deepEqual(await pipe.closed, [1, null]);
});

test('host framing reassembles split ASCII input but cannot accept duplicate replies or incomplete tails', async () => {
  const parse = chunks => readFrames(Readable.from(chunks.map(chunk => Buffer.from(chunk))));
  const split = parse(['{"action":', '"release"}\n']);
  assert.deepEqual((await split.next()).value, { action: 'release' });
  assert.equal((await split.next()).done, true);
  await assert.rejects(parse(['{"action":"continue","action":"release"}\n']).next(), /Invalid worker frame/);
  await assert.rejects(parse(['{}\n{}\n']).next(), /Trailing worker input/);
  const trailing = parse(['{}\n', 'x']);
  assert.deepEqual((await trailing.next()).value, {});
  await assert.rejects(trailing.next(), /Truncated worker frame/);
});

test('unknown authorization does not start step two, even after restart; it cannot re-enter a closed pipe', async t => {
  const { f, worker, step } = await start(t);
  const { signer, observer, operator } = f.roles;
  const pending = f.meter.beginAuthorization(signer, step);
  f.meter.checkAuthorization(signer, pending);
  await f.restart();
  await assert.rejects(worker.continue(), /matching authorized step required/);
  const held = book(f);
  assert.deepEqual([held.heldStroops, held.authorizedStroops, held.steps.map(row => row.phase)], ['20', '0', ['authorization-unknown']]);
  const result = { result: 'confirmed', authorizationId: pending.authorizationId, evidenceId: 'test-independent-confirmation' };
  f.meter.recordAuthorization(observer, pending, result);
  f.meter.reconcileAuthorization(operator, pending, result);
  assert.equal(book(f).authorizedStroops, '20');
  await assert.rejects(worker.continue(), /already claimed/);
  await assert.rejects(openFixtureWorker(t, f, cpu).first(), /obligation already claimed/);
});

test('a completed second measurement cannot release a choice with an unknown final authorization', async t => {
  const { f, worker, step } = await start(t);
  f.confirm(step);
  const final = await worker.continue();
  const pending = f.meter.beginAuthorization(f.roles.signer, final);
  f.meter.checkAuthorization(f.roles.signer, pending);
  await f.restart();
  await assert.rejects(worker.release(final), /matching authorized step required/);
  const held = book(f);
  assert.deepEqual([held.authorizedStroops, held.heldStroops, held.steps.at(-1).phase], ['20', '15', 'authorization-unknown']);
  assert.deepEqual(f.room.effects(), []);
});

test('Stop while paused persists a dispatch fence and does not authorize another decode', async t => {
  const { f, worker, step } = await start(t);
  f.confirm(step);
  await worker.stop();
  await f.restart();
  assert.equal(book(f).stopped, true);
  await assert.rejects(worker.continue(), /already claimed/);
  await assert.rejects(f.service.issue(f.roles.operator, next(step)), /stopped/);
  assert.deepEqual(book(f).steps.map(row => row.stepId), [step.stepId]);
});

test('a same-ID release with a replaced generation closes the pipe without releasing the choice', async t => {
  const { f, worker, final } = await finish(t);
  await assert.rejects(worker.release({ ...final, generation: 'another-generation' }), /replaced step scope/);
  await assert.rejects(worker.release(final), /already claimed/);
  assert.deepEqual(f.room.effects(), []);
});

test('losing the release reply does not repeat dispatch or guess the choice', async t => {
  const { f, worker, final } = await finish(t);
  const pending = worker.release(final);
  // The release write has started, but close the pipe before servicing a reply.
  const closed = worker.close();
  await assert.rejects(pending, /Offline worker: invalid or lost pipe reply/);
  await closed;
  await f.restart();
  assert.equal(book(f).authorizedStroops, '35');
  assert.equal(book(f).stopped, false);
  await assert.rejects(worker.release(final), /already claimed/);
  await assert.rejects(openFixtureWorker(t, f, cpu).first(), /obligation already claimed/);
  await assert.rejects(f.service.issue(f.roles.operator, next(book(f).steps[0])), /obligation already claimed/);
  assert.deepEqual(f.room.effects(), []);
});
