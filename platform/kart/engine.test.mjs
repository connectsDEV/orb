import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { connectLocal, createRoomHost, listenLoopback } from '@bagle/room/node';
import { bindKartRoom } from './room-input.mjs';
import { ROOM_VERSION } from '@bagle/room';
import { openKartEngine } from './engine.mjs';
import { openAuthorityBroker } from '../godot/authority.mjs';
import { connectSidecar } from '../godot/sidecar.mjs';
import { memoryWebSocket } from '../godot/test-carriers.mjs';

const scope = { projectId: 'project', buildId: 'private', roomId: 'race' };
const profile = { gameId: 'turbo-tots-kart', definitionVersion: 'kart-input/3' };
const unavailable = { code: 'unavailable' };

// Test endpoint at the private pipe boundary, not an engine or a simulation.
async function channel(t, respond, reconcile, { roomScope = scope, bootstrap = true } = {}) {
  const lifetime = new AbortController();
  t.after(() => lifetime.abort());
  const calls = [];
  let closed = false;
  const exit = Promise.withResolvers();
  const loss = new AbortController();
  const pipe = {
    lost: loss.signal,
    exited: exit.promise,
    close() { closed = true; exit.resolve(); },
    async request(line, signal) {
      assert(!closed);
      calls.push(line.op);
      assert.equal(line.seq, calls.length);
      const boot = line.op === 'setup' || line.op === 'start' || (line.op === 'advance' && line.args[0] === 0);
      const answer = boot ? { seq: line.seq, result: true } : await respond(JSON.parse(JSON.stringify(line)), signal);
      return JSON.parse(JSON.stringify(answer));
    },
  };
  const broker = openAuthorityBroker({ filename: ':memory:', scope: roomScope, profile });
  t.after(() => broker.close());
  const assignment = broker.issueGrant();
  const lookups = [];
  const options = { scope: roomScope, profile, epoch: assignment.epoch, seed: 77, pipe, signal: lifetime.signal, broker,
    reconcile(target, id) {
      lookups.push({ target, id });
      return reconcile ? reconcile(target, id) : { submissionId: id, status: 'applied' };
    } };
  const race = await openKartEngine(options);
  const remote = connectSidecar({ url: 'wss://authority.invalid/game', assignment,
    WebSocket: memoryWebSocket(broker.accept), engine: race.engine });
  t.after(() => remote.close());
  await remote.ready;
  if (bootstrap) {
    await broker.exchange(message('advance', { tick: 0, serverTimeMs: Date.now(), frames: [] }, 'initial'));
    const { result } = await broker.exchange(message('checkpoint', { tick: 0 }, 'live-cut'));
    broker.confirmCheckpoint(result);
  }
  return { race, options, calls, lifetime, loss, lookups, closed: () => closed };
}

function message(op, data, messageId) {
  return { version: ROOM_VERSION, scope, messageId, op, data };
}

