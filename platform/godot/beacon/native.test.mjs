import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openAuthorityBroker } from '../authority.mjs';
import { connectSidecar } from '../sidecar.mjs';
import { localEngine, memoryWebSocket } from '../test-carriers.mjs';
import { ROOM_VERSION } from '../wire.mjs';
import { openBeaconSimulation } from './native.mjs';

const scope = { projectId: 'fixture', buildId: 'beacon', roomId: 'match' };
const command = (op, messageId, data) => ({ version: ROOM_VERSION, scope, op, messageId, data });
const submit = (submissionId, deadlineMs) => command('submit', `send-${submissionId}`,
  { submissionId, deadlineMs, memberId: 'member', seatId: 'R', generation: 1, revision: 1, decisionId: '1', choice: 'push' });

function inertSimulation(onSubmit = () => {}) {
  return () => localEngine(async ({ op, state, request, nowMs }) => {
    state ??= { effects: [], submissions: {} };
    if (op === 'effects') return { state: null, value: state.effects };
    const { data: { submissionId, deadlineMs } } = request;
    let status;
    if (request.op === 'submit') {
      await onSubmit(submissionId);
      status = nowMs < deadlineMs ? 'applied' : 'rejected';
      state.submissions[submissionId] = { deadlineMs, status };
      if (status === 'applied') state.effects.push(submissionId);
    } else status = state.submissions[submissionId]?.status ?? 'unknown';
    const value = { version: ROOM_VERSION, scope, messageId: request.messageId, result: { status } };
    return { state, value };
  });
}

async function fixture(t, clock) {
  const directory = await mkdtemp(join(tmpdir(), 'orbit-native-journal-'));
  const simulations = [];
  t.after(async () => {
    for (const simulation of simulations) await simulation.stop();
    await rm(directory, { recursive: true, force: true });
  });
  return (epoch, openEngine) => {
    const simulation = openBeaconSimulation({ directory, scope, clock, epoch, startMs: 100 }, openEngine);
    simulations.push(simulation);
    return simulation;
  };
}

test('crossing the deadline inside the local pipe cannot leave an applied result in the durable journal', async t => {
  let now = 100;
  const open = await fixture(t, () => now);
  const first = open(1, inertSimulation(id => { if (id === 'deadline') now = 105; }));
  assert.equal((await first.exchange(submit('on-time', 104))).result.status, 'applied');
  assert.equal((await first.exchange(submit('deadline', 105))).result.status, 'rejected');
  assert.deepEqual(await first.effects(), ['on-time']);
  await first.stop();
  const second = open(2, inertSimulation(() => assert.fail('restoration re-executed a submission')));
  assert.equal((await second.exchange(command('lookup', 'reconcile', { submissionId: 'deadline' }))).result.status, 'rejected');
  assert.deepEqual(await second.effects(), ['on-time']);
});

test('wrong Beacon command fields, nested authority and gameplay choices never reach the native process', async t => {
  const open = await fixture(t, () => 100);
  const simulation = open(1, () => localEngine(() => assert.fail('malformed request reached the simulation')));
  const valid = submit('example', 110);
  const frame = { seatId: 'R', generation: 1, epoch: 1, frame: 0, sampleTick: 1, expiresAtMs: 110, value: null };
  for (const request of [
    { ...valid, data: { ...valid.data, status: 'applied' } },
    { ...valid, data: { ...valid.data, choice: { value: 'push' } } },
    { ...valid, data: { ...valid.data, generation: 0 } },
    command('membership', 'claim', { memberId: 'member', change: 'claim', authority: { seatId: 'R', generation: 1, role: 'host' } }),
    command('advance', 'frame', { tick: 2, serverTimeMs: 102, frames: [{ ...frame, expiresAtMs: 'never' }] }),
    command('advance', 'frame', { tick: 2, serverTimeMs: 102, frames: [{ ...frame, value: { unknown: true } }] }),
  ]) assert.throws(() => simulation.exchange(request), { code: 'malformed' });
});

