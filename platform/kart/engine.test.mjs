import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ROOM_VERSION } from '@bagle/room';
import { openKartEngine } from './engine.mjs';
import { openAuthorityBroker } from '../godot/authority.mjs';
import { connectSidecar } from '../godot/sidecar.mjs';
import { memoryWebSocket } from '../godot/test-carriers.mjs';

const scope = { projectId: 'project', buildId: 'private', roomId: 'race' };
const profile = { gameId: 'turbo-tots-kart', definitionVersion: 'kart-input/2' };
const unavailable = { code: 'unavailable' };

// Test endpoint at the private pipe boundary, not an engine or a simulation.
async function channel(t, respond) {
  const lifetime = new AbortController();
  t.after(() => lifetime.abort());
  const calls = [];
  let closed = false;
  const exit = Promise.withResolvers();
  const pipe = {
    exited: exit.promise,
    close() { closed = true; exit.resolve(); },
    async request(line, signal) {
      assert(!closed);
      calls.push(line.op);
      assert.equal(line.seq, calls.length);
      const boot = line.op === 'setup' || line.op === 'start' || (line.op === 'advance' && line.args[0] === 0);
      const answer = boot ? { seq: line.seq, result: true } : await respond(line, signal);
      return JSON.parse(JSON.stringify(answer));
    },
  };
  const broker = openAuthorityBroker({ filename: ':memory:', scope, profile });
  t.after(() => broker.close());
  const assignment = broker.issueGrant();
  const options = { scope, profile, epoch: assignment.epoch, seed: 77, pipe, signal: lifetime.signal, broker };
  const race = await openKartEngine(options);
  const remote = connectSidecar({ url: 'wss://authority.invalid/game', assignment,
    WebSocket: memoryWebSocket(broker.accept), engine: race.engine });
  t.after(() => remote.close());
  await remote.ready;
  await broker.exchange(message('advance', { tick: 0, serverTimeMs: Date.now(), frames: [] }, 'initial'));
  const { result } = await broker.exchange(message('checkpoint', { tick: 0 }, 'live-cut'));
  broker.confirmCheckpoint(result);
  return { race, options, calls, lifetime, closed: () => closed };
}

function message(op, data, messageId) {
  return { version: ROOM_VERSION, scope, messageId, op, data };
}

test('authority accepts one start, reports native age ranks and never forwards a substituted scope', async t => {
  const counts = Array(100).fill(0);
  const ch = await channel(t, ({ op, seq }) => ({ seq, result: op === 'metrics' ? counts : true }));
  const { race } = ch;
  await race.start();
  assert.throws(() => race.start(), unavailable);
  assert.equal((await race.metrics()).p95Ms, null);
  counts[0] = 10;
  counts[57] = 9;
  counts[99] = 1;
  const cut = await race.metrics();
  assert.deepEqual([cut.samples, cut.p50Ms, cut.p95Ms], [20, 0, 57]);
  const advance = message('advance', { tick: 1, serverTimeMs: Date.now(), frames: [] }, 'move');
  await assert.rejects(race.engine.request({ ...advance, scope: { ...scope, roomId: 'other' } }, ch.options.signal),
    { code: 'forbidden' });
  assert.deepEqual(ch.calls, ['setup', 'advance', 'start', 'metrics', 'metrics']);
  assert(ch.closed());
});

test('a crossed native response interrupts the race rather than retiring the wrong input batch', async t => {
  const ch = await channel(t, ({ seq }) => ({ seq: seq - 1, result: true }));
  const { race } = ch;
  const advance = message('advance', { tick: 1, serverTimeMs: Date.now(), frames: [] }, 'cut');
  await assert.rejects(race.engine.request(advance, ch.options.signal), unavailable);
  assert(ch.closed());
  await assert.rejects(race.engine.request(advance, ch.options.signal), unavailable);
  assert.deepEqual(ch.calls, ['setup', 'advance', 'advance']);
});

test('a pending native enqueue cannot be overtaken by lookup or replayed after authority loss', async t => {
  const enqueued = Promise.withResolvers();
  const ch = await channel(t, async ({ seq, op, args }, signal) => {
    if (op === 'enqueue') {
      enqueued.resolve(args[0]);
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    }
    if (op === 'read') return { seq, result: { tactical: false, phase: 'racing', standings: [],
      decisionId: 'pickup', chargeId: 'pickup', deadlineMs: null } };
    assert.equal(op, 'binding');
    return { seq, result: true };
  });
  await ch.race.start();
  const { engine } = ch.race;
  const authority = { seatId: 'host', generation: 1 };
  const memberId = 'driver';
  const send = (op, data) => engine.request(message(op, data, op), ch.options.signal);
  await send('membership', { change: 'claim', memberId, authority });
  await send('project', { memberId, authority, tick: 1, serverTimeMs: Date.now() });
  const submit = { ...authority, memberId, submissionId: 'once', revision: 1, decisionId: 'pickup',
    deadlineMs: null, choice: { useItem: 'pickup' } };
  assert.equal((await send('submit', submit)).result.status, 'proposed');
  assert.equal((await enqueued.promise).decision, 'use-now');
  const lookup = send('lookup', { submissionId: 'once' });
  ch.lifetime.abort();
  await assert.rejects(lookup);
  await assert.rejects(send('submit', submit), unavailable);
  assert(ch.closed());
  assert.deepEqual(ch.calls, ['setup', 'advance', 'start', 'read', 'binding', 'read', 'enqueue']);
});