test('seated driver and public spectator both lose the sealed game session', { timeout: 5000 }, async t => {
  const { projectId, buildId } = scope;
  const game = bindKartRoom({ projectId, buildId });
  let ch, motion;
  game.exchange = async ({ scope: assigned }) => {
    ch = await channel(t, ({ seq, op, args }) => {
      if (op === 'advance' && args[1].host) motion = args[1].host;
      return { seq, result: op === 'read' ?
        { phase: 'racing', standings: [], tactical: false, chargeId: null, decisionId: null, deadlineMs: null } : true };
    }, undefined, { roomScope: assigned, bootstrap: false });
    return ch.options.broker.exchange;
  };
  let now = Date.now();
  const host = createRoomHost({ clock: () => now, games: [game] });
  const loop = await listenLoopback(host);
  t.after(async () => { await loop.close(); await host.shutdown(); });
  const creator = connectLocal(host, { projectId, buildId, role: 'host', principal: 'owner' });
  const { scope: assigned } = await creator.request('create', profile);
  const broker = ch.options.broker;
  const tokens = new Map(['watcher', 'driver'].map(principal => [principal,
    loop.credential({ projectId, buildId, role: 'participant', principal, scope: assigned })]));
  const options = { url: loop.url, authorize(handle) {
    const credential = tokens.get(handle);
    tokens.delete(handle);
    return credential;
  } };
  assert.throws(() => broker.playerGateway(options), unavailable);
  broker.confirmCheckpoint(await host.checkpoint(assigned));
  const gateway = broker.playerGateway(options);
  const Socket = memoryWebSocket(gateway.accept);
  const endpoint = 'wss://authority.invalid/game';
  async function participant(principal) {
    const socket = new Socket(endpoint);
    await once(socket, 'open');
    async function exchange(frame) {
      const response = once(socket, 'message');
      socket.send(JSON.stringify(frame));
      return JSON.parse((await response)[0].data);
    }
    assert.deepEqual(await exchange({ op: 'authenticate', token: principal }), { op: 'authenticated' });
    let serial = 0;
    async function request(op, data = {}) {
      const packet = await exchange({ id: String(++serial), request: { version: ROOM_VERSION, scope: assigned, op, data } });
      return packet.messages.at(-1);
    }
    const joined = await request('join', { ...profile, admission: host.admit(assigned, principal, now + 1000) });
    assert.ok(joined.result.memberId);
    return { request, socket, memberId: joined.result.memberId };
  }
  const spectator = await participant('watcher');
  const driver = await participant('driver');
  const reused = new Socket(endpoint);
  await once(reused, 'open');
  const refused = once(reused, 'close');
  reused.send(JSON.stringify({ op: 'authenticate', token: 'driver' }));
  assert.equal((await refused)[0].code, 1008);
  const { result: { offerId } } = await creator.request('offer', { seatId: 'host', memberId: driver.memberId, expiresAtMs: now + 1000 });
  const { result: lease } = await driver.request('claim', { offerId });
  assert.equal(lease.seatId, 'host');
  await ch.race.start();
  now = Date.now() + 10;
  const { result, epoch, tick } = await driver.request('snapshot');
  assert.deepEqual(result.authority, lease);
  const value = { steer: -0.5, throttle: 1, brake: 0, drift: false };
  const frame = await driver.request('input', { ...lease, epoch, sampleTick: tick, frame: 0, value });
  assert.deepEqual(frame.result, {});
  now += 10;
  const view = (await spectator.request('observe')).result;
  assert.equal(view.public.phase, 'racing');
  assert.equal(view.authority, null);
  assert.equal(view.private, null);
  assert.equal(motion.generation, lease.generation);
  assert.equal(motion.epoch, epoch);
  assert.equal(motion.value.steer, value.steer);
  const lost = Promise.all([spectator, driver].map(({ socket }) => once(socket, 'close')));
  ch.loss.abort();
  for (const [event] of await lost) assert.equal(event.code, 4000);
  assert.equal(broker.ready, false);
  assert.equal((await once(new Socket(endpoint), 'close'))[0].code, 4000);
  assert.equal(broker.status, 'interrupted');
  assert.equal(ch.lookups.length, 0);
  assert.equal(ch.calls.includes('enqueue'), false);
});

