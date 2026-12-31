import assert from 'node:assert/strict';
import { authorityValid, fields, id, replyValid, scopeEqual } from '../../room/protocol.mjs';
import { beacon } from '../../room/beacon/definition.mjs';
import { directedEvent } from './paired-evidence.mjs';

const principal = holder => holder.split(':')[0];
const result = reply => reply.error ?? reply.result;
async function operator(work) {
  try { return result(await work()); }
  catch (error) { if (error.reply) return result(error.reply); throw error; }
}

/** Run only the pinned main trace in a room already opened in the controlled profile.
 * Each participant port has a trusted { target, source, exchange } handshake. exchange
 * receives { name, op, at, scope, data?, access?, fixtureKey?, replay?, sampleSurface? }. It delivers
 * the operation on the assigned public client and returns { envelope?, events?,
 * request?, surface? }. For action, request is the actual public action envelope;
 * its first key can be opaque, but repeats must reuse it unchanged. For join/resume,
 * access is private and must not be retained in evidence. Poll drains public events
 * (including offer delivery); 'interrupt' waits for loss of the old attachment.
 * Surface is optional, independently sampled, and used only on board snapshots.
 * A reference port cannot stand in for an observed UI. This module starts no clients
 * or processes and neither asserts operation authority nor returns a paired verdict. */
