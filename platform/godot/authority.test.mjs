import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { openAuthorityBroker } from './authority.mjs';
import { openJsonLines } from './json-lines.mjs';
import { connectSidecar } from './sidecar.mjs';
import { AUTHORITY_VERSION, ROOM_VERSION } from './wire.mjs';
import { localEngine, memoryWebSocket } from './test-carriers.mjs';

const scope = { projectId: 'tenant-a', buildId: 'release-a', roomId: 'match-a' };
const profile = { gameId: 'example', definitionVersion: 'v1' };
const url = 'wss://authority.invalid/game';
const cut = { checkpointId: 'cut:4', tick: 4 };
const command = (op, data, messageId = `${op}-1`) => ({ version: ROOM_VERSION, scope, messageId, op, data });
const reply = ({ version, scope, messageId }, result) => ({ version, scope, messageId, result });
const code = expected => ({ code: expected });

function attach(broker, assignment, exchange) {
  return connectSidecar({ url, assignment, WebSocket: memoryWebSocket(broker.accept), engine: localEngine(exchange) });
}

async function offlineTest(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'orbit-sidecar-'));
  const brokers = [];
  const open = () => {
    const broker = openAuthorityBroker({ filename: join(directory, 'authority.sqlite'), scope, profile, ...options });
    brokers.push(broker);
    return broker;
  };
  t.after(async () => {
    for (const broker of brokers) broker.close();
    await rm(directory, { recursive: true, force: true });
  });
  return open;
}

test('the authority grant is single use, strict-expiry, and bound to project, build, room and game profile', async t => {
  let now = 100;
  const open = await offlineTest(t, { clock: () => now, grantMs: 5 });
  const broker = open();
  const never = () => assert.fail('rejected engine received work');
  const stale = broker.issueGrant();
  now += 5;
  await assert.rejects(attach(broker, stale, never).ready, code('unavailable'));
  const grant = broker.issueGrant();
  for (const key of Object.keys(scope)) {
    await assert.rejects(attach(broker, { ...grant, scope: { ...scope, [key]: 'another' } }, never).ready, code('unavailable'));
  }
  for (const key of Object.keys(profile)) {
    await assert.rejects(attach(broker, { ...grant, profile: { ...profile, [key]: 'another' } }, never).ready, code('unavailable'));
  }
  await assert.rejects(attach(broker, { ...grant, epoch: grant.epoch + 1 }, never).ready, code('unavailable'));
  assert.throws(() => connectSidecar({ url: `${url}?grant=inert`, assignment: grant }), code('forbidden'));
  assert.throws(() => connectSidecar({ url: url.replace('wss:', 'ws:'), assignment: grant }), code('forbidden'));
  const otherRoomProcess = open();
  await assert.rejects(attach(otherRoomProcess, grant, never).ready, code('unavailable'));
  const remote = attach(broker, grant, req => reply(req, cut));
  const race = attach(otherRoomProcess, grant, never);
  await remote.ready;
  await assert.rejects(race.ready, code('unavailable'));
  assert.throws(() => otherRoomProcess.issueGrant(), code('unavailable'));
  const request = command('checkpoint', { tick: 4 });
  assert.deepEqual(await broker.exchange(request), reply(request, cut));
  broker.confirmCheckpoint(cut);
  remote.close();
  await remote.done;
  await new Promise(resolve => queueMicrotask(resolve));
  assert.equal(broker.status, 'frozen');
  await assert.rejects(attach(otherRoomProcess, grant, never).ready, code('unavailable'));
});