test('authority accepts one start, reports native age ranks and never forwards a substituted scope', async t => {
  const counts = Array(100).fill(0);
  const driver = { received: 0, taken: 0, fenced: 0, missing: 0, noClock: 0, early: 0, expired: 0,
    applied: 0, minAgeMs: null, maxAgeMs: null };
  const drivers = { host: { ...driver }, guest: { ...driver } };
  const zero = { count: 0, totalUs: 0, maxUs: 0 };
  const empty = { eligible: 0, delivered: 0, applied: 0, early: 0, expired: 0, noClock: 0, fenced: 0, missing: 0, gate: zero };
  const timing = { mailbox: zero, physics: zero, paired: { host: { ...empty }, guest: { ...empty } } };
  const ch = await channel(t, ({ op, seq }) => ({ seq, result: op === 'metrics' ? { ages: counts, drivers, timing } : true }));
  const { race } = ch;
  await race.start();
  await assert.rejects(race.start(), unavailable);
  assert.equal((await race.metrics()).p95Ms, null);
  counts[0] = 10;
  counts[57] = 9;
  counts[99] = 1;
  Object.assign(drivers.host, { received: 20, taken: 20, applied: 20, minAgeMs: 0, maxAgeMs: 99 });
  Object.assign(drivers.guest, { received: 2, taken: 2, expired: 2, minAgeMs: 100, maxAgeMs: 135 });
  const cut = await race.metrics();
  assert.deepEqual([cut.samples, cut.p50Ms, cut.p95Ms], [20, 0, 57]);
  assert.deepEqual(cut.drivers.guest, drivers.guest);
  drivers.guest.applied = 1;
  await assert.rejects(race.metrics(), unavailable);
  const advance = message('advance', { tick: 1, serverTimeMs: Date.now(), frames: [] }, 'move');
  await assert.rejects(race.engine.request({ ...advance, scope: { ...scope, roomId: 'other' } }, ch.options.signal),
    { code: 'forbidden' });
  assert.deepEqual(ch.calls, ['setup', 'advance', 'start', 'metrics', 'metrics', 'metrics']);
  assert(ch.closed());
});

test('a copied assignment cannot enroll another engine or call it before authentication', async t => {
  const ch = await channel(t);
  const standby = await openKartEngine({ ...ch.options, pipe: { ...ch.options.pipe,
    async request(line) { return { seq: line.seq, result: true }; }, close() {} } });
  await assert.rejects(standby.start(), unavailable);
  assert.throws(() => standby.engine.attached('wrong-session', null), { code: 'forbidden' });
  await assert.rejects(standby.engine.request(message('checkpoint', { tick: 0 }, 'forged'), ch.options.signal), unavailable);
  standby.engine.close();
  await ch.race.start();
  ch.loss.abort();
  assert(ch.closed());
  assert.equal(ch.options.broker.ready, false);
});

test('enrollment drops early throttle and refuses an oversized seat without losing the race', async t => {
  const observed = [];
  const ch = await channel(t, ({ seq, op, args }) => {
    if (op === 'advance') observed.push(args[1]);
    return { seq, result: op === 'read' ? { tactical: false } : true };
  });
  const send = (op, data, id) => ch.race.engine.request(message(op, data, id), ch.options.signal);
  const claim = seatId => send('membership', { change: 'claim', memberId: 'driver',
    authority: { seatId, generation: 1 } }, seatId);
  assert.deepEqual((await claim('x'.repeat(513))).result, { accepted: false });
  assert.deepEqual((await claim('host')).result, { accepted: true });
  const early = { seatId: 'host', generation: 1, epoch: 1, frame: 1, sampleTick: 1,
    expiresAtMs: Date.now() + 100, value: { steer: 0, throttle: 1, brake: 0, drift: false } };
  const advance = (tick, sample) => send('advance',
    { tick, serverTimeMs: sample.expiresAtMs - 100, frames: [sample] }, `cut-${tick}`);
  await advance(1, early);
  await ch.race.start();
  await advance(2, early);
  const fresh = { ...early, frame: 2, sampleTick: 3, expiresAtMs: Date.now() + 101 };
  await advance(3, fresh);
  assert.deepEqual(observed, [{}, { host: { generation: 1, epoch: 1,
    issuedAtMs: fresh.expiresAtMs - 100, expiresAtMs: fresh.expiresAtMs, value: fresh.value } }]);
  assert(ch.options.broker.ready);
});

