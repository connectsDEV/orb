import { hash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';

const payloads = new Map([
  ['create', ['name', 'visibility', 'attempt']], ['match', ['name', 'optIn', 'attempt']], ['join', ['name', 'code', 'attempt']],
  ['invite', ['role']], ['ready', ['ready']], ['start', []],
  ['disconnect', []], ['resume', []], ['leave', []], ['kick', ['memberId']], ['promote', ['memberId']],
]);
const anonymous = { room: null, you: null };
const eventHistoryLimit = 128;
const deliveryFor = (member, { seatId, generation }) => {
  const delivery = member.delivery;
  return delivery?.seatId === seatId && delivery.generation === generation ? delivery : null;
};
// Room compares the structured permission cut, not the public view or object key order.
const eventGuard = ({ authority, revision, deadlineMs, private: observation, choices }) => authority &&
  JSON.stringify([authority, revision, deadlineMs, observation, choices], (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
      : value);
const credential = () => randomBytes(32).toString('base64url');
const invitePattern = /^[A-Z2-7]{12}$/;
const codeAlphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const makeCode = () => Array.from(randomBytes(12), byte => codeAlphabet[byte & 31]).join('');
const bearerPattern = /^Bearer ([A-Za-z0-9_-]{43})$/;
const attemptPattern = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const errors = new Map([
  ['unauthenticated', 401], ['revoked', 401], ['expired', 401], ['forbidden', 403], ['opt_in_required', 403],
  ['invite_invalid', 404], ['invite_expired', 410], ['invite_used', 409], ['full', 409], ['not_ready', 409],
  ['wrong_phase', 409], ['no_seat', 409], ['no_promotion', 409], ['disconnected', 409], ['stale', 409],
  ['conflict', 409], ['pending_effect', 409], ['already_acted', 409], ['illegal_choice', 422],
  ['malformed', 400], ['not_found', 404], ['unavailable', 503],
]);

class LobbyError extends Error {
  constructor(code) { super(code); this.code = code; }
}
const requireLobby = (condition, code = 'malformed') => {
  if (!condition) throw new LobbyError(code);
};

async function body(request, fields, decodeJson) {
  requireLobby(request.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() === 'application/json');
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    requireLobby(size <= 4096);
    chunks.push(chunk);
  }
  let value;
  try { value = decodeJson(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size))); }
  catch { throw new LobbyError('malformed'); }
  requireLobby(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key)));
  return value;
}

function nameOf(value) {
  requireLobby(typeof value === 'string');
  const name = value.trim();
  requireLobby(name.length > 0 && name.length <= 24 && !/[\p{Cc}\p{Cf}]/u.test(name));
  return name;
}

function json(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(value));
}