test('a live-only process fences takeover until exit and never reopens a memory-only race', async t => {
  const phases = [];
  const open = await offlineTest(t, { onInterruption: phase => phases.push(phase) });
  const broker = open();
  const contender = open();
  const grant = broker.issueGrant();
  let session;
  const remote = connectSidecar({ url, assignment: grant,
    WebSocket: memoryWebSocket(broker.accept), engine: { attached(id) { session = id; },
      request(req) {
        if (req.op === 'checkpoint') return reply(req, cut);
        if (req.op === 'advance') return reply(req, { events: [] });
        return reply(req, { status: req.data.submissionId === 'original' ? 'applied' : 'rejected' });
      },
      close() {} } });
  await remote.ready;
  const exit = Promise.withResolvers();
  assert.throws(() => broker.sealLiveProcess(grant, grant.grant, exit.promise), code('forbidden'));
  const lease = broker.sealLiveProcess(grant, session, exit.promise);
  assert.throws(() => contender.recoverOwner(grant.epoch), code('conflict'));
  await broker.exchange(command('checkpoint', { tick: 4 }));
  broker.confirmCheckpoint(cut);
  for (const wrong of [{ epoch: grant.epoch + 1 }, { scope: { ...scope, roomId: 'another' } },
    { profile: { ...profile, gameId: 'another' } }]) {
    assert.throws(() => broker.sealLiveProcess({ ...grant, ...wrong }, session, exit.promise), code('forbidden'));
  }
  assert.throws(() => broker.sealLiveProcess(grant, session, exit.promise), code('conflict'));
  const requests = [command('lookup', { submissionId: 'original' }, 'first-receipt'),
    command('lookup', { submissionId: 'guest' }, 'second-receipt'),
    command('advance', { tick: 5, serverTimeMs: 500, frames: [] })];
  const replies = await Promise.all(requests.map(request => broker.exchange(request)));
  assert.deepEqual(replies, [reply(requests[0], { status: 'applied' }),
    reply(requests[1], { status: 'rejected' }), reply(requests[2], { events: [] })]);
  assert.throws(() => contender.recoverOwner(grant.epoch), code('conflict'));
  assert(broker.ready);
  broker.freeze();
  await remote.done;
  assert(lease.signal.aborted);
  assert.throws(lease.assertCurrent, code('unavailable'));
  assert.equal(contender.status, 'draining');
  assert.throws(() => contender.issueGrant(), code('unavailable'));
  assert.throws(() => contender.recoverOwner(grant.epoch), code('conflict'));
  exit.resolve();
  await exit.promise;
  assert.deepEqual(phases, ['draining', 'interrupted']);
  broker.close();
  const reopened = open();
  assert.equal(reopened.status, 'interrupted');
  assert.throws(() => reopened.issueGrant(), code('unavailable'));
});

test('a supervisor retiring a lost sealed owner cannot recycle the cut or infer exit', async t => {
  const phases = [];
  const open = await offlineTest(t, { onInterruption: status => phases.push(status) });
  const original = open();
  const assignment = original.issueGrant();
  let session;
  const remote = connectSidecar({ url, assignment, WebSocket: memoryWebSocket(original.accept),
    engine: { attached(id) { session = id; }, request: request => reply(request, cut), close() {} } });
  await remote.ready;
  const exit = Promise.withResolvers();
  const lease = original.sealLiveProcess(assignment, session, exit.promise);
  await original.exchange(command('checkpoint', { tick: 4 }));
  original.confirmCheckpoint(cut);
  const supervisor = open();
  assert.throws(() => supervisor.retireLiveProcess({ ...assignment, epoch: 2 }, exit.promise), code('conflict'));
  assert.throws(() => supervisor.retireLiveProcess({ ...assignment, scope: { ...scope, roomId: 'other' } }, exit.promise),
    code('forbidden'));
  assert.equal(original.ready, true);
  const uncertain = Promise.withResolvers();
  const retired = supervisor.retireLiveProcess(assignment, uncertain.promise);
  assert.equal(original.ready, false);
  assert.throws(lease.assertCurrent, code('unavailable'));
  assert.deepEqual(phases, ['draining']);
  uncertain.reject(new Error('lost exit observer'));
  await assert.rejects(retired, code('unavailable'));
  original.close();
  await remote.done;
  supervisor.close();
  const next = open();
  assert.equal(next.status, 'draining');
  const confirmed = next.retireLiveProcess(assignment, exit.promise);
  assert.throws(() => next.issueGrant(), code('unavailable'));
  exit.resolve();
  await confirmed;
  assert.equal(next.status, 'interrupted');
  assert.equal(phases.at(-1), 'interrupted');
  assert.throws(() => open().recoverOwner(assignment.epoch), code('conflict'));
  assert.throws(() => open().issueGrant(), code('unavailable'));
});

