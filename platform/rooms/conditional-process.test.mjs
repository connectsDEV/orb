import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ROOM_VERSION } from '../room/protocol.mjs';
import { DatabaseSync } from 'node:sqlite';
import { openLocalConditionalStorage } from './sqlite.mjs';
import { openConditionalRoom } from './recoverable-game.mjs';
import { cutKey, cutOptIn, definition, pinnedWebSocket, processCutEntry, scope, startMs } from './conditional-process-fixture.mjs';

const selection = { gameId: definition.gameId, definitionVersion: definition.definitionVersion };
const request = (op, data = {}) => ({ version: ROOM_VERSION, scope, op, data });
const cursor = ({ epoch, sequence }) => ({ epoch, sequence });
const authorized = process.argv.length === 3 && process.argv[2] === '--owned-action-commit-cut' &&
  process.env.BAGLE_CONDITIONAL_PROCESS_CUT === cutOptIn;

function childProcess(defer, directory, mode) {
  const { SystemRoot } = process.env;
  const child = spawn(process.execPath, [fileURLToPath(processCutEntry), directory, mode], {
    cwd: directory, env: { ...(SystemRoot && { SystemRoot }), BAGLE_CONDITIONAL_PROCESS_CUT: cutOptIn },
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  // Windows can emit disconnect and exit without close when the parent
  // disconnects IPC. No child stdio is piped here: exit is the lifetime fence.
  const exited = new Promise(resolve => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
    child.once('error', error => { if (child.pid === undefined) resolve({ error }); });
  });
  async function stop() {
    if (child.connected) child.disconnect();
    const result = await exited;
    if (result.error) throw result.error;
    return result;
  }
  defer(async () => {
    // A disconnect requests ordinary fixture exit even while the CAS reply is parked.
    const result = await stop();
    if (mode === 'recover') assert.deepEqual(result, { code: 0, signal: null });
  });
  function wait(event) {
    return new Promise((resolve, reject) => {
      function failed(error) { cleanup(); reject(error); }
      function message(value) {
        if (value.event !== event) return;
        cleanup();
        if (value.error) reject(new Error(value.error));
        else resolve(value);
      }
      function exit() { failed(new Error(`fixture exited before ${event}`)); }
      function cleanup() { child.off('message', message); child.off('exit', exit); child.off('error', failed); }
      child.on('message', message);
      child.once('exit', exit);
      child.once('error', failed);
    });
  }
  return {
    ready: wait('ready'),
    stop,
    wait,
    control(op, data) {
      const reply = wait(op);
      child.send({ op, data });
      return reply;
    },
    async stopAtCommittedAction(barrier) {
      assert.ok(authorized);
      assert.equal(mode, 'initial');
      assert.equal(barrier.pid, child.pid);
      assert.equal(barrier.event, 'action-committed');
      assert.equal(child.exitCode, null);
      assert.equal(child.signalCode, null);
      assert.ok(child.kill('SIGKILL'), 'hard-stop only this owned child');
      assert.deepEqual(await exited, { code: null, signal: 'SIGKILL' });
    },
  };
}

async function participant(defer, Ws, url, principal) {
  const ws = new Ws(`${url}/${principal}`, { handshakeTimeout: 2000, perMessageDeflate: false });
  // Unexpected errors still surface through the close/reply observations.
  ws.on('error', () => {});
  const closed = new Promise(resolve => ws.once('close', resolve));
  const disconnect = async () => { ws.terminate(); await closed; };
  defer(disconnect);
  await once(ws, 'open');
  return {
    closed,
    disconnect,
    state: () => ws.readyState,
    send(op, data) {
      const reply = new Promise((resolve, reject) => {
        function cleanup() { ws.off('message', message); ws.off('close', lost); }
        function lost() { cleanup(); reject(new Error('participant socket closed before reply')); }
        function message(bytes) {
          cleanup();
          try { resolve(JSON.parse(bytes)); } catch (error) { reject(error); }
        }
        ws.once('message', message);
        ws.once('close', lost);
      });
      ws.send(JSON.stringify(request(op, data)));
      return reply;
    },
  };
}

function successful(messages) {
  const reply = messages.at(-1);
  assert.ifError(reply.error);
  return reply;
}

const lightOnce = (lease, observed) => ({ ...lease.result, revision: observed.result.revision, key: cutKey, choice: { light: 1 } });

function checkCheckpoint() {
  const exchange = definition.exchange();
  const call = (op, data) => exchange(request(op, data)).result;
  const seat = { seatId: 'signal', generation: 1 };
  const keeper = { memberId: 'listener', authority: seat };
  assert.deepEqual(call('membership', { change: 'claim', ...keeper }), { accepted: true });
  const cut = call('checkpoint', { tick: 4 });
  const { decisionId } = call('project', keeper);
  call('submit', { ...seat, memberId: keeper.memberId, decisionId, submissionId: 'lamp', choice: { light: 1 } });
  assert.deepEqual(call('restore', { ...cut, tick: 3 }), { restored: false });
  assert.deepEqual(call('restore', { ...cut, checkpointId: 'foreign' }), { restored: false });
  assert.deepEqual(call('restore', cut), { restored: true });
  assert.deepEqual(call('project', keeper).public, { lamps: 1 });
  assert.deepEqual(call('lookup', { submissionId: 'lamp' }), { status: 'applied' });
}

async function checkJournal() {
  const db = new DatabaseSync(':memory:');
  const rooms = [];
  try { await restoreSignal(db, rooms); }
  finally {
    try { for (const room of rooms) await room.dispose(); }
    finally { db.close(); }
  }
}

async function restoreSignal(db, rooms) {
  const storage = openLocalConditionalStorage(db);
  let now = startMs;
  const acquire = async () => {
    const room = await openConditionalRoom({ definition, scope, storage,
      stamp: 'a'.repeat(64), clock: () => now, replayProfile: 'deterministic-no-ticks-v1' });
    rooms.push(room);
    return room;
  };
  const owner = await acquire();
  await owner.create(selection);
  const expiresAtMs = now + 600_000;
  const grant = { role: 'participant', principal: 'keeper', expiresAtMs };
  const admission = await owner.admit({ principal: grant.principal, expiresAtMs });
  const peer = await owner.connect(grant);
  const { memberId } = successful(await peer.command(request('join', { ...selection, admission }))).result;
  const host = { role: 'host', principal: 'fixture-host', expiresAtMs };
  const { offerId } = successful(await owner.hostCommand(host,
    request('offer', { memberId, seatId: 'signal', expiresAtMs }))).result;
  const lease = successful(await peer.command(request('claim', { offerId })));
  const observed = successful(await peer.command(request('observe')));
  const action = lightOnce(lease, observed);
  const proposal = successful(await peer.command(request('action', action))).result;
  assert.equal(proposal.status, 'proposed');
  const recovered = await acquire();
  assert.equal(await recovered.nextWake(), now + 1);
  now++;
  await recovered.alarm();
  const replacement = await recovered.connect(grant);
  const resumed = successful(await replacement.command(request('resume', { ...selection, memberId, after: cursor(observed) })));
  assert.deepEqual(resumed.result.projection.authority, lease.result);
  assert.deepEqual(resumed.result.projection.public, { lamps: 1 });
  assert.deepEqual(successful(await replacement.command(request('action', action))).result,
    { submissionId: proposal.submissionId, status: 'applied' });
}

async function ownedScope() {
  const directory = await mkdtemp(join(tmpdir(), 'orbit-room-process-cut-'));
  const resources = new AsyncDisposableStack();
  // Last in, first out. Disposal still reaches the scratch directory after
  // an abnormal exit or a failed socket teardown, then propagates the error.
  resources.defer(() => rm(directory, { recursive: true, force: true }));
  return { directory, defer: cleanup => resources.defer(cleanup), close: () => resources.disposeAsync() };
}

async function checkCleanExit() {
  const { directory, defer, close } = await ownedScope();
  try {
    const child = childProcess(defer, directory, 'initial');
    const { url } = await child.ready;
    const peer = await participant(defer, await pinnedWebSocket(), url, 'keeper');
    const { admission } = await child.control('admit');
    assert.ok(successful(await peer.send('join', { ...selection, admission })).result.memberId);
    await peer.disconnect();
    assert.deepEqual(await child.stop(), { code: 0, signal: null });
  } finally { await close(); }
}

const normalExitControl = process.argv.length === 3 && process.argv[2] === '--owned-normal-exit' &&
  process.env.BAGLE_CONDITIONAL_PROCESS_CUT === cutOptIn;

if (!authorized) {
  test('a failed child teardown cannot prevent outstanding cleanup or leave its scratch directory', async () => {
    const { directory, defer, close } = await ownedScope();
    const order = [];
    defer(() => { order.push('last'); });
    defer(async () => { order.push('first'); throw new Error('abnormal child exit'); });
    await assert.rejects(close(), /abnormal child exit/);
    assert.deepEqual(order, ['first', 'last']);
    await assert.rejects(stat(directory), { code: 'ENOENT' });
  });
  test('replayed signal checkpoint identifies the cut without erasing later committed moves', checkCheckpoint);
  test('a fresh Signal Stack room restores a leased seat, its pending wake and exact outcome', checkJournal);
  if (normalExitControl) test('owned child exits normally after a connected participant disconnects',
    { timeout: 12_000 }, checkCleanExit);
}

test('conditional room owned process cut after action commit', {
  skip: !authorized && 'Requires the separately approved owned-process cut command', timeout: 12_000,
}, async t => {
  // Sequential prerequisites inside this test, not independent runner jobs.
  checkCheckpoint();
  await checkJournal();
  await checkCleanExit();
  const Ws = await pinnedWebSocket();
  const { directory, defer, close } = await ownedScope();
  t.after(close);
  const initial = childProcess(defer, directory, 'initial');
  const first = await initial.ready;
  const player = await participant(defer, Ws, first.url, 'keeper');
  const { admission } = await initial.control('admit');
  const joined = successful(await player.send('join', { ...selection, admission }));
  const { memberId } = joined.result;
  const { offerId } = await initial.control('offer', memberId);
  const lease = successful(await player.send('claim', { offerId }));
  const observed = successful(await player.send('observe'));
  assert.deepEqual(observed.result.public, { lamps: 0 });
  assert.deepEqual(observed.result.choices, [{ light: 1 }, { light: 2 }]);
  const action = lightOnce(lease, observed);

  const before = await initial.control('status');
  assert.ok(before.wake > startMs + 1);
  const committed = initial.wait('action-committed');
  let replied = false;
  const actionResult = player.send('action', action).then(value => { replied = true; return value; }, error => error.message);
  const barrier = await committed;
  assert.equal(barrier.version, before.version + 1);
  assert.equal(replied, false);
  assert.equal(player.state(), Ws.OPEN);
  await initial.stopAtCommittedAction(barrier);
  assert.equal(await player.closed, 1006, 'socket actually disappeared without a close frame');
  assert.equal(await actionResult, 'participant socket closed before reply');

  const successor = childProcess(defer, directory, 'recover');
  const recovered = await successor.ready;
  assert.notEqual(first.pid, recovered.pid);
  assert.notEqual(new URL(first.url).port, new URL(recovered.url).port);
  assert.ok(recovered.version > barrier.version, 'fresh process acquired the committed cut');
  assert.equal(recovered.wake, startMs + 1, 'pending wake survived in the cut');
  const stranger = await participant(defer, Ws, recovered.url, 'stranger');
  const resume = { ...selection, memberId, after: cursor(observed) };
  assert.equal((await stranger.send('resume', resume)).at(-1).error, 'forbidden');
  const restored = await participant(defer, Ws, recovered.url, 'keeper');
  assert.equal((await restored.send('resume', { ...resume, after: { ...resume.after, epoch: resume.after.epoch + 10 } })).at(-1).error, 'stale');

  const reconciled = await successor.control('alarm');
  assert.equal(reconciled.version, recovered.version + 1);
  assert.ok(reconciled.wake > recovered.wake, 'only later membership cleanup remains');
  assert.equal((await successor.control('alarm')).version, reconciled.version, 'wake cannot settle a second time');
  const messages = await restored.send('resume', resume);
  const resumed = successful(messages);
  assert.equal(resumed.result.memberId, memberId);
  assert.ok(resumed.epoch > observed.epoch);
  assert.ok(resumed.sequence > observed.sequence);
  assert.deepEqual(resumed.result.projection.authority, lease.result);
  assert.deepEqual(resumed.result.projection.public, { lamps: 1 });
  assert.deepEqual(resumed.result.offers, []);
  const outcomes = messages.slice(0, -1).map(({ result }) => result).filter(({ name }) => name === 'outcome');
  assert.equal(outcomes.length, 1);
  const [{ value: outcome }] = outcomes;
  assert.equal(outcome.status, 'applied');
  assert.equal(typeof outcome.submissionId, 'string');
  assert.ok(outcome.submissionId.length);
  assert.deepEqual(successful(await restored.send('action', action)).result, outcome);
  assert.equal((await restored.send('action', { ...action, choice: { light: 2 } })).at(-1).error, 'conflict');
  assert.equal((await restored.send('claim', { offerId })).at(-1).error, 'unavailable');
  const events = await restored.send('poll');
  for (const event of events) {
    assert.ifError(event.error);
    assert.notEqual(event.result.name, 'outcome');
  }
  const snapshot = successful(await restored.send('snapshot'));
  const idle = await successor.control('status');
  const pulsed = await successor.control('pulse');
  assert.equal(pulsed.version, idle.version, 'tick-only pulses do not commit');
  const afterPulse = successful(await restored.send('snapshot'));
  assert.equal(afterPulse.tick, snapshot.tick + 5);
  assert.deepEqual(afterPulse.result.public, { lamps: 1 });

  // A live carrier of a superseded owner is a separate negative control: the
  // dead process is never called or restarted to manufacture a refusal.
  const takeover = await successor.control('takeover');
  const freshSeat = { ...action, revision: afterPulse.result.revision, key: 'not-from-stale-owner' };
  assert.equal((await restored.send('action', freshSeat)).at(-1).error, 'unavailable');
  assert.equal((await successor.control('status')).version, takeover.version);
  const current = await participant(defer, Ws, recovered.url, 'keeper');
  const final = successful(await current.send('resume', { ...resume, after: cursor(afterPulse) }));
  assert.deepEqual(final.result.projection.authority, lease.result);
  assert.deepEqual(final.result.projection.public, { lamps: 1 });
});
