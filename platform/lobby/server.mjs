import { hash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { join as joinPath } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const admissionRoutes = new Set(['create', 'match', 'join', 'party-create', 'party-join']);
const payloads = new Map([
  ['create', ['name', 'visibility', 'attempt']], ['match', ['name', 'optIn', 'attempt']], ['join', ['name', 'code', 'attempt']],
  ['invite', ['role']], ['ready', ['ready']], ['start', []],
  ['disconnect', []], ['resume', []], ['leave', []], ['kick', ['memberId']], ['promote', ['memberId']],
  ['party-create', ['name', 'attempt']], ['party-join', ['name', 'code', 'attempt']], ['party-invite', []],
  ['party-transfer', ['memberId']], ['party-match', ['optIn']], ['party-rematch', []],
]);
const anonymous = { room: null, you: null };
const eventHistoryLimit = 128;
const deliveryFor = (member, { seatId, generation }) => {
  const delivery = member.delivery;
  return delivery?.seatId === seatId && delivery.generation === generation ? delivery : null;
};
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
  ['conflict', 409], ['admission_failed', 409], ['pending_effect', 409], ['already_acted', 409],
  ['leader_transfer_required', 409], ['illegal_choice', 422],
  ['malformed', 400], ['not_found', 404], ['unavailable', 503],
]);

class LobbyError extends Error {
  constructor(code) { super(code); this.code = code; }
}
const requireLobby = (condition, code = 'malformed') => {
  if (!condition) throw new LobbyError(code);
};

const bodyLimit = 4096;
const attemptOverhead = Buffer.byteLength(`,"attemptId":"${'0'.repeat(36)}"`);

async function body(request, fields, decodeJson, allowAttempt) {
  requireLobby(request.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() === 'application/json');
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    requireLobby(size <= bodyLimit + (allowAttempt ? attemptOverhead : 0));
    chunks.push(chunk);
  }
  let value;
  try { value = decodeJson(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size))); }
  catch { throw new LobbyError('malformed'); }
  requireLobby(value && typeof value === 'object' && !Array.isArray(value));
  const hasAttempt = allowAttempt && Object.hasOwn(value, 'attemptId');
  requireLobby(hasAttempt || size <= bodyLimit);
  if (hasAttempt) requireLobby(typeof value.attemptId === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value.attemptId));
  requireLobby(Object.keys(value).length === fields.length + Number(hasAttempt) && fields.every(key => Object.hasOwn(value, key)));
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