test('loss fences stale epoch replies, preserves unknown submissions and resumes from the only confirmed cut', async t => {
  const interruptions = [];
  const open = await offlineTest(t, { onInterruption: phase => interruptions.push(phase) });
  const broker = open();
  const grant = broker.issueGrant();
  const seen = [];
  let committed;
  const applied = new Promise(resolve => { committed = resolve; });
  const first = attach(broker, grant, req => {
    seen.push(req.op);
    if (req.op === 'checkpoint') return reply(req, { checkpointId: `cut:${req.data.tick}`, tick: req.data.tick });
    assert.equal(req.op, 'submit');
    committed(); // The native effect may have happened. Its acknowledgment is deliberately absent.
  });
  await first.ready;
  await broker.exchange(command('checkpoint', { tick: 4 }));
  broker.confirmCheckpoint(cut);
  await broker.exchange(command('checkpoint', { tick: 5 }));
  const submit = command('submit', {
    submissionId: 'possible', memberId: 'member', seatId: 'R', generation: 1, revision: 1, decisionId: '1', deadlineMs: 700, choice: 'push',
  });
  const uncertain = assert.rejects(broker.exchange(submit), code('unavailable'));
  await applied;
  broker.freeze();
  await uncertain;
  await first.done;
  assert.deepEqual(interruptions, ['frozen']);
  assert.throws(() => broker.exchange(submit), code('unavailable'));
  broker.close();

  const reopened = open();
  const next = reopened.issueGrant();
  assert.equal(next.epoch, grant.epoch + 1);
  const second = attach(reopened, next, req => {
    seen.push(req.op);
    if (req.op === 'restore') {
      assert.deepEqual(req.data, cut);
      return reply(req, { restored: true });
    }
    assert.equal(req.op, 'lookup');
    return reply(req, { status: 'applied' });
  });
  await second.ready;
  assert(!reopened.ready);
  assert.throws(() => reopened.exchange(command('lookup', { submissionId: 'possible' })), code('unavailable'));
  await reopened.exchange(command('restore', cut));
  assert.throws(() => reopened.exchange(submit), code('unavailable'));
  const lookup = command('lookup', { submissionId: 'possible' });
  assert.deepEqual(await reopened.exchange(lookup), reply(lookup, { status: 'applied' }));
  reopened.confirmRecovery();
  assert(reopened.ready);
  assert.throws(() => reopened.exchange({ ...submit, messageId: 'another-message' }), code('pending_effect'));
  assert.deepEqual(seen, ['checkpoint', 'checkpoint', 'submit', 'restore', 'lookup']);
  second.close();
});