/** A local, in-memory lobby for one public room game binding. See README for the game and HTTP contracts. */
export async function listenLobby({
  room: { createRoomHost, listenLoopback, createRoomClient }, definition, seats, assets = new Map(),
  chooseBot, isFinished, onRoomClose, legacyTurns = false, privateEvent, clock = Date.now, tickMs = 100, inviteTtlMs = 120_000,
  graceMs = 15_000, idleMs = 60_000, spectatorDelayMs = 2000, spectatorCapacity = 8,
}) {
  const rooms = new Map();
  const sessions = new Map();
  const attempts = new Map();
  const invites = new Map();
  const starts = new Map();
  const seatDefinitions = seats.map(({ id, team }) => ({ id, team }));
  const { gameId, definitionVersion, projectId, buildId } = definition;
  const selection = { gameId, definitionVersion };
  const build = { projectId, buildId };
  const actionFields = legacyTurns ? ['choice', 'turn'] : ['choice', 'revision'];
  const eventNames = new Set(Object.keys(definition.schemas.events));
  if (legacyTurns) {
    if (privateEvent !== undefined && !eventNames.has(privateEvent)) throw new TypeError('Expected a declared game event');
    eventNames.clear();
    if (privateEvent !== undefined) eventNames.add(privateEvent);
  }
  const sdkHost = createRoomHost({
    clock, tickMs: 0, graceMs, idleMs: Number.MAX_SAFE_INTEGER,
    games: [{ ...definition, exchange: context => definition.exchange({
      ...context, startedAt: () => starts.get(context.scope.roomId) ?? null,
      memberLabel: id => rooms.get(context.scope.roomId).members.get(id).name,
    }) }],
  });
  let carrier, server, timer, origin, closing;
  let tail = Promise.resolve();
  const order = work => {
    const operation = tail.then(work);
    tail = operation.catch(() => {});
    return operation;
  };

  const isGameEvent = ({ result }) => eventNames.has(result.name);
  const roomClient = (role, principal, scope, member, onEvent) => createRoomClient({
    url: carrier.url, token: carrier.credential({ ...build, role, principal, ...(scope && { scope }) }),
    onEvent: legacyTurns && member && eventNames.size ? ({ result }) => {
      const authority = member.authority;
      if (authority && eventNames.has(result.name)) member.delivery = { ...authority, events: [result] };
    } : onEvent,
  });

  function eventWindow(member, guard, incoming) {
    if (member.delivery?.guard !== guard) member.delivery = null;
    if (guard && incoming?.length) {
      const { events } = member.delivery ?? (member.delivery = { guard, events: [] });
      for (const { epoch, sequence, result } of incoming) {
        if (events.length === eventHistoryLimit) events.shift();
        events.push({ epoch, sequence, ...result });
      }
    }
    return member.delivery?.events ?? [];
  }
  const standbySeat = room => room.seats.find(seat => seat.memberId === null);
  const connected = member => member.graceUntil === null;
  const playersReady = room => room.hostId !== null && room.seats.every(seat => {
    if (!seat.memberId) return true;
    const member = room.members.get(seat.memberId);
    return member.ready && connected(member);
  });
  const assign = (seat, member) => { seat.memberId = member.id; member.seatId = seat.id; };
  const nominee = (room, member, at) => {
    const candidate = member.promotion;
    if (!candidate || candidate.from !== room.hostId || candidate.expiresAt <= at) return null;
    const seat = room.seats.find(seat => seat.id === candidate.seatId);
    return seat.memberId === null || room.members.get(seat.memberId).role === 'bot' ? candidate : null;
  };

  async function makeRoom(visibility) {
    const operator = roomClient('host', randomUUID());
    try {
      const { scope } = await operator.request('create', selection);
      const room = { scope, operator, visibility, phase: 'lobby', seats: seatDefinitions.map(seat => ({ ...seat, memberId: null })),
        members: new Map(), hostId: null, history: [], lastSample: null, pending: new Map() };
      rooms.set(scope.roomId, room);
      return room;
    } catch (error) {
      await operator.disconnect();
      throw error;
    }
  }

  async function join(room, role, name, expiresAt, seat) {
    const principal = randomUUID();
    const admission = sdkHost.admit(room.scope, principal, expiresAt);
    const token = role === 'bot' ? null : credential();
    const member = { role, name, principal, token, seatId: null, authority: null, ready: role === 'bot',
      lastSeen: clock(), graceUntil: null, cursor: null, promotion: null };
    const client = roomClient('participant', principal, room.scope, member);
    let id;
    try { ({ memberId: id } = (await client.request('join', { ...selection, admission }, room.scope)).result); }
    catch (error) { await client.disconnect(); throw error; }
    member.id = id;
    member.client = client;
    room.members.set(id, member);
    if (token) sessions.set(token, { room, member });
    if (seat) assign(seat, member);
    electHost(room);
    return member;
  }

  function electHost(room) {
    const incumbent = room.members.get(room.hostId);
    if (incumbent && connected(incumbent)) return;
    if (room.hostId !== null) {
      for (const [code, invite] of invites) if (invite.roomId === room.scope.roomId && !invite.used) invites.delete(code);
      for (const member of room.members.values()) member.promotion = null;
    }
    room.hostId = null;
    for (const member of room.members.values()) if (member.role === 'player' && connected(member)) {
      room.hostId = member.id;
      break;
    }
  }

  async function claim(room, member, seat) {
    const { result: offer } = await room.operator.request('offer', {
      memberId: member.id, seatId: seat.id, expiresAtMs: clock() + inviteTtlMs,
    });
    member.authority = (await member.client.request('claim', { offerId: offer.offerId })).result;
    assign(seat, member);
  }

  async function revoke(room, member) {
    if (!member.authority) return;
    await room.operator.request('revoke', member.authority);
    member.authority = member.delivery = member.receipt = null;
  }

  async function remove(room, member, reason) {
    await revoke(room, member);
    if (member.seatId !== null) room.seats.find(seat => seat.id === member.seatId).memberId = null;
    room.members.delete(member.id);
    if (member.token) {
      // An admission attempt and its bearer share this record. A retired attempt
      // must never return the bearer or dispatch a second admission.
      const record = sessions.get(member.token);
      record.error = reason;
      record.until = clock() + inviteTtlMs;
      delete record.room;
      delete record.member;
    }
    electHost(room);
    if (connected(member)) {
      try { await member.client.request('leave', {}); }
      finally { await member.client.disconnect(); }
    }
  }

  async function disconnect(room, member, at) {
    member.cursor = member.client.cursor;
    await member.client.disconnect();
    member.graceUntil = at + graceMs;
    electHost(room);
  }

  async function resume(room, member) {
    // RoomClient invokes callbacks before returning the resume projection. Room
    // already checked these contiguous pushes against that exact projection.
    let incoming = !legacyTurns && eventNames.size ? [] : null;
    const client = roomClient('participant', member.principal, room.scope, member,
      incoming ? event => { if (incoming && isGameEvent(event)) incoming.push(event); } : undefined);
    try {
      const { result } = await client.request('resume', { ...selection, memberId: member.id, after: member.cursor }, room.scope);
      member.authority = result.projection.authority;
      if (incoming) eventWindow(member, eventGuard(result.projection), incoming);
      incoming = null;
      member.client = client;
      member.graceUntil = null;
      electHost(room);
    } catch (error) {
      await client.disconnect();
      throw error;
    }
  }

  async function submit(member, projection, choice) {
    const { authority, revision } = projection;
    requireLobby(authority, 'forbidden');
    const { result } = await member.client.request('action', {
      ...authority, revision, key: String(revision), choice,
    });
    return result;
  }

  function reconcile(room, seatId, pending) {
    if (pending.lookup) return;
    pending.lookup = sdkHost.reconcile(room.scope, pending.submissionId).then(result => {
      if (result.status === 'proposed') return;
      room.pending.delete(seatId);
      const member = room.members.get(pending.memberId);
      if (member?.authority?.seatId === seatId && member.authority.generation === pending.generation) {
        member.receipt = { ...result, ...pending.decision };
      }
      return result;
    }, error => {
      // An unavailable lookup is not a rejection. Preserve the pending seat.
      if (error.code !== 'unavailable') console.error('Lobby lookup failed:', error.code ?? 'unavailable');
    }).finally(() => { pending.lookup = null; });
    // Allow an immediate receipt, never an entire exchange timeout, in the
    // serialized lobby request. Later polls observe completion by submission.
    return Promise.race([pending.lookup, new Promise(resolve => setImmediate(resolve))]);
  }

  async function play(room, member, projection, choice) {
    const proposal = await submit(member, projection, choice);
    const decision = legacyTurns ? { turn: projection.public.turn } : { revision: projection.revision };
    if (proposal.status !== 'proposed') {
      member.receipt = { ...proposal, ...decision };
      return proposal;
    }
    const { seatId, generation } = projection.authority;
    const current = room.pending.get(seatId);
    if (current) return proposal;
    member.receipt = null;
    const pending = { submissionId: proposal.submissionId, memberId: member.id, generation, decision, lookup: null };
    room.pending.set(seatId, pending);
    return await reconcile(room, seatId, pending) ?? proposal;
  }

  async function sample(room) {
    if (room.phase !== 'playing') return;
    const at = clock();
    if (room.lastSample === at) return;
    let watcher;
    for (const seat of room.seats) {
      const member = room.members.get(seat.memberId);
      if (!member || !connected(member)) continue;
      if (member.role === 'bot') {
        const { result } = await member.client.request('snapshot', {});
        if (result.choices.length) {
          const choice = chooseBot(result, seat);
          if (choice !== undefined) {
            try { await play(room, member, result, choice); }
            catch (error) {
              // A turn can cross its deadline between snapshot and submission.
              if (!['expired', 'stale', 'pending_effect', 'already_acted'].includes(error.code)) throw error;
            }
          }
        }
      }
      watcher ??= member;
    }
    if (!watcher) for (const member of room.members.values()) if (connected(member)) { watcher = member; break; }
    if (!watcher) return;
    const { result, serverTimeMs } = await watcher.client.request('snapshot', {});
    const nextPhase = isFinished(result.public) ? 'finished' : 'playing';
    const last = room.history.at(-1);
    const comparison = JSON.stringify(result.public);
    // Keep only the latest public sample at/before the cutoff and newer changes.
    if (last?.phase !== nextPhase || last.comparison !== comparison) {
      room.history.push({ at: serverTimeMs, phase: nextPhase, public: result.public, comparison });
    }
    let obsolete = 0;
    const cutoff = serverTimeMs - spectatorDelayMs;
    while (room.history[obsolete + 1]?.at <= cutoff) obsolete++;
    if (obsolete) room.history.splice(0, obsolete);
    room.lastSample = at;
    room.phase = nextPhase;
  }

  async function maintain(room, at) {
    for (const member of room.members.values()) {
      if (member.role === 'bot') continue;
      if (connected(member) && at >= member.lastSeen + idleMs) await disconnect(room, member, member.lastSeen + idleMs);
      if (!connected(member) && at >= member.graceUntil) await remove(room, member, 'expired');
    }
    if (room.pending.size !== 0) {
      try { await sdkHost.advance(room.scope); }
      catch (error) { if (error.code !== 'unavailable') throw error; }
      for (const [seatId, pending] of room.pending) await reconcile(room, seatId, pending);
    }
    for (const member of room.members.values()) if (member.role !== 'bot') {
      await sample(room);
      return;
    }
    if (room.pending.size !== 0) return;
    await room.operator.request('close', {});
    for (const member of room.members.values()) await member.client.disconnect();
    await room.operator.disconnect();
    rooms.delete(room.scope.roomId);
    starts.delete(room.scope.roomId);
    await onRoomClose?.(room.scope);
  }

  async function state(room, member) {
    const at = clock();
    const active = connected(member);
    let game = null;
    let phase = room.phase;
    let authority = null;
    let canAct = false;
    if (member.role === 'spectator') {
      const delayed = room.history.findLast(sample => sample.at <= at - spectatorDelayMs);
      phase = delayed?.phase ?? 'lobby';
      if (delayed && active) game = { public: delayed.public };
    } else if (active && phase !== 'lobby') {
      let { result, serverTimeMs } = await member.client.request('snapshot', {});
      let events;
      if (!legacyTurns && eventNames.size) {
        const incoming = result.authority ? (await member.client.poll()).filter(isGameEvent) : [];
        if (member.delivery || incoming.length) {
          const before = eventGuard(result);
          if (member.delivery?.guard !== before) member.delivery = null;
          // Poll does not return a projection and may advance the Room clock.
          // Never associate its events with a different permission cut.
          ({ result, serverTimeMs } = await member.client.request('snapshot', {}));
          const after = eventGuard(result);
          events = eventWindow(member, after, before === after ? incoming : null);
        }
      }
      ({ authority } = result);
      game = { public: result.public };
      if (authority) {
        if (legacyTurns) {
          if (eventNames.size) await member.client.poll();
          const delivery = deliveryFor(member, authority);
          game.private = { ...result.private, choices: result.choices };
          if (privateEvent !== undefined) game.private.event = delivery?.events[0] ?? null;
        } else {
          const { private: observation, choices, revision, deadlineMs } = result;
          Object.assign(game, { private: observation, choices, revision, deadlineMs, events: events ?? [] });
        }
      }
      phase = isFinished(result.public) ? 'finished' : 'playing';
      canAct = phase === 'playing' && !!authority && result.choices.length > 0 &&
        (result.deadlineMs === null || serverTimeMs < result.deadlineMs);
    }
    const isHost = member.id === room.hostId;
    if (phase === 'finished') member.promotion = null;
    const promotion = nominee(room, member, at);
    return {
      room: { id: room.scope.roomId, visibility: room.visibility, phase, hostId: room.hostId,
        capacity: room.seats.length, seats: room.seats, game, spectatorDelayMs, members: [...room.members.values()].map(peer => ({
          id: peer.id, name: peer.name, role: peer.role, seatId: peer.seatId, ready: peer.ready, connected: connected(peer),
        })) },
      you: { id: member.id, role: member.role, seatId: member.seatId, connected: active, ready: member.ready,
        isHost, canAct, canStart: isHost && room.phase === 'lobby' && playersReady(room), generation: authority?.generation ?? null,
        receipt: active && authority ? member.receipt ?? null : null,
        graceUntil: member.graceUntil, promotion: promotion && { seatId: promotion.seatId, expiresAt: promotion.expiresAt } },
    };
  }

  async function admitFrom(route, data) {
    requireLobby(typeof data.attempt === 'string' && attemptPattern.test(data.attempt));
    const name = typeof data.name === 'string' ? data.name.trim() : data.name;
    const code = typeof data.code === 'string' ? data.code.trim().toUpperCase() : data.code;
    const key = hash('sha256', data.attempt);
    const fingerprint = hash('sha256', JSON.stringify([data.attempt, route, name,
      route === 'join' ? code : route === 'match' ? data.optIn : data.visibility]));
    const attempt = attempts.get(key);
    if (attempt) {
      requireLobby(attempt.fingerprint === fingerprint, 'conflict');
      const record = attempt.session;
      requireLobby(!record.error, record.error);
      const { room, member } = record;
      await maintain(room, clock());
      requireLobby(!record.error, record.error);
      member.lastSeen = clock();
      return { state: await state(room, member), session: member.token };
    }
    nameOf(name);
    const at = clock();
    let room, role = 'player', seat, invite;
    if (route === 'join') {
      requireLobby(typeof code === 'string', 'invite_invalid');
      invite = invitePattern.test(code) && invites.get(code);
      requireLobby(invite, 'invite_invalid');
      requireLobby(invite.expiresAt > at, 'invite_expired');
      requireLobby(!invite.used, 'invite_used');
      room = rooms.get(invite.roomId);
      requireLobby(room, 'invite_invalid');
      await maintain(room, at);
      requireLobby(rooms.has(invite.roomId) && invites.get(code) === invite, 'invite_invalid');
      role = invite.role;
      if (role === 'player') {
        requireLobby(room.phase === 'lobby', 'wrong_phase');
        seat = standbySeat(room);
        requireLobby(seat, 'full');
      } else {
        let count = 0;
        for (const member of room.members.values()) if (member.role === 'spectator') count++;
        requireLobby(count < spectatorCapacity, 'full');
      }
      requireLobby(clock() < invite.expiresAt, 'invite_expired');
      invite.used = true;
    } else if (route === 'match') {
      requireLobby(data.optIn === true, 'opt_in_required');
      for (const candidate of rooms.values()) {
        if (candidate.visibility !== 'public' || candidate.phase !== 'lobby') continue;
        await maintain(candidate, at);
        if (rooms.has(candidate.scope.roomId) && (seat = standbySeat(candidate))) { room = candidate; break; }
      }
      room ??= await makeRoom('public');
    } else {
      requireLobby(data.visibility === 'private' || data.visibility === 'public');
      room = await makeRoom(data.visibility);
    }
    const member = await join(room, role, name, invite?.expiresAt ?? clock() + inviteTtlMs,
      role === 'player' ? seat ?? standbySeat(room) : null);
    attempts.set(key, { fingerprint, session: sessions.get(member.token) });
    return { state: await state(room, member), session: member.token };
  }

  function issue(room, role) {
    requireLobby(role === 'player' || role === 'spectator');
    requireLobby(role !== 'player' || room.phase === 'lobby', 'wrong_phase');
    let code;
    do { code = makeCode(); } while (invites.has(code));
    const expiresAt = clock() + inviteTtlMs;
    invites.set(code, { roomId: room.scope.roomId, role, expiresAt, used: false });
    return { code, link: `${origin}/#invite=${code}`, expiresAt, role };
  }

  async function start(room) {
    requireLobby(room.phase === 'lobby', 'wrong_phase');
    requireLobby(playersReady(room), 'not_ready');
    const bots = [];
    const claimed = [];
    try {
      for (const seat of room.seats) {
        let member = room.members.get(seat.memberId);
        if (!member) {
          member = await join(room, 'bot', `Bot ${seat.team}`, clock() + inviteTtlMs, seat);
          bots.push(member);
        }
        await claim(room, member, seat);
        if (member.role === 'player') claimed.push(member);
      }
    } catch (error) {
      // Fences must go through the room before these seats may be assigned again.
      const cleanup = await Promise.allSettled([
        ...claimed.map(member => revoke(room, member)), ...bots.map(member => remove(room, member, 'revoked')),
      ]);
      throw cleanup.find(result => result.status === 'rejected')?.reason ?? error;
    }
    starts.set(room.scope.roomId, clock());
    room.phase = 'playing';
    await sample(room);
  }

  async function promote(room, actor, targetId) {
    requireLobby(typeof targetId === 'string');
    if (actor.role === 'spectator' && targetId === actor.id) {
      const promotion = nominee(room, actor, clock());
      requireLobby(promotion && room.phase !== 'finished', 'no_promotion');
      const seat = room.seats.find(seat => seat.id === promotion.seatId);
      requireLobby(!room.pending.has(seat.id), 'pending_effect');
      if (seat.memberId !== null) await remove(room, room.members.get(seat.memberId), 'revoked');
      if (room.phase === 'playing') await claim(room, actor, seat);
      else assign(seat, actor);
      actor.role = 'player';
      actor.ready = false;
      actor.promotion = null;
      return;
    }
    requireLobby(actor.id === room.hostId, 'forbidden');
    requireLobby(room.phase !== 'finished', 'wrong_phase');
    const target = room.members.get(targetId);
    requireLobby(target?.role === 'spectator' && connected(target), 'no_promotion');
    const seat = standbySeat(room) ?? room.seats.find(seat => room.members.get(seat.memberId).role === 'bot');
    requireLobby(seat, 'no_seat');
    target.promotion = { from: actor.id, seatId: seat.id, expiresAt: clock() + inviteTtlMs };
  }

  function session(token) {
    const record = sessions.get(token);
    requireLobby(record, 'unauthenticated');
    requireLobby(!record.error, record.error);
    return record;
  }

  async function dispatch(route, data, token) {
    if (route === 'create' || route === 'join' || route === 'match') {
      requireLobby(!token, 'conflict');
      return admitFrom(route, data);
    }
    if (!token && route === 'state') return { state: anonymous };
    const { room, member } = session(token);
    await maintain(room, clock());
    session(token);
    const active = connected(member);
    if (route !== 'state' && route !== 'resume' && route !== 'leave') requireLobby(active, 'disconnected');
    let invite;
    let action;
    switch (route) {
      case 'state': break;
      case 'ready':
        requireLobby(member.role === 'player', 'forbidden');
        requireLobby(room.phase === 'lobby', 'wrong_phase');
        requireLobby(typeof data.ready === 'boolean');
        member.ready = data.ready;
        break;
      case 'start':
        requireLobby(member.id === room.hostId, 'forbidden');
        await start(room);
        break;
      case 'invite':
        requireLobby(member.id === room.hostId, 'forbidden');
        invite = issue(room, data.role);
        break;
      case 'action': {
        requireLobby(member.role === 'player', 'forbidden');
        requireLobby(room.phase === 'playing', 'wrong_phase');
        requireLobby(legacyTurns
          ? Number.isSafeInteger(data.turn) && typeof data.choice === 'string'
          : Number.isSafeInteger(data.revision) && data.revision > 0);
        const { result } = await member.client.request('snapshot', {});
        requireLobby(result.authority, 'forbidden');
        requireLobby(legacyTurns ? data.turn === result.public.turn : data.revision === result.revision, 'stale');
        try { action = await play(room, member, result, data.choice); }
        catch (error) { if (error.code === 'expired') throw new LobbyError('stale'); throw error; }
        break;
      }
      case 'promote': await promote(room, member, data.memberId); break;
      case 'kick': {
        requireLobby(member.id === room.hostId, 'forbidden');
        requireLobby(typeof data.memberId === 'string');
        const target = room.members.get(data.memberId);
        requireLobby(target && target !== member && target.role !== 'bot', 'forbidden');
        await remove(room, target, 'revoked');
        break;
      }
      case 'disconnect': await disconnect(room, member, clock()); break;
      case 'resume': if (!active) await resume(room, member); break;
      case 'leave':
        await remove(room, member, 'revoked');
        await maintain(room, clock());
        return { state: anonymous };
    }
    member.lastSeen = clock();
    return { state: await state(room, member), ...(invite && { invite }), ...(action && { action }) };
  }

  async function handle(request, response) {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Content-Security-Policy', "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
    try {
      requireLobby(!closing, 'unavailable');
      requireLobby(request.headers.host === new URL(origin).host && (!request.headers.origin || request.headers.origin === origin), 'forbidden');
      if (request.method === 'GET') {
        const asset = assets.get(request.url);
        if (asset) {
          if (asset.embedded) response.setHeader('Content-Security-Policy',
            "default-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'self'");
          response.writeHead(200, { 'Content-Type': asset.type }).end(asset.body);
          return;
        }
      }
      const route = request.url.startsWith('/api/') ? request.url.slice(5) : '';
      const fields = request.method === 'POST' ? (route === 'action' ? actionFields : payloads.get(route)) : null;
      requireLobby(fields || (request.method === 'GET' && route === 'state'), 'not_found');
      const header = request.headers.authorization;
      const token = header && bearerPattern.exec(header)?.[1];
      requireLobby(header === undefined || token, 'unauthenticated');
      const data = fields ? await body(request, fields, sdkHost.decodeJson) : null;
      await order(async () => {
        const reply = await dispatch(route, data, token);
        if (!response.destroyed) json(response, 200, reply);
      });
    } catch (error) {
      const code = errors.has(error.code) ? error.code : 'unavailable';
      if (!response.destroyed) json(response, errors.get(code), { error: code });
    }
  }

  try {
    carrier = await listenLoopback(sdkHost);
    server = createServer(handle);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    origin = `http://127.0.0.1:${server.address().port}`;
    if (tickMs > 0) {
      let updating = false;
      timer = setInterval(async () => {
        if (updating) return;
        updating = true;
        try {
          await order(async () => {
            const at = clock();
            for (const [code, invite] of invites) if (at >= invite.expiresAt + inviteTtlMs) invites.delete(code);
            for (const [key, record] of sessions) if (record.error && at >= record.until) sessions.delete(key);
            for (const room of rooms.values()) await maintain(room, at);
          });
        } catch (error) {
          // Keep the local host available for explicit operations; do not turn a failed update into a successful one.
          console.error('Lobby maintenance failed:', error.code ?? 'unavailable');
        } finally { updating = false; }
      }, tickMs);
      timer.unref();
    }
  } catch (error) {
    try { await carrier?.close(); }
    finally { await sdkHost.shutdown(); }
    throw error;
  }

  return Object.freeze({
    url: origin,
    close() {
      closing ??= (async () => {
        clearInterval(timer);
        const stopped = new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
        server.closeAllConnections();
        await stopped;
        await tail;
        try { await carrier.close(); }
        finally { await sdkHost.shutdown(); }
      })();
      return closing;
    },
  });
}