function openLobbyStore(directory, binding) {
  const db = new DatabaseSync(joinPath(directory, 'lobby.sqlite'));
  try {
    // Keep one writer even between requests. SQLite releases this lock on process loss.
    db.exec(`PRAGMA locking_mode = EXCLUSIVE;
      PRAGMA journal_mode = DELETE;
      PRAGMA synchronous = FULL;
      BEGIN EXCLUSIVE;
      CREATE TABLE IF NOT EXISTS lobby (id INTEGER PRIMARY KEY CHECK(id = 1), binding TEXT NOT NULL, state TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS membership_work (
        member_id TEXT NOT NULL, room_id TEXT NOT NULL, principal TEXT NOT NULL,
        reason TEXT NOT NULL, PRIMARY KEY (member_id, reason)
      ) STRICT;
      COMMIT;`);
    const row = db.prepare('SELECT binding, state FROM lobby WHERE id = 1').get();
    if (row && row.binding !== binding) throw new Error('Lobby storage does not match this game binding and policy');
    let saved = row?.state;
    const put = db.prepare(`INSERT INTO lobby VALUES (1, ?, ?)
      ON CONFLICT(id) DO UPDATE SET state = excluded.state`);
    const stage = db.prepare('INSERT OR IGNORE INTO membership_work VALUES (?, ?, ?, ?)');
    const forget = db.prepare('DELETE FROM membership_work WHERE member_id = ?');
    return {
      load: () => saved === undefined ? null : JSON.parse(saved),
      work: () => db.prepare(`SELECT member_id AS id, room_id AS roomId, principal, reason FROM membership_work
        ORDER BY rowid`).all(),
      stage: (id, roomId, principal, reason) => stage.run(id, roomId, principal, reason),
      save(snapshot, complete) {
        const data = JSON.stringify(snapshot);
        if (data === saved && complete.size === 0) return;
        db.exec('BEGIN IMMEDIATE');
        try {
          if (data !== saved) put.run(binding, data);
          for (const id of complete) forget.run(id);
          db.exec('COMMIT');
          saved = data;
          complete.clear();
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
      },
      close: () => db.close(),
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

/** A local lobby for one public room game binding. See README for optional storage and game recovery. */
export async function listenLobby({
  room: { createRoomHost, listenLoopback, createRoomClient }, definition, seats, assets = new Map(),
  chooseBot, isFinished, onRoomClose, legacyTurns = false, privateEvent, clock = Date.now, tickMs = 100, inviteTtlMs = 120_000,
  graceMs = 15_000, idleMs = 60_000, spectatorDelayMs = 2000, spectatorCapacity = 8,
  partyCapacity = Math.max(8, seats.length), storageDirectory,
}) {
  if (!Number.isSafeInteger(partyCapacity) || partyCapacity < 1) throw new TypeError('Expected a positive partyCapacity');
  if (storageDirectory !== undefined && (typeof storageDirectory !== 'string' || storageDirectory.trim() === '')) {
    throw new TypeError('Expected a storage directory path');
  }
  const rooms = new Map();
  const parties = new Map();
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
  const joining = new Map();
  const committedMembership = new Set();
  let store, sdkHost, carrier, server, timer, origin, closing;
  let storageFailed = false;
  let tail = Promise.resolve();
  const order = (work, deliver) => {
    const operation = tail.then(async () => {
      requireLobby(!storageFailed, 'unavailable');
      let result;
      try { result = await work(); }
      finally { saveState(); }
      requireLobby(!storageFailed, 'unavailable');
      deliver?.(result);
      return result;
    });
    tail = operation.catch(() => {});
    return operation;
  };

  function saveState() {
    if (!store || storageFailed) return;
    try {
      const activeTokens = new Map();
      store.save({
        rooms: [...rooms.values()].map(({ operator, members, pending, lastSample, ...room }) => ({
          ...room,
          members: [...members.values()].map(({ client, delivery, cursor, partyMember, ...member }) =>
            ({ ...member, partyId: partyMember?.party.id, peerId: partyMember?.id })),
          pending: [...pending].map(([seat, { lookup, ...proposal }]) => [seat, proposal]),
        })),
        parties: [...parties.values()].map(({ room, members, ...party }) => ({
          ...party, roomId: room?.scope.roomId,
          members: [...members.values()].map(({ party: owner, placement, ...peer }) =>
            ({ ...peer, placement: placement && [placement.room.scope.roomId, placement.member.id] })),
        })),
        sessions: [...sessions].map(([token, record]) => {
          if (record.error) return [token, record];
          activeTokens.set(record, token);
          const { room, member, partyMember } = record;
          return [token, partyMember ? { partyId: partyMember.party.id, peerId: partyMember.id }
            : { roomId: room.scope.roomId, memberId: member.id }];
        }),
        attempts: [...attempts].map(([key, { fingerprint, session }]) =>
          [key, fingerprint, session.error ? { error: session.error } : activeTokens.get(session)]),
        invites: [...invites],
        starts: [...starts],
      }, committedMembership);
    } catch {
      storageFailed = true;
      throw new LobbyError('unavailable');
    }
  }

  function stageMembership(roomId, memberId, principal, reason) {
    try { store.stage(memberId, roomId, principal, reason); }
    catch {
      storageFailed = true;
      throw new LobbyError('unavailable');
    }
  }

  function loadState(snapshot) {
    if (!snapshot) return;
    for (const { members, pending, ...saved } of snapshot.rooms) {
      const room = { ...saved, members: new Map(members.map(member => [member.id, member])),
        pending: new Map(pending), lastSample: null };
      rooms.set(room.scope.roomId, room);
    }
    for (const { roomId, members, ...saved } of snapshot.parties) {
      const party = { ...saved, room: rooms.get(roomId) ?? null, members: new Map() };
      parties.set(party.id, party);
      for (const { placement, ...member } of members) {
        const room = placement && rooms.get(placement[0]);
        const peer = { ...member, party, placement: room ? { room, member: room.members.get(placement[1]) } : null };
        party.members.set(peer.id, peer);
      }
    }
    for (const room of rooms.values()) for (const member of room.members.values()) {
      member.partyMember = parties.get(member.partyId)?.members.get(member.peerId);
      delete member.partyId;
      delete member.peerId;
      member.cursor = null;
    }
    for (const [token, record] of snapshot.sessions) {
      const room = rooms.get(record.roomId);
      sessions.set(token, record.error ? record : room ? { room, member: room.members.get(record.memberId) }
        : { partyMember: parties.get(record.partyId).members.get(record.peerId) });
    }
    for (const [key, fingerprint, session] of snapshot.attempts) {
      attempts.set(key, { fingerprint, session: typeof session === 'string' ? sessions.get(session) : session });
    }
    for (const [code, invite] of snapshot.invites) invites.set(code, invite);
    for (const [id, at] of snapshot.starts) starts.set(id, at);
  }

  const isGameEvent = ({ result }) => eventNames.has(result.name);
  const roomClient = (role, principal, scope, member, onEvent) => createRoomClient({
    url: carrier.url, token: carrier.credential({ ...build, role, principal, ...(scope && { scope }) }),
    onEvent: legacyTurns && member && eventNames.size ? ({ result }) => {
      const authority = member.authority;
      if (authority && eventNames.has(result.name)) member.delivery = { ...authority, events: [result] };
    } : onEvent,
  });

  const projectedPoll = !legacyTurns && eventNames.size > 0;
  function eventWindow(member, projection, incoming) {
    const guard = projection.authority && sdkHost.permissionKey(projection);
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
  const partyPresence = peer => peer.placement?.member ?? peer;
  const connected = member => member.graceUntil === null;
  const touch = member => { member.lastSeen = clock(); };
  const idleDeadline = member => member.lastSeen + idleMs;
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

  async function join(room, role, name, expiresAt, seat, partyMember) {
    const principal = randomUUID();
    const admission = sdkHost.admit(room.scope, principal, expiresAt);
    const token = role === 'bot' || partyMember ? null : credential();
    const member = { role, name, principal, token, seatId: null, authority: null, ready: role === 'bot',
      lastSeen: partyMember ? partyPresence(partyMember).lastSeen : clock(),
      graceUntil: null, cursor: null, promotion: null, partyMember };
    const client = roomClient('participant', principal, room.scope, member);
    let id;
    if (store) joining.set(room.scope.roomId, principal);
    try { ({ memberId: id } = (await client.request('join', { ...selection, admission }, room.scope)).result); }
    catch (error) { await client.disconnect(); throw error; }
    finally { if (store) joining.delete(room.scope.roomId); }
    member.id = id;
    member.client = client;
    room.members.set(id, member);
    if (token) sessions.set(token, { room, member });
    if (seat) assign(seat, member);
    if (!partyMember) electHost(room);
    if (store) committedMembership.add(id);
    return member;
  }

  function setHost(room, id) {
    if (room.hostId === id) return;
    if (room.hostId !== null) {
      for (const [code, invite] of invites) if (invite.roomId === room.scope.roomId && !invite.used) invites.delete(code);
      const finished = room.phase === 'finished';
      const at = finished ? clock() : 0;
      for (const member of room.members.values()) {
        // Finished rooms cannot grant offers. Keep a valid offer in the
        // spectator projection until that spectator can see the finish.
        if (finished && nominee(room, member, at)) member.delayedPromotion = member.promotion;
        member.promotion = null;
      }
    }
    room.hostId = id;
  }

  function electHost(room) {
    const incumbent = room.members.get(room.hostId);
    if (incumbent && !incumbent.retired && (room.hostFollowsParty || connected(incumbent))) return;
    // Room hosting can succeed independently of the party's explicit leader.
    room.hostFollowsParty = false;
    for (const member of room.members.values()) {
      if (member.role === 'player' && connected(member) && !member.retired) {
        setHost(room, member.id);
        return;
      }
    }
    setHost(room, null);
  }

  function retireSession(record, reason) {
    // An admission attempt and its bearer share this record. Retirement must
    // prevent recovery from dispatching a second admission.
    record.error = reason;
    record.until = clock() + inviteTtlMs;
    delete record.room;
    delete record.member;
    delete record.partyMember;
  }

  async function claim(room, member, seat) {
    const { result: offer } = await room.operator.request('offer', {
      memberId: member.id, seatId: seat.id, expiresAtMs: clock() + inviteTtlMs,
    }, room.scope);
    member.authority = (await member.client.request('claim', { offerId: offer.offerId })).result;
    assign(seat, member);
  }

  async function revoke(room, member) {
    if (!member.authority) return;
    await room.operator.request('revoke', member.authority, room.scope);
    member.authority = member.delivery = member.receipt = null;
  }

  async function leaveDurably(room, member) {
    try {
      if (!member.client) await attach(room, member);
      await member.client.request('leave', {});
    } catch (error) {
      // A prior process may already have removed the Room member.
      if (!['closed', 'forbidden'].includes(error.code)) throw error;
    } finally {
      const client = member.client;
      member.client = null;
      await client?.disconnect();
    }
    committedMembership.add(member.id);
  }

  async function remove(room, member, reason) {
    if (store) {
      // Leave fences the Room lease. Log the intent first so a replacement
      // finishes the fence before it can serve this bearer again.
      stageMembership(room.scope.roomId, member.id, member.principal, reason);
      member.retired = reason;
      await leaveDurably(room, member);
    } else await revoke(room, member);
    if (member.seatId !== null) room.seats.find(seat => seat.id === member.seatId).memberId = null;
    room.members.delete(member.id);
    if (member.token) retireSession(sessions.get(member.token), reason);
    const peer = member.partyMember;
    if (peer?.placement?.member === member) removeFromParty(peer, reason);
    electHost(room);
    if (!store && connected(member)) {
      try { await member.client.request('leave', {}); }
      finally { await member.client.disconnect(); }
    }
  }

  async function disconnect(room, member, at) {
    if (member.client) {
      member.cursor = member.client.cursor;
      await member.client.disconnect();
      if (store) member.client = null;
    }
    member.graceUntil = at + graceMs;
    electHost(room);
  }

  async function attach(room, member) {
    // RoomClient invokes callbacks before returning the resume projection. Room
    // already checked these contiguous pushes against that exact projection.
    let incoming = projectedPoll ? [] : null;
    const client = roomClient('participant', member.principal, room.scope, member,
      incoming ? event => { if (incoming && isGameEvent(event)) incoming.push(event); } : undefined);
    try {
      const { result } = await client.request('resume', { ...selection, memberId: member.id, after: member.cursor }, room.scope);
      if (incoming && !member.retired) eventWindow(member, result.projection, incoming);
      incoming = null;
      member.client = client;
      return result.projection.authority;
    } catch (error) {
      await client.disconnect();
      throw error;
    }
  }

  async function restoreAuthority(room, member) {
    const saved = member.authority;
    const current = await attach(room, member);
    if (saved?.seatId === current?.seatId && saved?.generation === current?.generation) return;
    // A Room fence is never undone by an older lobby snapshot. Conversely a
    // claim interrupted before the lobby committed must not grant authority.
    if (current) {
      member.authority = current;
      await revoke(room, member);
    }
    if (saved) {
      await remove(room, member, 'revoked');
      throw new LobbyError('revoked');
    }
  }

  async function resume(room, member) {
    if (store) await restoreAuthority(room, member);
    else member.authority = await attach(room, member);
    member.graceUntil = null;
    electHost(room);
  }

  async function recoverRoom(room, at, interrupted) {
    await sdkHost.restore(room.scope);
    room.operator = roomClient('host', randomUUID(), room.scope);
    recoverDispatch(room);
    for (const work of interrupted ?? []) {
      const member = room.members.get(work.id);
      if (member) {
        if (work.reason) member.retired = work.reason;
        else committedMembership.add(work.id);
      } else {
        await leaveDurably(room, { ...work, cursor: null, retired: true });
      }
    }
    if (room.members.values().some(member => member.role !== 'bot' && !member.retired &&
      at < (member.graceUntil ?? idleDeadline(member) + graceMs))) {
      for (const member of room.members.values()) {
        if (member.retired || !connected(member) || member.role !== 'bot' && at >= idleDeadline(member)) continue;
        try { await restoreAuthority(room, member); }
        catch (error) {
          if (error.code === 'revoked') continue;
          if (error.code !== 'forbidden') throw error;
          await remove(room, member, 'revoked');
        }
      }
    }
    await maintain(room, at);
  }

  function recordReceipt(room, { memberId, seatId, generation, decision }, result) {
    const member = room.members.get(memberId);
    if (member?.authority?.seatId === seatId && member.authority.generation === generation) {
      member.receipt = result ? { ...result, ...decision } : null;
    }
  }

  function trackProposal(room, { memberId, seatId, generation, decision }, proposal) {
    if (proposal.status !== 'proposed') {
      recordReceipt(room, { memberId, seatId, generation, decision }, proposal);
      return;
    }
    if (room.pending.get(seatId)?.submissionId === proposal.submissionId) return;
    recordReceipt(room, { memberId, seatId, generation, decision }, null);
    const pending = { submissionId: proposal.submissionId, memberId, generation, decision, lookup: null };
    room.pending.set(seatId, pending);
    return pending;
  }

  function recoverDispatch(room) {
    if (!room.dispatching) return;
    const { decision, revision, ...locator } = room.dispatching;
    const evidence = sdkHost.evidenceByKey(room.scope, locator);
    if (evidence?.revision === revision) {
      const { submissionId, status } = evidence;
      trackProposal(room, { ...locator, decision }, { submissionId, status });
    }
    delete room.dispatching;
  }

  function reconcile(room, seatId, pending) {
    if (pending.lookup) return;
    pending.lookup = sdkHost.reconcile(room.scope, pending.submissionId).then(result => {
      if (result.status === 'proposed') return;
      if (room.pending.get(seatId) === pending) {
        room.pending.delete(seatId);
        recordReceipt(room, { ...pending, seatId }, result);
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

  async function play(room, member, projection, choice, attemptId) {
    const { authority, revision } = projection;
    requireLobby(authority, 'forbidden');
    const key = attemptId ?? String(revision);
    const decision = legacyTurns ? { turn: projection.public.turn } : { revision };
    if (attemptId) decision.attemptId = attemptId;
    const locator = { memberId: member.id, ...authority, key };
    if (store && !sdkHost.evidenceByKey(room.scope, locator)) {
      // Reserve only an identity, never a choice. An existing key can only
      // return its old outcome or refuse; it cannot dispatch again.
      room.dispatching = { ...locator, revision, decision };
      saveState();
    }
    const { result: proposal } = await member.client.request('action', { ...authority, revision, key, choice });
    delete room.dispatching;
    const pending = trackProposal(room, { ...locator, decision }, proposal);
    return pending ? await reconcile(room, authority.seatId, pending) ?? proposal : proposal;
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
      if (member.retired) {
        await remove(room, member, member.retired === true ? 'revoked' : member.retired);
        continue;
      }
      if (member.role === 'bot') continue;
      const idleAt = idleDeadline(member);
      if (connected(member) && at >= idleAt) await disconnect(room, member, idleAt);
      if (!connected(member) && at >= member.graceUntil) await remove(room, member, 'expired');
    }
    if (room.dispatching || room.pending.size !== 0) {
      try { await sdkHost.advance(room.scope); }
      catch (error) { if (error.code !== 'unavailable') throw error; }
      recoverDispatch(room);
      for (const [seatId, pending] of room.pending) await reconcile(room, seatId, pending);
    }
    for (const member of room.members.values()) if (member.role !== 'bot') {
      await sample(room);
      return;
    }
    if (room.pending.size !== 0) return;
    await room.operator.request('close', {}, room.scope);
    for (const member of room.members.values()) await member.client?.disconnect();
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
      let result, serverTimeMs, events;
      if (projectedPoll) {
        const incoming = await member.client.poll();
        const cut = incoming.pop();
        if (cut?.result.name === 'projection') {
          result = cut.result.value;
          serverTimeMs = cut.serverTimeMs;
          events = eventWindow(member, result, incoming.filter(isGameEvent));
        } else {
          // A cursor gap invalidates the batch. Recover only the current view.
          member.delivery = null;
        }
      }
      if (!result) ({ result, serverTimeMs } = await member.client.request('snapshot', {}));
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
    if (phase === 'finished') member.promotion = member.delayedPromotion = null;
    const delayedOffer = member.delayedPromotion;
    const promotion = delayedOffer?.expiresAt > at ? delayedOffer : nominee(room, member, at);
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

  function clearPartyInvites(party) {
    for (const [code, invite] of invites) if (invite.partyId === party.id && !invite.used) invites.delete(code);
  }

  function removeFromParty(peer, reason) {
    const { party } = peer;
    party.members.delete(peer.id);
    if (party.leaderId === peer.id) {
      party.leaderId = null;
      clearPartyInvites(party);
    }
    retireSession(sessions.get(peer.token), reason);
    if (party.members.size === 0) parties.delete(party.id);
  }

  async function maintainParty(party, at) {
    if (party.room) {
      if (rooms.has(party.room.scope.roomId)) await maintain(party.room, at);
      return;
    }
    for (const peer of party.members.values()) {
      const idleAt = idleDeadline(peer);
      if (connected(peer) && at >= idleAt) peer.graceUntil = idleAt + graceMs;
      if (!connected(peer) && at >= peer.graceUntil) removeFromParty(peer, 'expired');
    }
  }

  async function partyState(peer) {
    const { party, placement } = peer;
    const view = placement ? await state(placement.room, placement.member) : anonymous;
    return { ...view, party: {
      id: party.id, leaderId: party.leaderId, youId: peer.id, capacity: partyCapacity,
      connected: connected(partyPresence(peer)),
      members: [...party.members.values()].map(member => ({
        id: member.id, name: member.name, connected: connected(partyPresence(member)),
      })),
    } };
  }

  function findInvite(code, kind, at) {
    requireLobby(typeof code === 'string', 'invite_invalid');
    const invite = invitePattern.test(code) && invites.get(code);
    requireLobby(invite?.[kind], 'invite_invalid');
    requireLobby(invite.expiresAt > at, 'invite_expired');
    requireLobby(!invite.used, 'invite_used');
    return invite;
  }

  async function admitParty(route, name, code, at) {
    let party, invite;
    if (route === 'party-create') {
      party = { id: randomUUID(), members: new Map(), leaderId: null, room: null };
      parties.set(party.id, party);
    } else {
      invite = findInvite(code, 'partyId', at);
      party = parties.get(invite.partyId);
      requireLobby(party, 'invite_invalid');
      await maintainParty(party, at);
      requireLobby(invites.get(code) === invite, 'invite_invalid');
      requireLobby(party.members.size < partyCapacity, 'full');
      requireLobby(clock() < invite.expiresAt, 'invite_expired');
      invite.used = true;
    }
    const peer = { party, id: randomUUID(), name, token: credential(), lastSeen: clock(), graceUntil: null, placement: null };
    party.members.set(peer.id, peer);
    if (route === 'party-create') party.leaderId = peer.id;
    sessions.set(peer.token, { partyMember: peer });
    return peer;
  }

  function transferParty(peer, id) {
    requireLobby(typeof id === 'string');
    const { party, placement } = peer;
    const successor = party.members.get(id);
    requireLobby(successor && successor !== peer, 'forbidden');
    requireLobby(connected(partyPresence(successor)), 'disconnected');
    clearPartyInvites(party);
    party.leaderId = id;
    if (placement?.room.hostFollowsParty && placement.room.hostId === placement.member.id) {
      setHost(placement.room, successor.placement.member.id);
    }
  }

  async function publicRoomFor(count, at, party = false) {
    for (const room of rooms.values()) {
      if (room.visibility !== 'public' || room.phase !== 'lobby') continue;
      await maintain(room, at);
      if (!rooms.has(room.scope.roomId) || (party && room.hostId === null)) continue;
      let free = 0;
      for (const seat of room.seats) if (seat.memberId === null && ++free === count) return room;
    }
  }

  async function allocateParty(peer, rematch) {
    const { party } = peer;
    const previous = party.room;
    requireLobby(rematch ? previous?.phase === 'finished' : !previous, 'wrong_phase');
    requireLobby(!previous?.pending.size, 'pending_effect');
    for (const member of party.members.values()) {
      requireLobby(connected(partyPresence(member)), 'disconnected');
    }
    const count = party.members.size;
    requireLobby(count <= seatDefinitions.length, 'full');
    const available = rematch ? null : await publicRoomFor(count, clock(), true);
    const room = available ?? await makeRoom('public');
    const staged = new Map();
    try {
      for (const member of party.members.values()) {
        const joined = await join(room, 'player', member.name, clock() + inviteTtlMs, standbySeat(room), member);
        staged.set(member, joined);
      }
    } catch (error) {
      const cleanup = await Promise.allSettled([...staged.values()].map(member => remove(room, member, 'revoked')));
      if (!available) await maintain(room, clock());
      throw cleanup.find(result => result.status === 'rejected')?.reason ?? error;
    }
    // Publish only after every admission succeeds. No clients can observe the
    // staged roster: all lobby commands, polls and maintenance share the queue.
    if (!available) {
      room.hostFollowsParty = true;
      setHost(room, staged.get(peer).id);
    }
    for (const [member, joined] of staged) {
      if (previous) partyPresence(member).retired = true;
      member.placement = { room, member: joined };
    }
    party.room = room;
    clearPartyInvites(party);
    if (previous) {
      void order(() => maintain(previous, clock())).catch(error =>
        console.error('Lobby room retirement failed:', error.code ?? 'unavailable'));
    }
  }

  async function admitFrom(route, data) {
    requireLobby(typeof data.attempt === 'string' && attemptPattern.test(data.attempt));
    const name = typeof data.name === 'string' ? data.name.trim() : data.name;
    const code = typeof data.code === 'string' ? data.code.trim().toUpperCase() : data.code;
    const key = hash('sha256', data.attempt);
    const fingerprint = hash('sha256', JSON.stringify([data.attempt, route, name,
      route === 'join' || route === 'party-join' ? code : route === 'match' ? data.optIn : data.visibility]));
    const attempt = attempts.get(key);
    if (attempt) {
      requireLobby(attempt.fingerprint === fingerprint, 'conflict');
      const record = attempt.session;
      requireLobby(!record.error, record.error);
      if (record.partyMember) {
        const peer = record.partyMember;
        await maintainParty(peer.party, clock());
        requireLobby(!record.error, record.error);
        touch(partyPresence(peer));
        return { state: await partyState(peer), session: peer.token };
      }
      const { room, member } = record;
      await maintain(room, clock());
      requireLobby(!record.error, record.error);
      touch(member);
      return { state: await state(room, member), session: member.token };
    }
    nameOf(name);
    const at = clock();
    if (route === 'party-create' || route === 'party-join') {
      const peer = await admitParty(route, name, code, at);
      attempts.set(key, { fingerprint, session: sessions.get(peer.token) });
      return { state: await partyState(peer), session: peer.token };
    }
    let room, role = 'player', seat, invite;
    if (route === 'join') {
      invite = findInvite(code, 'roomId', at);
      room = rooms.get(invite.roomId);
      requireLobby(room, 'invite_invalid');
      await maintain(room, at);
      requireLobby(rooms.has(room.scope.roomId) && invites.get(code) === invite, 'invite_invalid');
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
      room = await publicRoomFor(1, at) ?? await makeRoom('public');
    } else {
      requireLobby(data.visibility === 'private' || data.visibility === 'public');
      room = await makeRoom(data.visibility);
    }
    if (store) {
      // Reserve the attempt before calling the independent Room/game journal.
      // If interrupted before publication, neither this attempt nor its code
      // may dispatch an uncertain admission again.
      attempts.set(key, { fingerprint, session: { error: 'admission_failed' } });
      saveState();
    }
    let member;
    try {
      member = await join(room, role, name, invite?.expiresAt ?? clock() + inviteTtlMs,
        role === 'player' ? seat ?? standbySeat(room) : null);
    } catch (error) {
      if (store) throw new LobbyError('admission_failed');
      throw error;
    }
    attempts.set(key, { fingerprint, session: sessions.get(member.token) });
    return { state: await state(room, member), session: member.token };
  }

  function issue(target) {
    let code;
    do { code = makeCode(); } while (invites.has(code));
    const expiresAt = clock() + inviteTtlMs;
    const link = `${origin}/#${target.partyId ? 'party' : 'invite'}=${code}`;
    invites.set(code, { ...target, expiresAt, used: false });
    return { code, link, expiresAt, ...(!target.partyId && { role: target.role }) };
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

  async function partyCommand(route, data, peer, roomId) {
    const { party, placement } = peer;
    const member = partyPresence(peer);
    const active = connected(member);
    let invite;
    switch (route) {
      case 'state': break;
      case 'disconnect':
        requireLobby(active, 'disconnected');
        if (placement) await disconnect(placement.room, member, clock());
        else peer.graceUntil = clock() + graceMs;
        break;
      case 'resume':
        if (!active) {
          if (placement) await resume(placement.room, member);
          else peer.graceUntil = null;
        }
        break;
      case 'leave':
        requireLobby(party.leaderId !== peer.id || party.members.size === 1, 'leader_transfer_required');
        if (placement) {
          await remove(placement.room, member, 'revoked');
          await maintain(placement.room, clock());
        } else removeFromParty(peer, 'revoked');
        return { state: anonymous };
      default: {
        requireLobby(party.leaderId === peer.id, 'forbidden');
        requireLobby(active, 'disconnected');
        switch (route) {
          case 'party-invite':
            requireLobby(!party.room, 'wrong_phase');
            requireLobby(party.members.size < partyCapacity, 'full');
            invite = issue({ partyId: party.id });
            break;
          case 'party-transfer': transferParty(peer, data.memberId); break;
          case 'party-match':
            requireLobby(data.optIn === true, 'opt_in_required');
            await allocateParty(peer, false);
            break;
          case 'party-rematch':
            requireLobby(placement && roomId === placement.room.scope.roomId, 'stale');
            await allocateParty(peer, true);
            break;
        }
      }
    }
    touch(partyPresence(peer));
    return { state: await partyState(peer), ...(invite && { invite }) };
  }

  async function dispatch(route, data, token, roomId) {
    if (admissionRoutes.has(route)) {
      requireLobby(!token, 'conflict');
      return admitFrom(route, data);
    }
    if (!token && route === 'state') return { state: anonymous };
    const record = session(token);
    const peer = record.partyMember;
    if (peer) {
      await maintainParty(peer.party, clock());
      session(token);
      if (route.startsWith('party-') || route === 'state' || route === 'disconnect' || route === 'resume' || route === 'leave') {
        return partyCommand(route, data, peer, roomId);
      }
      requireLobby(peer.placement, 'wrong_phase');
      if (route !== 'action') requireLobby(roomId === peer.placement.room.scope.roomId, 'stale');
    } else {
      requireLobby(!route.startsWith('party-'), 'forbidden');
      await maintain(record.room, clock());
      session(token);
    }
    const { room, member } = peer?.placement ?? record;
    const active = connected(member);
    if (!['state', 'resume', 'leave', 'action'].includes(route)) requireLobby(active, 'disconnected');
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
        requireLobby(data.role === 'player' || data.role === 'spectator');
        requireLobby(data.role !== 'player' || room.phase === 'lobby', 'wrong_phase');
        invite = issue({ roomId: room.scope.roomId, role: data.role });
        break;
      case 'action': {
        const revision = Number.isSafeInteger(data.revision) && data.revision > 0 ? data.revision : null;
        const requireAction = (allowed, reason, generation = null) => {
          if (allowed) return;
          sdkHost.recordRefusal(room.scope, { reason, generation, revision });
          throw new LobbyError(reason);
        };
        requireAction(!peer || roomId === room.scope.roomId, 'stale');
        requireAction(active, 'disconnected');
        requireAction(member.role === 'player', 'forbidden');
        requireAction(room.phase === 'playing', 'wrong_phase');
        requireAction(legacyTurns
          ? Number.isSafeInteger(data.turn) && typeof data.choice === 'string'
          : revision !== null, 'malformed');
        const { result } = await member.client.request('snapshot', {});
        requireAction(result.authority, 'forbidden');
        requireAction(legacyTurns ? data.turn === result.public.turn : revision === result.revision, 'stale', result.authority.generation);
        try { action = await play(room, member, result, data.choice, data.attemptId); }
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
    touch(member);
    return { state: peer ? await partyState(peer) : await state(room, member), ...(invite && { invite }), ...(action && { action }) };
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
      const data = fields ? await body(request, fields, sdkHost.decodeJson, route === 'action' && !legacyTurns) : null;
      await order(() => dispatch(route, data, token, request.headers['x-bagle-room']), reply => {
        if (!response.destroyed) json(response, 200, reply);
      });
    } catch (error) {
      const code = errors.has(error.code) ? error.code : 'unavailable';
      if (!response.destroyed) json(response, errors.get(code), { error: code });
    }
  }

  try {
    if (storageDirectory !== undefined) {
      store = openLobbyStore(storageDirectory, JSON.stringify([
        1, build, selection, seatDefinitions, legacyTurns, privateEvent, graceMs, idleMs,
        inviteTtlMs, spectatorDelayMs, spectatorCapacity, partyCapacity,
      ]));
      loadState(store.load());
    }
    sdkHost = createRoomHost({
      clock, tickMs: 0, idleMs: Number.MAX_SAFE_INTEGER,
      // The lobby owns player expiry. Room must not start a second, shorter
      // countdown when the private in-process carrier is lost on restart.
      graceMs: store ? Number.MAX_SAFE_INTEGER : graceMs,
      ...(store && { filename: joinPath(storageDirectory, 'rooms.sqlite') }),
      games: [{ ...definition, exchange(context) {
        const roomId = context.scope.roomId;
        const exchange = definition.exchange({
          ...context, startedAt: () => starts.get(roomId) ?? null,
          memberLabel: id => rooms.get(roomId)?.members.get(id)?.name,
        });
        if (!store) return exchange;
        return Promise.resolve(exchange).then(wire => (request, signal) => {
          if (request.op === 'membership' && request.data.change === 'join') {
            // Room allocates its member ID before notifying the game. If it
            // commits without publishing the lobby join, restart can undo it.
            stageMembership(roomId, request.data.memberId, joining.get(roomId), '');
          }
          return wire(request, signal);
        });
      } }],
    });
    carrier = await listenLoopback(sdkHost, { includeProjection: projectedPoll });
    if (store) {
      const at = clock();
      const interrupted = Map.groupBy(store.work(), work => work.roomId);
      for (const room of rooms.values()) {
        const id = room.scope.roomId;
        await recoverRoom(room, at, interrupted.get(id));
        interrupted.delete(id);
      }
      // A room created for an unpublished party allocation has no lobby
      // roster yet, but its Room and game journals may have accepted joins.
      for (const [roomId, work] of interrupted) {
        const scope = { ...build, roomId };
        await sdkHost.restore(scope);
        for (const member of work) await leaveDurably({ scope }, { ...member, cursor: null, retired: true });
        const operator = roomClient('host', randomUUID(), scope);
        try { await operator.request('close', {}, scope); }
        finally { await operator.disconnect(); }
        await onRoomClose?.(scope);
      }
      for (const party of parties.values()) if (!party.room) await maintainParty(party, at);
      saveState();
    }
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
            for (const party of parties.values()) if (!party.room) await maintainParty(party, at);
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
    finally {
      try { await sdkHost?.shutdown(); }
      finally { store?.close(); }
    }
    throw error;
  }

  return Object.freeze({
    url: origin,
    inspectRoom(roomId) {
      const room = rooms.get(roomId);
      requireLobby(room, 'not_found');
      return sdkHost.inspectRoom(room.scope);
    },
    close() {
      closing ??= (async () => {
        clearInterval(timer);
        const stopped = new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
        server.closeAllConnections();
        await stopped;
        await tail;
        try { await carrier.close(); }
        finally {
          try { await sdkHost.shutdown(); }
          finally { store?.close(); }
        }
      })();
      return closing;
    },
  });
}