for (const operation of ['freeze', 'interrupt']) {
  test(`an unclean owner cannot ${operation} its replacement before or after its socket closes`, async t => {
    const open = await offlineTest(t);
    const first = open();
    const initial = first.issueGrant();
    const oldSidecar = attach(first, initial, req => reply(req, cut));
    await oldSidecar.ready;
    await first.exchange(command('checkpoint', { tick: 4 }));
    first.confirmCheckpoint(cut);

    const replacement = open();
    assert.throws(() => replacement.issueGrant(), code('unavailable'));
    const next = replacement.recoverOwner(initial.epoch);
    assert.equal(next.epoch, initial.epoch + 1);
    const contender = open();
    assert.throws(() => contender.recoverOwner(initial.epoch), code('conflict'));
    assert.throws(() => contender.issueGrant(), code('unavailable'));
    assert(!first.ready);
    assert.throws(() => first.issueGrant(), code('stale'));
    assert.throws(() => first.exchange(command('checkpoint', { tick: 4 })), code('unavailable'));

    const nextSidecar = attach(replacement, next, req => reply(req, { restored: true }));
    await nextSidecar.ready;
    await replacement.exchange(command('restore', cut));
    replacement.confirmRecovery();
    assert.equal(first[operation](), false);
    await oldSidecar.done;
    assert.equal(first[operation](), false);
    assert.equal(contender[operation](), false);
    first.close();
    assert(replacement.ready, 'old owner fenced the replacement');
    nextSidecar.close();
  });
}

test('an old session cannot deliver a directed event or a frame acknowledgment', async t => {
  const open = await offlineTest(t);
  const broker = open();
  const grant = broker.issueGrant();
  const capture = new (memoryWebSocket(broker.accept))(url);
  const session = await new Promise(resolve => {
    capture.addEventListener('message', event => resolve(JSON.parse(event.data)), { once: true });
    capture.addEventListener('open', () => capture.send(JSON.stringify({ version: AUTHORITY_VERSION, op: 'attach',
      grant: grant.grant, epoch: grant.epoch, scope, profile })), { once: true });
  });
  const authority = { seatId: 'seat', generation: 1 };
  const request = command('advance', { tick: 5, serverTimeMs: 502,
    frames: [{ ...authority, epoch: 3, frame: 0, sampleTick: 4, expiresAtMs: 505, value: null }] });
  const rejected = assert.rejects(broker.exchange(request), code('unavailable'));
  capture.send(JSON.stringify({ version: AUTHORITY_VERSION, op: 'reply', epoch: session.epoch - 1, session: session.session,
    reply: reply(request, { events: [{ memberId: 'fixture-member', authority, name: 'private', value: 'must not deliver' }] }) }));
  await rejected;
  assert.equal(broker.status, 'interrupted');
  assert.throws(() => broker.issueGrant(), code('unavailable'));
});

test('a timed-out engine or an unrecoverable cut visibly interrupts instead of reopening', async t => {
  const open = await offlineTest(t, { callMs: 40 });
  const broker = open();
  const first = attach(broker, broker.issueGrant(), request => request.op === 'checkpoint' ? reply(request, cut) : undefined);
  await first.ready;
  await broker.exchange(command('checkpoint', { tick: 4 }));
  broker.confirmCheckpoint(cut);
  await assert.rejects(broker.exchange(command('advance', { tick: 5, serverTimeMs: 502, frames: [] })), code('unavailable'));
  await first.done;
  assert.equal(broker.status, 'frozen');
  const second = attach(broker, broker.issueGrant(), request => reply(request, { restored: false }));
  await second.ready;
  await assert.rejects(broker.exchange(command('restore', cut)), code('unavailable'));
  await second.done;
  assert.equal(broker.status, 'interrupted');
  assert.throws(() => broker.issueGrant(), code('unavailable'));
});

test('the local pipe rejects duplicate message IDs in a line and is unusable after timeout', async () => {
  const input = new PassThrough(), output = new PassThrough();
  const engine = openJsonLines({ input, output, timeoutMs: 25 });
  const waiting = assert.rejects(engine.request(command('checkpoint', { tick: 4 })), code('unavailable'));
  input.write('{"messageId":"first","message\\u0049d":"replacement"}\n');
  await waiting;
  assert.throws(() => engine.request(command('checkpoint', { tick: 4 })), code('unavailable'));
  const silent = localEngine(() => {}, { timeoutMs: 15 });
  await assert.rejects(silent.request(command('checkpoint', { tick: 4 })), code('unavailable'));
  assert.throws(() => silent.request(command('checkpoint', { tick: 4 })), code('unavailable'));
});
