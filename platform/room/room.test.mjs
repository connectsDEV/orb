import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createRoomClient, ROOM_VERSION, RoomError } from '@bagle/room';
import { connectLocal, createRoomHost, listenLoopback } from '@bagle/room/node';

const selection = { gameId: 'signals', definitionVersion: 'typed/1' };
const project = { projectId: 'P', buildId: 'B' };
const otherProject = { projectId: 'P2', buildId: 'B' };
const integer = { type: 'integer' };
const string = { type: 'string', maxLength: 64 };
const obj = properties => ({ type: 'object', additionalProperties: false, properties, required: Object.keys(properties) });
const schemas = {
  public: obj({ score: integer, turns: integer, throttle: integer }),
  private: obj({ clearance: string, submitted: { type: 'boolean' } }),
  choice: obj({ signal: { enum: ['observatory', 'station'] }, extra: obj({ count: integer, enabled: { type: 'boolean' } }) }),
  input: obj({ throttle: { type: 'integer', minimum: -10, maximum: 10 } }),
  events: { radar: obj({ contact: string }), intentRecorded: obj({ submissionId: string }) },
};
const signal = { signal: 'observatory', extra: { count: 2, enabled: true } };
const alternate = { signal: 'station', extra: { count: 2, enabled: true } };
const code = expected => error => error instanceof RoomError && error.code === expected;

