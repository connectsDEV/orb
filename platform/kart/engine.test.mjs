import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ROOM_VERSION } from '@bagle/room';
import { openKartEngine } from './engine.mjs';

const scope = { projectId: 'project', buildId: 'private', roomId: 'race' };
const profile = { gameId: 'turbo-tots-kart', definitionVersion: 'kart-input/2' };
const unavailable = { code: 'unavailable' };

// Test endpoint at the private pipe boundary, not an engine or a simulation.
function channel(t, respond) {
  const lifetime = new AbortController();
  t.after(() => lifetime.abort());
  const calls = [];
  let closed = false;
  const pipe = {
    close() { closed = true; },
    async request(line, signal) {
      assert(!closed);
      calls.push(line.op);
      assert.equal(line.seq, calls.length);
      const answer = line.op === 'setup' ? { seq: line.seq, result: true } : await respond(line, signal);
      return JSON.parse(JSON.stringify(answer));
    },
  };
  return { options: { scope, profile, seed: 77, pipe, signal: lifetime.signal },
    calls, lifetime, closed: () => closed };
}

function message(op, data, messageId) {
  return { version: ROOM_VERSION, scope, messageId, op, data };
}

test('authority accepts one start, reports native age ranks and never forwards a substituted scope', async t => {
  const counts = Array(100).fill(0);
  const ch = channel(t, ({ op, seq }) => ({ seq, result: op === 'metrics' ? counts : true }));
  const race = await openKartEngine(ch.options);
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
  assert.deepEqual(ch.calls, ['setup', 'start', 'metrics', 'metrics']);
  assert(ch.closed());
});

test('a crossed native response interrupts the race rather than retiring the wrong input batch', async t => {
  const ch = channel(t, ({ seq }) => ({ seq: seq - 1, result: true }));
  const race = await openKartEngine(ch.options);
  const advance = message('advance', { tick: 1, serverTimeMs: Date.now(), frames: [] }, 'cut');
  await assert.rejects(race.engine.request(advance, ch.options.signal), unavailable);
  assert(ch.closed());
  await assert.rejects(race.engine.request(advance, ch.options.signal), unavailable);
  assert.deepEqual(ch.calls, ['setup', 'advance']);
});

test('a pending native enqueue cannot be overtaken by lookup or replayed after authority loss', async t => {
  const enqueued = Promise.withResolvers();
  const ch = channel(t, async ({ seq, op, args }, signal) => {
    if (op === 'enqueue') {
      enqueued.resolve(args[0]);
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    }
    if (op === 'read') return { seq, result: { tactical: false, phase: 'racing', standings: [],
      decisionId: 'pickup', chargeId: 'pickup', deadlineMs: null } };
    assert.equal(op, 'binding');
    return { seq, result: true };
  });
  const { engine } = await openKartEngine(ch.options);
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
  assert.deepEqual(ch.calls, ['setup', 'read', 'binding', 'read', 'enqueue']);
});
