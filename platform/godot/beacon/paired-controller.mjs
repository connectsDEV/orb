import assert from 'node:assert/strict';
import { authorityValid, authorityEqual, fields, id, int, outcomeValid, replyValid, requestValid, schemaCheck, scopeEqual, statusValid } from '../../room/protocol.mjs';
import { beacon, beaconDefinition } from '../../room/beacon/definition.mjs';
import { directedEvent } from './paired-evidence.mjs';

const principal = holder => holder.split(':')[0];
const result = reply => reply.error ?? reply.result;
const actionFields = ['seatId', 'generation', 'revision', 'choice'];
const isEvent = kind => kind === 'projection' || kind === 'offer' || directedEvent(kind);
export const projectionOf = ({ kind, envelope }) => {
  if (envelope.error) return;
  if (kind === 'projection') return envelope.result.value ?? null;
  if (kind === 'join' || kind === 'resume') return envelope.result.projection ?? null;
  if (kind === 'snapshot' || kind === 'observe') return envelope.result ?? null;
};

const { schemas } = beaconDefinition();
const publicBoard = schemaCheck(schemas.public);
const privateBoard = schemaCheck(schemas.private);
const choice = schemaCheck(schemas.choice);
const recorded = schemaCheck(schemas.events.intentRecorded);
const offerValid = offer => fields(offer, ['offerId', 'seatId', 'expiresAtMs']) && id(offer.offerId) &&
  ['L', 'R'].includes(offer.seatId) && int(offer.expiresAtMs);
const outcome = (value, valid) => fields(value, ['submissionId', 'status']) && id(value.submissionId) && valid(value.status);

function checkPayload(frame) {
  const { kind, envelope } = frame;
  if (envelope.error) {
    assert(kind === 'action', 'unexpected refused response');
    return;
  }
  const value = envelope.result;
  if (isEvent(kind)) {
    assert(fields(value, ['name', 'value']) && value.name === kind, 'invalid captured event kind');
    if (kind === 'offer') assert(offerValid(value.value), 'invalid captured offer');
    if (kind === 'outcome') assert(outcome(value.value, outcomeValid), 'invalid captured outcome');
    if (kind === 'intentRecorded') assert(recorded(value.value), 'invalid captured intent');
  } else if (kind === 'join' || kind === 'resume') {
    assert(fields(value, ['gameId', 'definitionVersion', 'memberId', 'projection', 'offers']) &&
      Array.isArray(value.offers) && value.offers.every(offerValid), 'invalid membership response');
  } else if (kind === 'action') assert(outcome(value, statusValid), 'invalid captured action');
  else if (kind === 'claim') assert(authorityValid(value), 'invalid captured claim');
  const view = projectionOf(frame);
  if (view !== undefined) {
    assert(fields(view, ['public', 'private', 'choices', 'revision', 'deadlineMs', 'authority']) &&
      publicBoard(view.public) && privateBoard(view.private) && Array.isArray(view.choices) &&
      view.choices.every(choice) && int(view.revision) && (view.deadlineMs === null || int(view.deadlineMs)) &&
      (view.authority === null
        ? view.private === null && !view.choices.length && view.revision === 0 && view.deadlineMs === null
        : authorityValid(view.authority) && view.private !== null),
      'invalid participant projection');
  }
  return view;
}

async function operator(work) {
  try { return result(await work()); }
  catch (error) { if (error.reply) return result(error.reply); throw error; }
}