async function author(t, options = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'bagle-room-'));
  let transport;
  let host;
  let time = 1000;
  let dropFence = false;
  let dropSubmit = false;
  let missDispatch = false;
  let rejectSubmit = false;
  let committedFence;
  let clockSkew = 0;
  const heldExchanges = new Map();
  const alerts = [];
  const restoreCuts = [];
  const filename = join(directory, 'room.sqlite');
  t.after(async () => { await transport?.close(); await host?.shutdown(); rmSync(directory, { recursive: true, force: true }); });
  const gameFile = scope => join(directory, `${scope.roomId}.json`);
  const read = scope => JSON.parse(readFileSync(gameFile(scope), 'utf8'));
  const save = (scope, game) => writeFileSync(gameFile(scope), JSON.stringify(game));
  const outcome = (scope, submissionId, status) => {
    const game = read(scope);
    const action = game.actions[submissionId];
    if (action.status === status) return;
    assert.equal(action.status, 'proposed');
    if (status === 'applied') {
      assert.equal(game.holders[action.seatId]?.generation, action.generation);
      assert.equal(game.holders[action.seatId]?.memberId, action.memberId);
      assert.equal(game.turn, Number(action.decisionId));
      assert.ok(time < action.deadlineMs);
      game.acted = { ...game.acted, [action.seatId]: true };
      game.score += action.choice.extra.count;
      game.effects.push(submissionId);
    }
    action.status = status;
    save(scope, game);
  };

  function exchange({ scope }) {
    const fresh = () => ({ tick: -1, deadline: null, turn: 1, score: 0, throttle: 0,
      holders: {}, fences: {}, acted: {}, actions: {}, effects: [], checkpoints: {}, messages: {} });
    return async (request, cancellation) => {
      assert.deepEqual(request.scope, scope);
      assert.equal(request.version, ROOM_VERSION);
      let game;
      try { game = read(scope); } catch (error) { if (error.code !== 'ENOENT') throw error; game = fresh(); }
      const { op, data, messageId, version } = request;
      const reply = result => {
        const response = { version, scope, messageId, result };
        const hold = heldExchanges.get(op);
        if (!hold) return response;
        heldExchanges.delete(op);
        hold.dispatched({ request, result, cancellation });
        return hold.response.then(override => override === undefined ? response : { ...response, result: override });
      };
      const previous = game.messages[messageId];
      if (previous) {
        assert.deepEqual(previous.request, request);
        return reply(previous.result);
      }
      let result;
      switch (op) {
        case 'membership': {
          const { change, memberId, authority } = data;
          if (change === 'claim') {
            if (game.fences[authority.seatId] >= authority.generation) return reply({ accepted: false });
            Object.defineProperty(game.holders, authority.seatId, { value: { ...authority, memberId }, writable: true, configurable: true, enumerable: true });
          }
          if (change === 'revoke') {
            if (dropFence) throw new Error('test carrier lost before fence dispatch');
            delete game.holders[authority.seatId];
            Object.defineProperty(game.fences, authority.seatId, { value: authority.generation, writable: true, configurable: true, enumerable: true });
          }
          result = { accepted: true };
          break;
        }
        case 'project': {
          const { authority } = data;
          const hasTurn = authority && !Object.hasOwn(game.acted, authority.seatId);
          return reply({ public: { score: game.score, turns: game.turn - 1, throttle: game.throttle },
            private: authority ? { clearance: `private ${authority.seatId}`, submitted: !hasTurn } : null,
            choices: hasTurn ? [signal] : [], decisionId: authority ? String(game.turn) : null,
            deadlineMs: authority ? game.deadline : null });
        }
        case 'advance': {
          assert.ok(data.tick > game.tick);
          game.tick = data.tick;
          game.deadline ??= data.serverTimeMs + 100;
          while (data.serverTimeMs >= game.deadline) {
            game.turn++;
            game.deadline += 100;
            game.acted = {};
          }
          const frames = data.frames.filter(frame => time + clockSkew < frame.expiresAtMs &&
            game.holders[frame.seatId]?.generation === frame.generation);
          game.throttle = frames.at(-1)?.value.throttle ?? 0;
          const events = [];
          for (let i = alerts.length - 1; i >= 0; i--) if (alerts[i].roomId === scope.roomId) {
            const [{ event }] = alerts.splice(i, 1);
            events.unshift(event);
          }
          result = { events };
          break;
        }
        case 'submit': {
          assert.ok(!game.actions[data.submissionId], 'reliable submissions may not be redispatched');
          if (missDispatch) throw new Error('test carrier lost before reservation arrived');
          if (rejectSubmit) return reply({ status: 'rejected' });
          assert.equal(game.holders[data.seatId]?.memberId, data.memberId);
          game.actions[data.submissionId] = { ...data, status: 'proposed' };
          result = { status: 'proposed' };
          break;
        }
        case 'lookup': return reply({ status: game.actions[data.submissionId]?.status ?? 'unknown' });
        case 'checkpoint': {
          const checkpointId = `${scope.roomId}/${data.tick}`;
          game.checkpoints[checkpointId] = data.tick;
          result = { checkpointId, tick: data.tick };
          break;
        }
        case 'restore':
          restoreCuts.push(data);
          return reply({ restored: game.checkpoints[data.checkpointId] === data.tick });
        default: assert.fail(op);
      }
      game.messages[messageId] = { request, result };
      save(scope, game);
      if (op === 'membership' && data.change === 'revoke' && committedFence) {
        committedFence(data.authority);
        committedFence = undefined;
      }
      if (op === 'submit' && dropSubmit) throw new Error('test carrier lost after reservation arrived');
      return reply(result);
    };
  }

  async function start() {
    host = createRoomHost({ filename, clock: () => time, graceMs: 30, idleMs: 1000,
      games: [project, otherProject].map(binding => ({ ...selection, ...binding, maxInputAgeMs: 20, schemas, exchange })), ...options });
    transport = await listenLoopback(host);
  }
  await start();
  const credential = (role, principal, binding = project, scope) => transport.credential({ role, principal, ...binding, ...(scope && { scope }) });
  const client = (role, principal, binding, scope, clientOptions) =>
    createRoomClient({ url: transport.url, token: credential(role, principal, binding, scope), ...clientOptions });
  async function room(binding = project) {
    const creator = client('host', 'creator', binding);
    const { scope } = await creator.request('create', selection);
    return {
      creator, scope,
      async join(principal, clientOptions) {
        const peer = client('participant', principal, binding, scope, clientOptions);
        const admission = host.admit(scope, principal, time + 40);
        await peer.request('join', { ...selection, admission }, scope);
        return peer;
      },
      async claim(seatId, peer) {
        const { result } = await creator.request('offer', { seatId, memberId: peer.memberId, expiresAtMs: time + 40 });
        return (await peer.request('claim', { offerId: result.offerId })).result;
      },
      async resume(principal, memberId, after, clientOptions) {
        const peer = client('participant', principal, binding, scope, clientOptions);
        const reply = await peer.request('resume', { ...selection, memberId, after }, scope);
        return { peer, reply };
      },
    };
  }
  return {
    room, client, credential, read, outcome, alerts, restoreCuts,
    get host() { return host; }, get url() { return transport.url; },
    time(ms) { time = ms; }, dropSubmit(value) { dropSubmit = value; }, dropFence(value) { dropFence = value; },
    missDispatch(value) { missDispatch = value; },
    rejectSubmit(value) { rejectSubmit = value; },
    holdExchange(op) {
      const dispatched = Promise.withResolvers();
      const response = Promise.withResolvers();
      heldExchanges.set(op, { dispatched: dispatched.resolve, response: response.promise });
      return { dispatched: dispatched.promise, reply: response.resolve };
    },
    whenFenceCommits() {
      const waiting = Promise.withResolvers();
      committedFence = waiting.resolve;
      return waiting.promise;
    },
    skew(ms) { clockSkew = ms; },
    async restart(scope) { await transport.close(); await host.shutdown(); await start(); await host.restore(scope); },
  };
}