test('orderly creator close stops autonomous physics before closing admission and retains receipt access', async t => {
  const ch = await channel(t, ({ seq, op }) => {
    assert.equal(op, 'halt');
    return { seq, result: true };
  });
  const { race, options } = ch;
  await race.start();
  const creator = { scope, memberId: null, async request(op) {
    assert.equal(op, 'close');
    assert.equal(ch.calls.at(-1), 'halt');
    return { result: {} };
  } };
  await assert.rejects(race.closeRoom({ ...creator, scope: { ...scope, roomId: 'wrong' } }), unavailable);
  await race.closeRoom(creator);
  await assert.rejects(race.closeRoom(creator), unavailable);
  const claim = await race.engine.request(message('membership', {
    memberId: 'late', authority: { seatId: 'host', generation: 1 }, change: 'claim',
  }, 'late-claim'), options.signal);
  assert.deepEqual(claim.result, { accepted: false });
  const lookup = await race.engine.request(message('lookup', { submissionId: 'no-confirmation' }, 'lookup'), options.signal);
  assert.deepEqual(lookup.result, { status: 'unknown' });
  assert.deepEqual(ch.calls, ['setup', 'advance', 'start', 'halt']);
  assert(!ch.closed());
});

test('a read straddling halt keeps the decision and receipt, but cannot offer a new action', async t => {
  const reading = Promise.withResolvers();
  const releaseRead = Promise.withResolvers();
  const closing = Promise.withResolvers();
  const releaseClose = Promise.withResolvers();
  const deadlineMs = Date.now() + 30_000;
  let paused = false;
  const ch = await channel(t, async ({ seq, op }) => {
    if (op === 'read') {
      if (paused) {
        reading.resolve();
        await releaseRead.promise;
      }
      return { seq, result: { phase: 'racing', standings: [], tactical: true, decisionId: 'pickup',
        chargeId: 'single', deadlineMs } };
    }
    return { seq, result: op === 'lookup' ? 'applied' : true };
  }, async (target, submissionId) => {
    assert.deepEqual(target, scope);
    assert.equal(ch.calls.at(-1), 'halt');
    const { result } = await send('lookup', { submissionId }, 'terminal');
    return { submissionId, status: result.status };
  });
  const { race, options } = ch;
  await race.start();
  const send = (op, data, id) => race.engine.request(message(op, data, id), options.signal);
  const authority = { seatId: 'tactics', generation: 1 };
  const memberId = 'agent';
  const project = id => send('project', { memberId, authority, tick: 0, serverTimeMs: Date.now() }, id);
  await send('membership', { change: 'claim', memberId, authority }, 'claim');
  const before = (await project('before')).result;
  assert.deepEqual(before.choices, ['use-now', 'hold']);
  const action = { memberId, ...authority, revision: 1, decisionId: 'pickup', deadlineMs,
    submissionId: 'original', choice: before.choices[1] };
  assert.equal((await send('submit', action, 'accepted')).result.status, 'proposed');
  paused = true;
  const pendingRead = project('overlap');
  await reading.promise;
  const closed = race.closeRoom({ scope, memberId: null, request() {
    closing.resolve();
    return releaseClose.promise;
  } });
  releaseRead.resolve();
  const held = { ...before, choices: [] };
  assert.deepEqual((await pendingRead).result, held);
  await closing.promise;
  assert.deepEqual(ch.lookups, [{ target: scope, id: 'original' }]);
  assert.deepEqual((await project('halted')).result, held);
  assert.equal((await send('submit', { ...action, submissionId: 'late' }, 'late')).result.status, 'rejected');
  assert.equal((await send('lookup', { submissionId: 'original' }, 'receipt')).result.status, 'applied');
  assert.equal(ch.calls.filter(op => op === 'enqueue').length, 1);
  releaseClose.resolve({ result: {} });
  await closed;
});

async function pendingItem(t, reconcile) {
  const ch = await channel(t, ({ seq, op }) => ({ seq, result: op === 'read'
    ? { tactical: false, phase: 'racing', standings: [], decisionId: 'item', chargeId: 'item', deadlineMs: null }
    : true }), reconcile);
  await ch.race.start();
  const authority = { seatId: 'host', generation: 1 };
  const send = (op, data) => ch.race.engine.request(message(op, data, op), ch.options.signal);
  await send('membership', { change: 'claim', memberId: 'driver', authority });
  await send('project', { memberId: 'driver', authority, tick: 0, serverTimeMs: Date.now() });
  await send('submit', { ...authority, memberId: 'driver', submissionId: 'missing', revision: 1,
    decisionId: 'item', deadlineMs: null, choice: 'use-now' });
  return { ch, send };
}