/** Run only the pinned main trace in a room already opened in the controlled profile.
 * Each participant port has a trusted { target, source, exchange } handshake. exchange
 * receives { name, op, at, scope, data?, access?, fixtureKey?, replay?, sampleSurface? }.
 * Return newly received public `frames: [{kind, envelope}]` in delivery order, with
 * `replyId` identifying the command's actual reply and `request` its public action
 * request when applicable. Join/resume access is private and not evidence.
 * `poll` drains frames; `interrupt` waits for attachment loss. For `sample` a UI
 * adapter waits for any client-managed projection deliveries, then reads only the
 * actual foreground UI. It returns `surface: {messageId, visibility, board, authority}`,
 * tied to the last public projection it rendered, including when that view is static.
 * No snapshot request is staged for a UI sample. Reference ports have no surface.
 * Return original wire records separately from fixture-time observations.
 * This module starts no clients/processes and returns no paired verdict. */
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
  const streams = () => Object.fromEntries(names.map(name => [name, []]));
  const clients = streams();
  const wire = streams();
  const observations = streams();
  const peers = new Map(names.map(name => [name, {
    offers: new Map(), keys: new Map(), member: null, authority: null, attached: false,
  }]));
  const bindings = new Map();
  const revisions = new Map();
  const attempts = new Map();
  const messageIds = new Set();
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

  function directed(name, kind, value, time) {
    const attempt = bySubmission.get(value.submissionId);
    assert(attempt?.name === name, 'misdirected Beacon event');
    assert(attempt.applied && time >= attempt.appliedAt, 'event before an applied outcome');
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
  }

  function record(name, { kind, envelope }, epoch, primary) {
    const peer = peers.get(name);
    replyValid(envelope);
    assert(scopeEqual(envelope.scope, scope), 'participant returned a different room');
    assert(int(epoch, 1) && envelope.epoch === epoch && (peer.last?.epoch !== epoch ||
      envelope.sequence > peer.last.sequence), 'stale participant cursor');
    const time = envelope.serverTimeMs - startMs;
    assert(int(time) && time <= at && time >= (peer.last?.at ?? 0), 'invalid participant clock sample');
    assert(!messageIds.has(envelope.messageId), 'reused participant envelope');
    messageIds.add(envelope.messageId);
    const frame = { at: time, kind, source: sources[name], envelope };
    const projection = checkPayload(frame);
    // Only a successful claim or an operator revocation changes the lease.
    // A projection (including an unsampled push) cannot grant itself a seat.
    if (primary && kind === 'claim') peer.authority = { ...envelope.result };
    if (projection !== undefined) {
      assert(authorityEqual(peer.authority, projection.authority), 'projection does not belong to this recipient');
      if (peer.authority) {
        const { seatId, generation } = peer.authority;
        assert(projection.public[seatId] === `${name}:${generation}`, 'projection attributes the seat to another holder');
        const intent = projection.private.intent;
        if (intent) {
          const attempt = bySubmission.get(intent.submissionId);
          assert(attempt?.binding === `${name}:${generation}` && attempt.seatId === seatId &&
            attempt.turn === projection.public.turn && attempt.choice === intent.choice, 'foreign private intent');
        }
      }
    }
    if (isEvent(kind)) {
      if (kind === 'offer') peer.offers.set(envelope.result.value.offerId, envelope.result.value);
      else if (directedEvent(kind)) {
        directed(name, kind, envelope.result.value, time);
        clients[name].push(frame);
      }
    } else {
      assert(primary || kind === 'snapshot' || kind === 'observe', 'unexpected participant command reply');
      if (!envelope.error && kind === 'observe') peer.observing = true;
      if (primary && (kind === 'join' || kind === 'resume')) clients[name].push(frame);
    }
    if (projection !== undefined) peer.projection = frame;
    peer.last = { at: time, epoch, sequence: envelope.sequence };
    wire[name].push(frame);
    return frame;
  }

  async function exchange(name, op, options) {
    const peer = peers.get(name);
    const port = portsByName.get(name);
    const { frames = [], replyId, request, surface } = await checked(() => port.exchange({ name, op, at, scope, ...options }));
    const attaching = op === 'join' || op === 'resume';
    const command = !['poll', 'sample', 'disconnect', 'interrupt'].includes(op);
    const envelope = command && frames.find(frame => frame.envelope.messageId === replyId && frame.kind === op)?.envelope;
    const epoch = attaching ? envelope?.epoch : peer.epoch;
    if (command) assert(envelope?.serverTimeMs === startMs + at, 'missing current command reply');
    else assert(replyId === undefined, 'unexpected command reply ID');
    if (attaching) {
      assert(int(epoch, 1) && epoch > (peer.epoch ?? 0), 'stale attachment epoch');
      peer.projection = undefined;
      peer.observing = false;
    }
    let primary;
    for (const item of frames) {
      const frame = record(name, item, epoch, item.envelope === envelope);
      if (item.envelope === envelope) primary = frame;
    }
    if (op === 'sample') return surface;
    if (!command) return;
    if (op === 'action') {
      const { data, fixtureKey, replay } = options;
      requestValid(request);
      assert(request.op === 'action' && scopeEqual(request.scope, scope), 'wrong public action request');
      const actual = request.data;
      const { key } = actual;
      assert(actionFields.every(field => actual[field] === data[field]), 'public action input differs from staged input');
      if (replay) assert(key === data.key, 'action replay changed key');
      else {
        const binding = `${actual.seatId}:${actual.generation}`;
        const used = peer.keys.get(binding) ?? new Set();
        assert(!used.has(key), 'unrelated actions reused a binding key');
        used.add(key);
        peer.keys.set(binding, used);
      }
      primary.action = { key: fixtureKey, choice: actual.choice, seatId: actual.seatId, generation: actual.generation };
      clients[name].push(primary);
      return { value: result(envelope), wireKey: key };
    }
    assert(!envelope.error, `${op} refused`);
    if (attaching) peer.epoch = epoch;
    return primary;
  }

  async function attach(name, op) {
    const peer = peers.get(name);
    const access = await checked(() => room.invite(name, portsByName.get(name).target));
    const { envelope: { result: reply } } = await exchange(name, op, { access });
    assert(id(reply.memberId) && reply.gameId === beacon.gameId && reply.definitionVersion === beacon.definitionVersion);
    if (op === 'join') {
      assert(![...peers.values()].some(candidate => candidate.member === reply.memberId), 'reused membership');
      assert.equal(reply.projection.authority, null);
      peer.member = reply.memberId;
    } else assert.equal(reply.memberId, peer.member, 'resume changed membership');
    peer.attached = true;
    return reply.projection;
  }

  async function detach(name, op) {
    await exchange(name, op);
    const peer = peers.get(name);
    peer.attached = false;
    peer.projection = undefined;
    peer.offers.clear();
    peer.offer = undefined;
  }

  async function poll() {
    for (const [name, peer] of peers) if (peer.attached) await exchange(name, 'poll');
  }

  async function offer(seatId, name) {
    const value = await checked(() => operator(() => room.offer(name, seatId)));
    if (typeof value === 'string') return value;
    assert.equal(value.seatId, seatId);
    assert.equal(value.expiresAtMs, startMs + (Math.floor(at / pin.turnMs) + 1) * pin.turnMs, 'offer did not expire at the turn boundary');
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
    const { envelope: { result: authority } } = await exchange(name, 'claim', { data: { offerId } });
    peer.offers.delete(offerId);
    peer.offer = undefined;
    assert.equal(authority.seatId, seatId);
    const binding = holder(name, authority);
    bindings.set(binding, authority);
    const view = await projectionSample(name);
    assert(authorityEqual(view.authority, authority), 'claimed authority missing from participant view');
    revisions.set(binding, view.revision);
    return binding;
  }

  async function projectionSample(name, kind) {
    const peer = peers.get(name);
    assert(peer.attached, 'detached participant cannot be observed');
    const reference = portsByName.get(name).target === 'reference';
    let surface, frame;
    if (reference) {
      frame = await exchange(name, 'snapshot', { data: {} });
      if (kind) clients[name].push(frame);
    } else {
      const visible = await exchange(name, 'sample', { sampleSurface: true });
      frame = peer.projection;
      assert(frame && frame.envelope.epoch === peer.epoch, 'no projection for the active attachment');
      assert(fields(visible, ['messageId', 'visibility', 'board', 'authority']) && visible.visibility === 'foreground',
        'missing foreground participant surface');
      assert(visible.messageId === frame.envelope.messageId, 'stale or superseded participant surface');
      const { messageId, ...sample } = visible;
      surface = sample;
    }
    const view = projectionOf(frame);
    if (surface) {
      const { resolvedTurn, ...board } = view.public;
      assert.deepEqual(surface.board, board, 'visible board differs from public projection');
      assert(surface.authority === null || authorityValid(surface.authority), 'invalid visible authority');
      assert(authorityEqual(surface.authority, view.authority), 'visible authority differs from public projection');
    }
    if (kind) observations[name].push({
      at, kind, source: sources[name], messageId: frame.envelope.messageId, ...(surface && { surface }),
    });
    return view;
  }

  function checkAuthority(name, view, current) {
    const seat = ['L', 'R'].find(side => principal(current[side]) === name);
    const binding = seat && current[seat];
    const expected = binding ? bindings.get(binding) : null;
    assert(expected !== undefined && authorityEqual(view.authority, expected), 'participant board authority differs');
    if (binding) revisions.set(binding, view.revision);
    else assert(view.private === null && view.choices.length === 0, 'spectator received private seat data');
  }

  async function boardSnapshots() {
    let current;
    for (const name of names) {
      const view = await projectionSample(name, 'board');
      if (current) assert.deepEqual(view.public, current, 'participant boards disagree');
      else current = view.public;
      checkAuthority(name, view, current);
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
      const attempt = { id: value.submissionId, key: fixtureKey, name, binding, seatId: authority.seatId,
        turn: board.turn, revision, wireKey, choice };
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
    if (!peers.get(name).observing) await exchange(name, 'observe', { data: {} });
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
        if (attempt.applied) attempt.appliedAt ??= at;
        if (receipt.status === 'rejected' && board[attempt.seatId] === 'draining') {
          board = { ...board, [attempt.seatId]: 'vacant' };
        }
        observed = [a, receipt.status];
        break;
      }
      case 'inspect': {
        const view = await projectionSample(a, 'inspect');
        assert.deepEqual(view.public, board, 'inspection is not of the current board');
        checkAuthority(a, view, board);
        const intent = view.private?.intent;
        const attempt = intent && bySubmission.get(intent.submissionId);
        if (intent) assert(attempt?.name === a && attempt.applied, 'inspection showed another participant or unacknowledged intent');
        const key = attempt?.key ?? null;
        observed = [a, key, intent?.choice ?? null, intent?.status ?? null];
        break;
      }
      case 'resolve': {
        board = await boardSnapshots();
        observed = [board.resolvedTurn, board.position, board.L, board.R, board.winner];
        break;
      }
      case 'revoke': {
        const binding = bindings.get(a);
        const { result: { status } } = await checked(() => room.revoke(binding));
        const peer = peers.get(principal(a));
        assert(authorityEqual(peer.authority, binding), 'operator revoked a different binding');
        peer.authority = null;
        board = { ...board, [binding.seatId]: status };
        observed = [a, status];
        break;
      }
      case 'offer': observed = [a, b, await offer(a, b)]; break;
      case 'claim': {
        const binding = await claim(a, b);
        board = { ...board, [b]: binding };
        observed = [a, b, binding];
        break;
      }
      case 'commit':
        assert.equal(await commit(attempts.get(a), true), 'applied');
        observed = [a];
        break;
      case 'restart':
        await checked(() => room.restart(at));
        for (const name of names) await detach(name, 'interrupt');
        observed = [];
        break;
      case 'disconnect':
        await detach(a, 'disconnect');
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
  return { fixture: pin.fixture, scope, startMs, sources, targets, clients, wire, observations, steps, committed, effects, deliveries };
}