test('a creator diagnoses expired and revoked attempts and reconciles a lost game reply without redispatch', async t => {
  const f = await author(t);
  const room = await f.room();
  let interrupt = false;
  const player = await room.join('pilot', { async fetch(url, options) {
    const response = await fetch(url, options);
    if (interrupt) {
      interrupt = false;
      await response.body.cancel();
      throw new Error('lost player reply');
    }
    return response;
  } });
  const spectator = await room.join('watcher');
  const lease = await room.claim('private-seat', player);
  const move = { ...lease, revision: (await player.request('snapshot', {})).result.revision,
    key: 'private-key', choice: signal };
  f.time(1100);
  await assert.rejects(player.request('action', move), code('expired'));
  await room.creator.request('revoke', lease);
  await assert.rejects(player.request('action', move), code('revoked'));
  const next = await room.claim('private-seat', player);
  const revision = (await player.request('snapshot', {})).result.revision;
  f.dropSubmit(true);
  interrupt = true;
  await assert.rejects(player.request('action', { ...move, ...next, revision }), /lost player reply/);
  const inspector = f.host.inspectRoom(room.scope);
  assert.throws(() => f.host.inspectRoom({ ...room.scope, buildId: 'other' }), code('forbidden'));
  await assert.rejects(spectator.request('inspectRoom', {}), code('malformed'));
  const timeline = inspector.timeline();
  assert.deepEqual(timeline.map(row => row.reason), ['expired', 'revoked', null]);
  assert.deepEqual(timeline.map(row => row.effect), ['not_sent', 'not_sent', 'unknown']);
  assert.doesNotMatch(JSON.stringify(timeline), /private|observatory|choice|watcher|admission|token|memberId|extra/);
  const pending = timeline.at(-1);
  assert.equal(pending.roomId, room.scope.roomId);
  assert.equal(pending.buildId, project.buildId);
  assert.equal(pending.generation, next.generation);
  assert.equal(pending.revision, revision);
  assert.equal(pending.proposal, 'proposed');
  assert.equal(pending.receipt, null);
  assert.equal((await inspector.reconcile(pending.actionId)).effect, 'unknown');
  f.outcome(room.scope, pending.submissionId, 'applied');
  const confirmed = await inspector.reconcile(pending.actionId);
  assert.equal(confirmed.effect, 'applied');
  assert.deepEqual(confirmed.receipt, { submissionId: pending.submissionId, status: 'applied' });
  assert.deepEqual(inspector.timeline().at(-1), confirmed);
  assert.deepEqual(f.read(room.scope).effects, [pending.submissionId]);
  assert.equal(Object.values(f.read(room.scope).messages).filter(m => m.request.op === 'submit').length, 1);
  const other = await f.room();
  assert.deepEqual(f.host.inspectRoom(other.scope).timeline(), []);
  await assert.rejects(f.host.inspectRoom(other.scope).reconcile(pending.actionId), code('forbidden'));
});

test('a networkless participant cannot change scope or regain a disconnected seat without resume', async t => {
  const f = await author(t);
  const a = await f.room();
  const b = await f.room();
  const principal = 'operator-fixture';
  const context = { ...project, scope: a.scope, role: 'participant', principal };
  const events = [];
  const client = connectLocal(f.host, context, event => events.push(event.result));
  const admission = f.host.admit(a.scope, principal, 1040);
  await assert.rejects(client.request('join', { ...selection, admission }, b.scope), code('forbidden'));
  await client.request('join', { ...selection, admission }, a.scope);
  const { result } = await a.creator.request('offer', { memberId: client.memberId, seatId: 'pilot', expiresAtMs: 1040 });
  await client.poll();
  assert.deepEqual(events.find(event => event.name === 'offer')?.value, result);
  const lease = (await client.request('claim', { offerId: result.offerId })).result;
  const view = (await client.request('snapshot', {})).result;
  const move = { ...lease, revision: view.revision, key: 'one', choice: signal };
  const original = (await client.request('action', move)).result;
  await client.disconnect();
  await assert.rejects(client.request('action', move), code('closed'));
  const resumed = connectLocal(f.host, context);
  await resumed.request('resume', { ...selection, memberId: client.memberId, after: client.cursor }, a.scope);
  assert.deepEqual((await resumed.request('action', move)).result, original);
  assert.equal(f.host.evidence(a.scope, original.submissionId).memberId, resumed.memberId);
});