test('creator close joins an earlier missing receipt and refreshes its original ID, never the action', async t => {
  const outstanding = Promise.withResolvers();
  let probes = 0;
  const { ch, send } = await pendingItem(t, (_, submissionId) => {
    assert.equal(submissionId, 'missing');
    if (++probes === 1) return outstanding.promise;
    return { submissionId, status: 'applied' };
  });
  await send('advance', { tick: 1, serverTimeMs: Date.now(), frames: [] });
  assert.equal(probes, 1);
  const close = ch.race.closeRoom({ scope, memberId: null, async request(op) {
    assert.equal(op, 'close');
    assert.equal(probes, 2);
    return { result: {} };
  } });
  outstanding.resolve({ submissionId: 'missing', status: 'proposed' });
  await close;
  assert.deepEqual(ch.lookups, Array(2).fill({ target: scope, id: 'missing' }));
  assert.equal(ch.calls.filter(op => op === 'enqueue').length, 1);
});

test('a tick during final drain cannot start a second lookup for the other seat', async t => {
  const first = Promise.withResolvers();
  const halted = Promise.withResolvers();
  const ch = await channel(t, ({ op, seq }) => {
    if (op === 'halt') halted.resolve();
    return { seq, result: op === 'read'
      ? { tactical: false, phase: 'racing', standings: [], decisionId: 'pickup', chargeId: 'charge', deadlineMs: null }
      : true };
  }, (_, submissionId) => submissionId === 'host' ? first.promise : { submissionId, status: 'rejected' });
  await ch.race.start();
  const send = (op, data, key) => ch.race.engine.request(message(op, data, `${op}-${key}`), ch.options.signal);
  async function propose(seatId) {
    const authority = { seatId, generation: 1 };
    const memberId = `driver-${seatId}`;
    await send('membership', { change: 'claim', memberId, authority }, seatId);
    await send('project', { memberId, authority, tick: 0, serverTimeMs: Date.now() }, seatId);
    const { result } = await send('submit', { ...authority, memberId, revision: 1,
      submissionId: seatId, decisionId: 'pickup', deadlineMs: null, choice: 'use-now' }, seatId);
    assert.equal(result.status, 'proposed');
  }
  const advance = tick => send('advance', { tick, serverTimeMs: Date.now(), frames: [] }, tick);
  await propose('host');
  await advance(1);
  await propose('guest');
  const close = ch.race.closeRoom({ scope, memberId: null, request: async () => ({ result: {} }) });
  await halted.promise;
  await advance(2);
  assert.deepEqual(ch.lookups.map(r => r.id), ['host']);
  first.resolve({ submissionId: 'host', status: 'applied' });
  await close;
  assert.deepEqual(ch.lookups.map(r => r.id), ['host', 'guest']);
  assert.equal(ch.calls.filter(op => op === 'enqueue').length, 2);
});

test('an unresolved final receipt prevents orderly close without replaying the item', async t => {
  const { ch } = await pendingItem(t, (_, submissionId) => ({ submissionId, status: 'proposed' }));
  await assert.rejects(ch.race.closeRoom({ scope, memberId: null, request: assert.fail }), unavailable);
  assert.deepEqual(ch.lookups, [{ target: scope, id: 'missing' }]);
  assert.equal(ch.calls.filter(op => op === 'enqueue').length, 1);
  assert(ch.closed());
});