export async function runPairedBeacon(pin, room, ports, { signal } = {}) {
  assert.equal(room.profile, 'controlled');
  const { scope, startMs } = room;
  const names = [principal(pin.initial.L), principal(pin.initial.R), ...pin.watchers];
  const portsByName = new Map(names.map(name => [name, ports[name]]));
  const sources = Object.fromEntries(names.map(name => [name, portsByName.get(name)?.source]));
  assert(Object.values(sources).every(id) && new Set(Object.values(sources)).size === names.length, 'distinct participant sources required');
  for (const port of portsByName.values()) {
    assert(['reference', 'browser', 'desktop', 'web'].includes(port.target) && typeof port.exchange === 'function', 'invalid participant port');
  }
  const clients = Object.fromEntries(names.map(name => [name, []]));
  const peers = new Map(names.map(name => [name, { offers: new Map(), member: null, attached: false }]));
  const bindings = new Map();
  const revisions = new Map();
  const attempts = new Map();
  const keys = new Set();
  const bySubmission = new Map();
  const deliveries = Object.fromEntries(names.map(name => [name, { rpc: 0, outcomes: 0 }]));
  const delivered = new Map();
  let at = 0, board;

  async function checked(work) {
    signal?.throwIfAborted();
    const value = await work();
    signal?.throwIfAborted();
    return value;
  }

  function verify(envelope) {
    replyValid(envelope);
    assert(scopeEqual(envelope.scope, scope), 'participant returned a different room');
    assert.equal(envelope.serverTimeMs, startMs + at, 'participant returned a different clock sample');
  }

  function frame(name, kind, envelope, extra) {
    clients[name].push({ at, kind, source: sources[name], envelope, ...extra });
  }

  async function exchange(name, op, options, recordSnapshot = false, recordSurface = false) {
    const peer = peers.get(name);
    const port = portsByName.get(name);
    const { envelope, events, request, surface } = await checked(() => port.exchange({
      name, op, at, scope, ...options, ...(recordSurface && port.target !== 'reference' && { sampleSurface: true }),
    }));
    for (const event of events ?? []) {
      verify(event);
      const { name: kind, value } = event.result;
      if (kind === 'offer') peer.offers.set(value.offerId, value);
      else if (directedEvent(kind)) {
        const attempt = bySubmission.get(value.submissionId);
        assert(attempt?.name === name, 'misdirected Beacon event');
        assert.equal(attempt.applied, true, 'event before an applied outcome');
        const events = delivered.get(value.submissionId) ?? new Set();
        assert(!events.has(kind), 'duplicate directed event');
        events.add(kind);
        delivered.set(value.submissionId, events);
        if (kind === 'outcome') {
          assert.equal(value.status, 'applied');
          deliveries[name].outcomes++;
        } else {
          assert.deepEqual([value.seatId, value.turn], [attempt.seatId, attempt.turn]);
          deliveries[name].rpc++;
        }
        frame(name, kind, event);
      }
    }
    if (['poll', 'disconnect', 'interrupt'].includes(op)) return;
    verify(envelope);
    if (op === 'action') {
      const { data, fixtureKey, replay } = options;
      const actionFields = ['seatId', 'generation', 'revision', 'choice'];
      assert(request?.op === 'action' && scopeEqual(request.scope, scope) &&
        fields(request.data, ['key', ...actionFields]) && id(request.data.key), 'missing public action request');
      const actual = request.data;
      const { key } = actual;
      assert(actionFields.every(field => actual[field] === data[field]), 'public action input differs from staged input');
      if (replay) assert(key === data.key, 'action replay changed key');
      else {
        assert(!keys.has(key), 'unrelated actions reused a key');
        keys.add(key);
      }
      frame(name, op, envelope, { action: { key: fixtureKey, choice: actual.choice, seatId: actual.seatId, generation: actual.generation } });
      return { value: result(envelope), wireKey: key };
    }
    assert(!envelope.error, `${op} refused`);
    if (op === 'join' || op === 'resume' || recordSnapshot) {
      frame(name, op, envelope, recordSurface && port.target !== 'reference' && surface ? { surface } : undefined);
    }
    return envelope.result;
  }

  async function attach(name, op) {
    const peer = peers.get(name);
    const access = await checked(() => room.invite(name, portsByName.get(name).target));
    const reply = await exchange(name, op, { access });
    assert(id(reply.memberId) && reply.gameId === beacon.gameId && reply.definitionVersion === beacon.definitionVersion);
    if (op === 'join') {
      assert(![...peers.values()].some(candidate => candidate.member === reply.memberId), 'reused membership');
      assert.equal(reply.projection.authority, null);
      peer.member = reply.memberId;
    } else assert.equal(reply.memberId, peer.member, 'resume changed membership');
    peer.attached = true;
    return reply.projection;
  }

  async function poll() {
    for (const [name, peer] of peers) if (peer.attached) await exchange(name, 'poll');
  }

  async function offer(seatId, name) {
    const value = await checked(() => operator(() => room.offer(name, seatId)));
    if (typeof value === 'string') return value;
    assert.equal(value.seatId, seatId);
    await exchange(name, 'poll');
    const peer = peers.get(name);
    assert.deepEqual(peer.offers.get(value.offerId), value, 'offer did not reach the intended participant');
    peer.offer = value;
    return 'offered';
  }

  function holder(name, authority) {
    assert(authority === null || authorityValid(authority), 'invalid seat authority');
    return authority === null ? 'spectator' : `${name}:${authority.generation}`;
  }

  async function claim(name, seatId) {
    const peer = peers.get(name);
    const { offerId } = peer.offer;
    const authority = await exchange(name, 'claim', { data: { offerId } });
    peer.offers.delete(offerId);
    peer.offer = undefined;
    assert.equal(authority.seatId, seatId);
    const binding = holder(name, authority);
    bindings.set(binding, authority);
    const view = await exchange(name, 'snapshot', { data: {} });
    assert.deepEqual(view.authority, authority, 'claimed authority missing from participant view');
    revisions.set(binding, view.revision);
    return binding;
  }

  async function snapshot(name, observeSurface = false) {
    return exchange(name, 'snapshot', { data: {} }, true, observeSurface);
  }

  async function boardSnapshots() {
    let current;
    for (const name of names) {
      const view = await snapshot(name, true);
      if (current) assert.deepEqual(view.public, current, 'participant boards disagree');
      else current = view.public;
      const expected = ['L', 'R'].find(seat => principal(current[seat]) === name);
      assert.deepEqual(view.authority, expected ? bindings.get(current[expected]) : null, 'participant board authority differs');
      if (expected) revisions.set(current[expected], view.revision);
    }
    return current;
  }

  async function action(binding, fixtureKey, choice) {
    const name = principal(binding);
    const prior = attempts.get(fixtureKey);
    const authority = bindings.get(binding);
    assert(authority, 'unknown seat binding');
    const revision = prior?.revision ?? revisions.get(binding);
    const { value, wireKey } = await exchange(name, 'action', {
      data: { ...authority, revision, key: prior?.wireKey ?? fixtureKey, choice }, fixtureKey, replay: !!prior,
    });
    if (typeof value === 'string') return value;
    assert(id(value.submissionId), 'missing submission ID');
    if (prior) assert.equal(value.submissionId, prior.id, 'action replay changed submission');
    else {
      assert(!bySubmission.has(value.submissionId), 'unrelated actions reused a submission');
      const attempt = { id: value.submissionId, key: fixtureKey, name, binding, seatId: authority.seatId, turn: board.turn, revision, wireKey };
      attempts.set(fixtureKey, attempt);
      bySubmission.set(attempt.id, attempt);
    }
    return value.status;
  }

  async function commit(attempt, checkpoint = false) {
    if (attempt.committed !== undefined) return attempt.committed;
    attempt.committed = await checked(() => room.commit(attempt.id, { checkpoint }));
    return attempt.committed;
  }

  for (const name of names) {
    await attach(name, 'join');
    await exchange(name, 'observe', { data: {} });
  }
  for (const seat of ['L', 'R']) {
    const name = principal(pin.initial[seat]);
    assert.equal(await offer(seat, name), 'offered');
    assert.equal(await claim(name, seat), pin.initial[seat]);
  }
  await poll();
  board = await boardSnapshots();
  assert.deepEqual(board, { ...pin.initial, resolvedTurn: 0 });

  const steps = [];
  for (const expected of pin.steps) {
    const [time, op, a, b, c] = expected;
    at = time;
    if (op !== 'restart') await checked(() => room.advanceTo(at));
    let observed;
    switch (op) {
      case 'action': observed = [a, b, c, await action(a, b, c)]; break;
      case 'acknowledge': {
        const attempt = attempts.get(a);
        const committed = await commit(attempt);
        const reply = await checked(() => room.acknowledge(attempt.id));
        const receipt = reply.result ?? reply;
        assert.equal(receipt.submissionId, attempt.id);
        assert.equal(receipt.status, committed);
        attempt.applied = receipt.status === 'applied';
        observed = [a, receipt.status];
        break;
      }
      case 'inspect': {
        const intent = (await snapshot(a)).private?.intent;
        const key = intent ? bySubmission.get(intent.submissionId)?.key : null;
        observed = [a, key, intent?.choice ?? null, intent?.status ?? null];
        break;
      }
      case 'resolve': {
        board = await boardSnapshots();
        observed = [board.resolvedTurn, board.position, board.L, board.R, board.winner];
        break;
      }
      case 'revoke': observed = [a, (await checked(() => room.revoke(bindings.get(a)))).result.status]; break;
      case 'offer': observed = [a, b, await offer(a, b)]; break;
      case 'claim': observed = [a, b, await claim(a, b)]; break;
      case 'commit':
        assert.equal(await commit(attempts.get(a), true), 'applied');
        observed = [a];
        break;
      case 'restart':
        await checked(() => room.restart(at));
        for (const [name, peer] of peers) {
          await exchange(name, 'interrupt');
          peer.attached = false;
          peer.offers.clear();
          peer.offer = undefined;
        }
        observed = [];
        break;
      case 'disconnect':
        await exchange(a, 'disconnect');
        peers.get(a).attached = false;
        observed = [a];
        break;
      case 'resume': observed = [a, holder(a, (await attach(a, 'resume')).authority)]; break;
      default: assert.fail('unknown Beacon main operation');
    }
    const row = [at, op, ...observed];
    assert.deepEqual(row, expected, `Beacon main step differs at ${at} (${op})`);
    steps.push(row);
    await poll();
  }

  const committed = await checked(() => room.effects());
  const effects = committed.map(([submissionId, binding]) => {
    const attempt = bySubmission.get(submissionId);
    assert(attempt?.binding === binding && attempt.applied, 'committed effect differs from acknowledged binding');
    assert.equal(delivered.get(submissionId)?.size, 2, 'committed effect missing a directed delivery');
    return [attempt.key, binding];
  });
  assert.deepEqual(effects, pin.effects, 'Beacon main effects differ');
  const targets = Object.fromEntries(names.map(name => [name, portsByName.get(name).target]));
  return { fixture: pin.fixture, scope, startMs, sources, targets, clients, steps, committed, effects, deliveries };
}