test('interrupting the local authority before a reply prevents persistence even without a replacement yet', async t => {
  const open = await fixture(t, () => 100);
  const lifetime = new AbortController();
  let entered, release;
  const reached = new Promise(resolve => { entered = resolve; });
  const hold = new Promise(resolve => { release = resolve; });
  const first = open(1, inertSimulation(async () => { entered(); await hold; }));
  const pending = assert.rejects(first.exchange(submit('interrupted', 105), { signal: lifetime.signal }), { code: 'unavailable' });
  await reached;
  lifetime.abort();
  release();
  await pending;
  await first.stop();

  // Reopen only after the old computation completed; no new epoch was needed to fence its write.
  const second = open(2, inertSimulation());
  assert.equal((await second.exchange(command('lookup', 'reconcile', { submissionId: 'interrupted' }))).result.status, 'unknown');
  assert.deepEqual(await second.effects(), []);
});

test('taking over the broker fences an in-flight native submit before mounting its game journal', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'orbit-authority-takeover-'));
  const clock = () => 100;
  const filename = join(directory, 'broker.sqlite');
  const profile = { gameId: 'beacon', definitionVersion: '2.1' };
  const firstBroker = openAuthorityBroker({ filename, scope, profile, clock });
  const assignment = firstBroker.issueGrant();
  let entered, release;
  const reached = new Promise(resolve => { entered = resolve; });
  const hold = new Promise(resolve => { release = resolve; });
  const options = { directory, scope, clock, epoch: assignment.epoch, startMs: 100 };
  const first = openBeaconSimulation({ ...options, requireAuthority: true }, inertSimulation(async () => { entered(); await hold; }));
  let replacement, successor, sidecar;
  t.after(async () => {
    firstBroker.close();
    sidecar?.close();
    replacement?.close();
    await first.stop();
    await successor?.stop();
    await rm(directory, { recursive: true, force: true });
  });
  const cut = { checkpointId: 'cut:4', tick: 4 };
  const engine = localEngine(request => {
    if (request.op === 'checkpoint') return { version: ROOM_VERSION, scope, messageId: request.messageId, result: cut };
    return firstBroker.withSession((signal, authority) => first.exchange(request, { signal, authority }));
  });
  sidecar = connectSidecar({ url: 'wss://authority.invalid/takeover', assignment, engine, WebSocket: memoryWebSocket(firstBroker.accept) });
  await sidecar.ready;
  await firstBroker.exchange(command('checkpoint', 'cut', { tick: 4 }));
  firstBroker.confirmCheckpoint(cut);

  const pending = assert.rejects(firstBroker.exchange(submit('superseded', 105)), { code: 'unavailable' });
  await reached;
  replacement = openAuthorityBroker({ filename, scope, profile, clock });
  const next = replacement.recoverOwner(assignment.epoch);
  release();
  await pending;
  await first.stop();

  successor = openBeaconSimulation({ ...options, epoch: next.epoch }, inertSimulation());
  assert.equal((await successor.exchange(command('lookup', 'reconcile', { submissionId: 'superseded' }))).result.status, 'unknown');
  assert.deepEqual(await successor.effects(), []);
});

test('an old native epoch cannot publish a result computed before the replacement mounted its journal', async t => {
  const open = await fixture(t, () => 100);
  let entered, release;
  const reached = new Promise(resolve => { entered = resolve; });
  const hold = new Promise(resolve => { release = resolve; });
  const first = open(1, inertSimulation(async () => { entered(); await hold; }));
  const old = assert.rejects(first.exchange(submit('stale', 105)), { code: 'unavailable' });
  await reached;
  const second = open(2, inertSimulation());
  release();
  await old;
  const lookup = command('lookup', 'reconcile', { submissionId: 'stale' });
  assert.equal((await second.exchange(lookup)).result.status, 'unknown');
  assert.deepEqual(await second.effects(), []);
});