test('a late creator close reply cannot confirm a race interrupted during the final fence', async t => {
  const ch = await channel(t, ({ seq, op }) => {
    assert.equal(op, 'halt');
    return { seq, result: true };
  });
  await ch.race.start();
  const closing = Promise.withResolvers();
  const reply = Promise.withResolvers();
  const result = ch.race.closeRoom({ scope, memberId: null, request(op) {
    closing.resolve(op);
    return reply.promise;
  } });
  assert.equal(await closing.promise, 'close');
  ch.options.broker.interrupt();
  reply.resolve({ result: {} });
  await assert.rejects(result, unavailable);
  assert(ch.closed());
  assert.equal(ch.options.broker.ready, false);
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

test('two proposed items are reconciled after the next empty motion cut, not on enqueue or every tick', async t => {
  const motion = Promise.withResolvers();
  const physics = Promise.withResolvers();
  const ch = await channel(t, async ({ seq, op, args }) => {
    if (op === 'advance' && args[0] === 1) {
      motion.resolve(args[1]);
      await physics.promise;
    }
    return { seq, result: op === 'read' ?
      { tactical: false, phase: 'racing', standings: [], decisionId: 'pickup', chargeId: 'pickup', deadlineMs: null } : true };
  });
  const { engine } = ch.race;
  await ch.race.start();
  const send = (op, data, id) => engine.request(message(op, data, `${op}-${id}`), ch.options.signal);
  const seats = ['host', 'guest'];
  for (const seatId of seats) {
    const authority = { seatId, generation: 1 };
    const memberId = `driver-${seatId}`;
    await send('membership', { change: 'claim', memberId, authority }, seatId);
    await send('project', { memberId, authority, tick: 0, serverTimeMs: Date.now() }, seatId);
    await send('submit', { ...authority, memberId, submissionId: seatId, revision: 1,
      decisionId: 'pickup', deadlineMs: null, choice: 'use-now' }, seatId);
  }
  const advance = tick => send('advance', { tick, serverTimeMs: Date.now(), frames: [] }, tick);
  const first = advance(1);
  assert.deepEqual(await motion.promise, {});
  assert.deepEqual(ch.lookups, []);
  physics.resolve();
  await first;
  const expected = seats.map(id => ({ target: scope, id }));
  assert.deepEqual(ch.lookups, expected);
  await advance(2);
  assert.deepEqual(ch.lookups, expected);
  assert.equal(ch.calls.filter(op => op === 'advance').length, 2); // Setup and the physical item cut.
});

test('an autonomous empty tick needs no round trip, but fresh repeated motion still reaches physics', async t => {
  const delivered = [];
  const ch = await channel(t, ({ op, seq, args }) => {
    if (op === 'advance') delivered.push([args[0], args[1].host.value.steer]);
    return { seq, result: op === 'read' ? { tactical: false } : true };
  });
  await ch.race.start();
  const send = (op, data, id) => ch.race.engine.request(message(op, data, id), ch.options.signal);
  const authority = { seatId: 'host', generation: 1 };
  await send('membership', { change: 'claim', memberId: 'driver', authority }, 'claim');
  const issued = Date.now() + 1;
  const motion = { ...authority, epoch: 1, frame: 0, sampleTick: 1, expiresAtMs: issued + 100,
    value: { steer: -0.5, throttle: 1, brake: 0, drift: false } };
  for (const tick of [1, 2, 3, 4]) {
    await send('advance', { tick, serverTimeMs: issued + tick, frames: tick === 2 || tick === 3 ? [motion] : [] }, `race-${tick}`);
  }
  assert.deepEqual(delivered, [[2, -0.5], [3, -0.5]]);
  assert.equal((await send('checkpoint', { tick: 4 }, 'cut')).result.tick, 4);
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
    deadlineMs: null, choice: 'use-now' };
  assert.equal((await send('submit', submit)).result.status, 'proposed');
  assert.equal((await enqueued.promise).decision, 'use-now');
  const lookup = send('lookup', { submissionId: 'once' });
  ch.lifetime.abort();
  await assert.rejects(lookup);
  await assert.rejects(send('submit', submit), unavailable);
  assert(ch.closed());
  assert.deepEqual(ch.calls, ['setup', 'advance', 'start', 'read', 'binding', 'read', 'enqueue']);
});