test('selection, authenticated scope, strict nested JSON and independent opaque seats', async t => {
  const f = await author(t);
  const a = await f.room();
  const b = await f.room(otherProject);
  const principal = 'one';
  const admission = f.host.admit(a.scope, principal, 1040);
  const bearer = f.credential('participant', principal, project, a.scope);
  const headers = { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' };
  const raw = async text => JSON.parse(await (await fetch(`${f.url}/command`, { method: 'POST', headers, body: text })).text());
  const joinMessage = { version: ROOM_VERSION, scope: a.scope, op: 'join', data: { ...selection, admission } };
  const peer = createRoomClient({ url: f.url, token: bearer });
  await assert.rejects(peer.request('join', { ...selection, gameId: 'else', admission }, a.scope), code('unsupported_game'));
  assert.equal((await raw(JSON.stringify({ ...joinMessage, version: 'bagle/room/v1' }))).error, 'unsupported_version');
  assert.equal((await raw(JSON.stringify(joinMessage).replace('"admission":', '"\\u0067ameId":"malicious","admission":'))).error, 'malformed');
  assert.equal((await raw(JSON.stringify({ ...joinMessage, scope: b.scope }))).error, 'forbidden');
  await peer.request('join', joinMessage.data, a.scope);
  assert.equal((await raw(JSON.stringify({ version: ROOM_VERSION, scope: { ...a.scope, extra: 1 }, op: 'snapshot', data: {} }))).error, 'malformed');
  for (const generation of ['9007199254740992', '1e500']) {
    assert.equal((await raw(`{"version":"${ROOM_VERSION}","op":"revoke","scope":${JSON.stringify(a.scope)},"data":{"seatId":"any","generation":${generation}}}`)).error, 'malformed');
  }
  const observer = await a.join('watcher');
  const other = await b.join('one');
  const [lease, independent] = await Promise.all([a.claim('__proto__', peer), b.claim('__proto__', other)]);
  assert.deepEqual(lease, independent);
  assert.deepEqual(lease, { seatId: '__proto__', generation: 1 });
  await assert.rejects(observer.request('action', { ...lease, revision: 1, key: 'none', choice: signal }), code('revoked'));
  await assert.rejects(observer.request('close', {}), code('forbidden'));
  await assert.rejects(peer.request('snapshot', {}, b.scope), code('forbidden'));
  const snapshot = (await peer.request('snapshot', {})).result;
  const action = { ...lease, revision: snapshot.revision, key: 'player key', choice: signal };
  await assert.rejects(peer.request('action', { ...action, choice: { ...signal, extra: { ...signal.extra, forbidden: true } } }), code('illegal_choice'));
  await assert.rejects(peer.request('action', { ...action, choice: alternate }), code('illegal_choice'));
  const proposed = (await peer.request('action', action)).result;
  assert.equal(proposed.status, 'proposed');
  const reordered = { extra: { enabled: true, count: 2 }, signal: 'observatory' };
  assert.deepEqual((await peer.request('action', { ...action, choice: reordered })).result, proposed);
  await assert.rejects(peer.request('action', { ...action, choice: alternate }), code('conflict'));
  assert.deepEqual((await observer.request('snapshot', {})).result, {
    public: { score: 0, turns: 0, throttle: 0 }, private: null, choices: [], revision: 0, deadlineMs: null, authority: null,
  });
  assert.equal((await other.request('snapshot', {})).result.choices.length, 1);
  assert.equal(f.host.evidence(b.scope, proposed.submissionId), null);
  assert.equal((await a.creator.request('close', {})).version, ROOM_VERSION);
  await assert.rejects(peer.request('snapshot', {}), code('closed'));
});

test('drain survives restart and a committed submission reconciles once after a lost response', async t => {
  const f = await author(t);
  const room = await f.room();
  const one = await room.join('one');
  const other = await room.join('other');
  const replacement = await room.join('replacement');
  const lease = await room.claim('history', one);
  const second = await room.claim('fine', other);
  const initial = await one.request('observe', {});
  const revision = initial.result.revision;
  const payload = { ...lease, revision, key: 'durable-key', choice: signal };
  const memberId = one.memberId;
  f.dropSubmit(true);
  const proposed = (await one.request('action', payload)).result;
  assert.equal(proposed.status, 'proposed');
  assert.equal(f.host.evidenceByKey(room.scope, { memberId, ...lease, key: payload.key }).submissionId, proposed.submissionId);
  f.outcome(room.scope, proposed.submissionId, 'applied');
  f.dropFence(true);
  assert.deepEqual((await room.creator.request('revoke', lease)).result, { status: 'draining' });
  await assert.rejects(one.request('action', payload), code('revoked'));
  await assert.rejects(room.creator.request('offer', { seatId: lease.seatId, memberId: replacement.memberId, expiresAtMs: 1200 }), code('pending_effect'));
  assert.equal((await one.request('snapshot', {})).result.private, null);
  assert.equal((await other.request('snapshot', {})).result.private.clearance, 'private fine');
  const { revision: otherRevision } = (await other.request('snapshot', {})).result;
  const secondPending = (await other.request('action', { ...second, revision: otherRevision, key: 'other-key', choice: signal })).result;
  assert.equal(secondPending.status, 'proposed');
  f.time(1100);
  await f.host.advance(room.scope);
  assert.equal((await one.request('snapshot', {})).result.public.turns, 1);
  await f.restart(room.scope);
  const scope = room.scope;
  const game = f.client('game', 'game', project, scope);
  const admin = f.client('host', 'creator', project, scope);
  const revoked = await room.resume('one', memberId, one.cursor);
  assert.equal(revoked.reply.result.projection.authority, null);
  const actionable = await room.resume('replacement', replacement.memberId, replacement.cursor);
  assert.equal(f.host.evidence(scope, proposed.submissionId).status, 'applied');
  await assert.rejects(actionable.peer.request('acknowledge', { submissionId: proposed.submissionId, outcome: 'applied' }), code('forbidden'));
  await assert.rejects(admin.request('offer', { seatId: lease.seatId, memberId: replacement.memberId, expiresAtMs: 1200 }, scope), code('pending_effect'));
  f.dropFence(false);
  const { result: offer } = await admin.request('offer', { seatId: lease.seatId, memberId: replacement.memberId, expiresAtMs: 1200 }, scope);
  const claimed = await actionable.peer.request('claim', { offerId: offer.offerId });
  assert.equal(claimed.result.generation, lease.generation + 1);
  const same = { submissionId: proposed.submissionId, outcome: 'applied' };
  assert.deepEqual((await game.request('acknowledge', same, scope)).result, { ...proposed, status: 'applied' });
  await assert.rejects(game.request('acknowledge', { ...same, outcome: 'rejected' }, scope), code('conflict'));
  await assert.rejects(game.request('acknowledge', { submissionId: 'not issued', outcome: 'applied' }, scope), code('forbidden'));
  assert.deepEqual(f.read(scope).effects, [proposed.submissionId]);
  assert.equal((await actionable.peer.poll()).some(event => event.result.name === 'outcome'), false);
  await admin.request('close', {}, scope);
  f.outcome(scope, secondPending.submissionId, 'rejected');
  assert.equal((await game.request('acknowledge', { submissionId: secondPending.submissionId, outcome: 'rejected' }, scope)).result.status, 'rejected');
});

test('directed RPC catches up before the snapshot, but never replays revoked observations', async t => {
  const f = await author(t);
  const room = await f.room();
  let drop = false;
  const seen = [];
  const peer = await room.join('driver', { onEvent: event => seen.push(event), async fetch(url, opts) {
    const response = await fetch(url, opts);
    if (drop && url.pathname === '/events') { await response.text(); throw new Error('lost delivery'); }
    return response;
  } });
  const observer = await room.join('visitor');
  const lease = await room.claim('radar console', peer);
  await peer.request('observe', {});
  await observer.request('observe', {});
  const cursor = peer.cursor;
  const emit = contact => f.alerts.push({ roomId: room.scope.roomId,
    event: { memberId: peer.memberId, authority: lease, name: 'radar', value: { contact } } });
  emit('blue tram');
  await f.host.advance(room.scope);
  drop = true;
  await assert.rejects(peer.poll(), /lost delivery/);
  assert.deepEqual(peer.cursor, cursor);
  await peer.disconnect();
  await assert.rejects(room.resume('intruder', peer.memberId, cursor), code('forbidden'));
  await assert.rejects(room.resume('driver', peer.memberId, { ...cursor, sequence: 10_000 }), code('stale'));
  const resumed = await room.resume('driver', peer.memberId, cursor, { onEvent: event => seen.push(event) });
  assert.deepEqual(seen.map(message => message.result), [{ name: 'radar', value: { contact: 'blue tram' } }]);
  assert.ok(seen[0].epoch === resumed.reply.epoch && seen[0].sequence < resumed.reply.sequence);
  assert.equal((await observer.poll()).some(event => event.result.name === 'radar'), false);
  emit('future tram');
  await f.host.advance(room.scope);
  await room.creator.request('revoke', lease);
  const next = await room.resume('driver', peer.memberId, resumed.peer.cursor, { onEvent: event => seen.push(event) });
  assert.equal(next.reply.result.projection.private, null);
  await assert.rejects(resumed.peer.request('snapshot', {}), code('forbidden'));
  assert.equal(seen.length, 1);
  await next.peer.disconnect();
  f.time(1030);
  await assert.rejects(room.resume('driver', peer.memberId, next.peer.cursor), code('forbidden'));
});

test('a gap after an outcome receipt does not invoke later directed RPCs before catch-up', async t => {
  const f = await author(t);
  const room = await f.room();
  const received = [];
  const onEvent = event => received.push(event.result);
  let dropNextPoll = false;
  const driver = await room.join('driver', { onEvent, async fetch(url, opts) {
    const response = await fetch(url, opts);
    if (dropNextPoll && url.pathname === '/events') {
      dropNextPoll = false;
      await response.text();
      throw new Error('lost outcome delivery');
    }
    return response;
  } });
  const lease = await room.claim('controller', driver);
  const { result: { revision } } = await driver.request('observe', {});
  const { result: proposal } = await driver.request('action', { ...lease, revision, key: 'frozen clock', choice: signal });
  const lastConsumed = driver.cursor;
  f.outcome(room.scope, proposal.submissionId, 'applied');
  await f.host.acknowledge(room.scope, proposal.submissionId, 'applied');
  dropNextPoll = true;
  await assert.rejects(driver.poll(), /lost outcome delivery/);

  f.time(1001);
  const value = { submissionId: proposal.submissionId };
  f.alerts.push({ roomId: room.scope.roomId, event: {
    memberId: driver.memberId, authority: lease, name: 'intentRecorded', value,
  } });
  await f.host.advance(room.scope);
  assert.deepEqual(await driver.poll(), []);
  assert.deepEqual(driver.cursor, lastConsumed);
  assert.deepEqual(received, []);

  const { peer: resumed } = await room.resume('driver', driver.memberId, lastConsumed, { onEvent });
  assert.deepEqual(await resumed.poll(), []);
  assert.deepEqual(received, [
    { name: 'outcome', value: { ...proposal, status: 'applied' } },
    { name: 'intentRecorded', value },
  ]);
});

test('input uses server-issued ticks and clock windows, not frame numbers as authority', async t => {
  const f = await author(t);
  const room = await f.room();
  const driver = await room.join('driver');
  const lease = await room.claim('actuator', driver);
  const snapshot = await driver.request('snapshot', {});
  const frame = { ...lease, epoch: snapshot.epoch, sampleTick: snapshot.tick, frame: 0, value: { throttle: 2 } };
  await assert.rejects(driver.request('input', { ...frame, sampleTick: snapshot.tick + 1 }), code('stale'));
  await driver.request('input', frame);
  await assert.rejects(driver.request('input', frame), code('stale'));
  await driver.request('input', { ...frame, frame: 2, value: { throttle: 7 } });
  await assert.rejects(driver.request('input', { ...frame, frame: 1 }), code('stale'));
  await f.host.advance(room.scope);
  assert.equal((await driver.request('snapshot', {})).result.public.throttle, 7);
  f.time(1019);
  f.skew(1);
  await f.host.advance(room.scope);
  assert.equal((await driver.request('snapshot', {})).result.public.throttle, 0, 'expiry at game consumption is exclusive');
  f.time(1020);
  await assert.rejects(driver.request('input', { ...frame, frame: 3 }), code('expired'));
  f.skew(0);
  await driver.disconnect();
  const { peer, reply } = await room.resume('driver', driver.memberId, driver.cursor);
  await assert.rejects(peer.request('input', { ...frame, frame: 4, sampleTick: reply.tick }), code('stale'));
  await assert.rejects(peer.request('input', { ...frame, epoch: reply.epoch, sampleTick: snapshot.tick }), code('stale'));
  await peer.request('input', { ...frame, epoch: reply.epoch, sampleTick: reply.tick, frame: 0 });
  const before = await peer.request('snapshot', {});
  f.time(1100);
  await assert.rejects(peer.request('action', { ...lease, revision: before.result.revision, key: 'deadline', choice: signal }), code('expired'));
  assert.deepEqual(f.read(room.scope).effects, []);
});

test('one admission and one seat win concurrent claims; a consumed decision is not reopened', async t => {
  const f = await author(t);
  const room = await f.room();
  const admission = f.host.admit(room.scope, 'competitor', 1040);
  const peers = [f.client('participant', 'competitor'), f.client('participant', 'competitor')];
  const admissions = await Promise.allSettled(peers.map(peer => peer.request('join', { ...selection, admission }, room.scope)));
  const index = admissions.findIndex(outcome => outcome.status === 'fulfilled');
  assert.notEqual(index, -1);
  assert.equal(admissions[1 - index].reason.code, 'forbidden');
  const first = peers[index];
  const second = await room.join('second');
  const offer = async (peer, seatId) => (await room.creator.request('offer', { memberId: peer.memberId, seatId, expiresAtMs: 1040 })).result;
  const offers = await Promise.all([offer(first, 'shared'), offer(second, 'shared')]);
  const secondOffers = await Promise.all([offer(first, 'other'), offer(second, 'other')]);
  const claims = await Promise.allSettled([first, second].map((peer, i) => peer.request('claim', { offerId: offers[i].offerId })));
  assert.equal(claims.filter(outcome => outcome.status === 'fulfilled').length, 1);
  const winner = claims.findIndex(outcome => outcome.status === 'fulfilled');
  const holder = [first, second][winner];
  const lease = claims[winner].value.result;
  await assert.rejects(holder.request('claim', { offerId: secondOffers[winner].offerId }), code('unavailable'));
  const { revision } = (await holder.request('snapshot', {})).result;
  const payload = { ...lease, revision, choice: signal, key: 'original' };
  const { result } = await holder.request('action', payload);
  f.outcome(room.scope, result.submissionId, 'applied');
  await f.host.acknowledge(room.scope, result.submissionId, 'applied');
  const consumed = (await holder.request('snapshot', {})).result;
  assert.equal(consumed.revision, revision);
  assert.deepEqual(consumed.choices, []);
  await assert.rejects(holder.request('action', { ...payload, key: 'duplicate-move' }), code('already_acted'));
  f.time(1100);
  assert.equal((await holder.request('action', payload)).result.status, 'applied');
  assert.deepEqual(f.read(room.scope).effects, [result.submissionId]);
});

test('an acknowledgment during a held lookup wins once and a contradictory lookup is rejected', async t => {
  const f = await author(t);
  for (const status of ['unknown', 'applied', 'rejected']) {
    const room = await f.room();
    const peer = await room.join('holder');
    const lease = await room.claim('left', peer);
    const { revision } = (await peer.request('snapshot', {})).result;
    const { result: { submissionId } } = await peer.request('action', { ...lease, revision, choice: signal, key: status });
    const held = f.holdExchange('lookup');
    const pending = f.host.reconcile(room.scope, submissionId);
    await held.dispatched;
    f.outcome(room.scope, submissionId, 'applied');
    await f.host.acknowledge(room.scope, submissionId, 'applied');
    held.reply({ status });
    if (status === 'rejected') await assert.rejects(pending, code('conflict'));
    else assert.deepEqual(await pending, { submissionId, status: 'applied' });
    assert.equal(f.host.evidence(room.scope, submissionId).status, 'applied');
    assert.equal((await peer.poll()).filter(event => event.result.name === 'outcome').length, 1);
  }
});

test('lookup miss stays unresolved even after a durable restore and confirmed generation fence', async t => {
  const f = await author(t);
  const room = await f.room();
  const original = await room.join('original');
  const successor = await room.join('successor');
  const lease = await room.claim('uncertain', original);
  const { revision } = (await original.request('snapshot', {})).result;
  f.missDispatch(true);
  const action = { ...lease, revision, choice: signal, key: 'maybe dispatched' };
  const { result } = await original.request('action', action);
  assert.equal(result.status, 'proposed');
  assert.deepEqual(f.read(room.scope).actions, {});
  f.missDispatch(false);
  await f.restart(room.scope);
  assert.deepEqual(await f.host.reconcile(room.scope, result.submissionId), result);
  const { peer } = await room.resume('original', original.memberId, original.cursor);
  assert.deepEqual((await peer.request('action', action)).result, result);
  await assert.rejects(peer.request('action', { ...action, key: 'never replay' }), code('pending_effect'));
  assert.deepEqual((await peer.request('revoke', lease)).result, { status: 'draining' });
  assert.deepEqual(f.read(room.scope).fences, { uncertain: lease.generation });
  const creator = f.client('host', 'creator', project, room.scope);
  await assert.rejects(creator.request('offer', { seatId: lease.seatId, memberId: successor.memberId, expiresAtMs: 1200 }, room.scope), code('pending_effect'));
  f.time(1100);
  await f.host.advance(room.scope);
  assert.equal(f.read(room.scope).turn, 2);
  assert.deepEqual(f.read(room.scope).actions, {});
});

test('an unanswered submit cannot hold the clock, revocation, or shutdown; a stale reply cannot settle it', { timeout: 5000 }, async t => {
  const f = await author(t, { exchangeTimeoutMs: 150 });
  const room = await f.room();
  const old = await room.join('original');
  const successor = await room.join('replacement');
  const watcher = await room.join('watcher');
  const lease = await room.claim('transfer', old);
  const before = await old.request('observe', {});
  const held = f.holdExchange('submit');
  const action = { ...lease, revision: before.result.revision, choice: signal, key: 'stalled receipt' };
  const receipt = old.request('action', action);
  const { request, cancellation } = await held.dispatched;
  assert.equal(cancellation.aborted, false);
  const submissionId = request.data.submissionId;

  f.time(1100);
  const advance = f.host.advance(room.scope);
  const revoke = room.creator.request('revoke', lease);
  assert.deepEqual((await receipt).result, { submissionId, status: 'proposed' });
  assert.equal(cancellation.aborted, true);
  await advance;
  assert.deepEqual((await revoke).result, { status: 'draining' });
  assert.equal((await watcher.request('snapshot', {})).result.public.turns, 1);
  await assert.rejects(old.request('action', action), code('revoked'));
  await assert.rejects(room.creator.request('offer', { seatId: lease.seatId, memberId: successor.memberId, expiresAtMs: 1130 }), code('pending_effect'));

  // Reopen while the old adapter is still completing the unanswered delivery.
  const scope = room.scope;
  await f.restart(scope);
  const { peer: resumed, reply: fresh } = await room.resume('original', old.memberId, old.cursor);
  assert.equal(fresh.result.projection.private, null);
  assert.deepEqual(await resumed.poll(), []);
  assert.equal(f.host.evidence(scope, submissionId).status, 'proposed');

  // An orphaned response is not an authoritative game journal lookup.
  held.reply({ status: 'rejected' });
  assert.deepEqual(await f.host.reconcile(scope, submissionId), { submissionId, status: 'proposed' });
  f.outcome(scope, submissionId, 'rejected');
  assert.deepEqual(await f.host.reconcile(scope, submissionId), { submissionId, status: 'rejected' });

  const admin = f.client('host', 'creator', project, scope);
  const { peer: replacement } = await room.resume('replacement', successor.memberId, successor.cursor);
  const { result: offer } = await admin.request('offer', { seatId: lease.seatId, memberId: successor.memberId, expiresAtMs: 1130 }, scope);
  assert.equal((await replacement.request('claim', { offerId: offer.offerId })).result.generation, lease.generation + 1);
  assert.deepEqual(await f.host.acknowledge(scope, submissionId, 'rejected'), { submissionId, status: 'rejected' });
  assert.equal((await replacement.poll()).some(event => event.result.name === 'outcome'), false);
  assert.equal(Object.keys(f.read(scope).actions).length, 1);
  assert.deepEqual(f.read(scope).effects, []);
});

test('a nonreturning restore lookup reserves only that seat until a later conclusive lookup', { timeout: 5000 }, async t => {
  const f = await author(t, { exchangeTimeoutMs: 150 });
  const room = await f.room();
  const old = await room.join('old');
  const other = await room.join('other');
  const lease = await room.claim('reserved', old);
  const otherLease = await room.claim('available', other);
  const { revision } = (await old.request('snapshot', {})).result;
  const choice = { ...lease, revision, choice: signal, key: 'restart lookup' };
  const { result: prior } = await old.request('action', choice);
  const lookup = f.holdExchange('lookup');
  const restart = f.restart(room.scope);
  const { request, cancellation } = await lookup.dispatched;
  assert.equal(request.data.submissionId, prior.submissionId);
  await restart;
  assert.equal(cancellation.aborted, true);

  const { peer: restored } = await room.resume('old', old.memberId, old.cursor);
  const { peer: unaffected } = await room.resume('other', other.memberId, other.cursor);
  assert.deepEqual((await restored.request('action', choice)).result, prior);
  await assert.rejects(restored.request('action', { ...choice, key: 'would dispatch again' }), code('pending_effect'));
  f.outcome(room.scope, prior.submissionId, 'applied');
  f.time(1100);
  await f.host.advance(room.scope);
  const { result: snapshot } = await unaffected.request('snapshot', {});
  assert.equal(snapshot.public.turns, 1);
  assert.equal(snapshot.private.clearance, 'private available');
  const { result: independent } = await unaffected.request('action', { ...otherLease, revision: snapshot.revision, choice: signal, key: 'independent' });
  assert.equal(independent.status, 'proposed');
  assert.equal((await f.host.reconcile(room.scope, prior.submissionId)).status, 'applied');
  assert.deepEqual(f.read(room.scope).effects, [prior.submissionId]);
});

test('reconciliation preserves a definitive rejection even without a game submission record', async t => {
  const f = await author(t);
  const room = await f.room();
  const peer = await room.join('controller');
  const lease = await room.claim('available', peer);
  const { result: { revision } } = await peer.request('snapshot', {});
  f.rejectSubmit(true);
  const action = { ...lease, revision, key: 'definitive pre-dispatch refusal', choice: signal };
  const { result } = await peer.request('action', action);
  assert.equal(result.status, 'rejected');
  assert.deepEqual(f.read(room.scope).actions, {});
  await f.restart(room.scope);
  assert.deepEqual(await f.host.reconcile(room.scope, result.submissionId), result);
  const { peer: resumed } = await room.resume('controller', peer.memberId, peer.cursor);
  assert.deepEqual((await resumed.request('action', action)).result, result);
  assert.deepEqual(f.read(room.scope).effects, []);
});

test('a game checkpoint with an unanswered receipt does not displace the last published cut', { timeout: 5000 }, async t => {
  const f = await author(t, { exchangeTimeoutMs: 150 });
  const room = await f.room();
  const prior = await f.host.checkpoint(room.scope);
  f.time(1001);
  const hold = f.holdExchange('checkpoint');
  const cut = assert.rejects(f.host.checkpoint(room.scope), code('unavailable'));
  const { result: unpublished, cancellation } = await hold.dispatched;
  assert.notEqual(unpublished.checkpointId, prior.checkpointId);
  await cut;
  assert.equal(cancellation.aborted, true);
  await f.restart(room.scope);
  assert.deepEqual(f.restoreCuts, [prior]);
  hold.reply();
  const next = await f.host.checkpoint(room.scope);
  assert.ok(next.tick > unpublished.tick);
});

test('closed rooms retry a failed fence on a second close and from the timer without simulating', { timeout: 5000 }, async t => {
  for (const auto of [false, true]) {
    await t.test(auto ? 'periodic cleanup' : 'repeated close', async sub => {
      const f = await author(sub, { tickMs: auto ? 15 : 0 });
      const room = await f.room();
      const peer = await room.join('controller');
      const lease = await room.claim('must fence', peer);
      f.dropFence(true);
      await room.creator.request('close', {});
      assert.deepEqual(f.read(room.scope).fences, {});
      await assert.rejects(peer.request('snapshot', {}), code('closed'));

      const tickAtClose = f.read(room.scope).tick;
      const reached = f.whenFenceCommits();
      f.dropFence(false);
      f.time(2000);
      if (!auto) await room.creator.request('close', {});
      assert.deepEqual(await reached, lease);
      assert.equal(f.read(room.scope).tick, tickAtClose);
      assert.equal(f.read(room.scope).turn, 1);
    });
  }
});
