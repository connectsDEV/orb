import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import {
  MAX_MESSAGE_BYTES, ROOM_VERSION, RoomError, canonical, check, decode, errorCodes, fields, id, int,
  outcomeValid, requestValid, scopeEqual, scopeValid,
} from './protocol.mjs';
import { createRoomClient } from './client.mjs';
import { Room, envelope, guardOf, newState } from './room.mjs';
import { bindingId, gameDefinition } from './definition.mjs';
import { openStore } from './store.mjs';

const controls = new WeakMap();
const token = () => randomBytes(32).toString('base64url');
const wireCode = error => error instanceof RoomError && errorCodes.has(error.code) ? error.code : 'unavailable';

function carrierOrder(connection, work) {
  const operation = connection.tail.then(work);
  connection.tail = operation.catch(() => {});
  return operation;
}

export function createRoomHost({ filename = ':memory:', clock = Date.now, graceMs = 15_000, idleMs = 60_000,
  tickMs = clock === Date.now ? 50 : 0, exchangeTimeoutMs = 1000, games } = {}) {
  check(id(filename) && typeof clock === 'function' && int(graceMs, 1) && int(idleMs, 1) && int(tickMs) &&
    int(exchangeTimeoutMs, 1) && exchangeTimeoutMs <= 2 ** 31 - 1 && Array.isArray(games) && games.length > 0);
  const definitions = new Map();
  for (const game of games) {
    const definition = gameDefinition(game);
    const key = bindingId(definition.public);
    check(!definitions.has(key));
    definitions.set(key, definition);
  }
  const store = openStore(filename);
  const options = { store, clock, graceMs, idleMs, exchangeTimeoutMs };
  const rooms = new Map();
  const attempts = new WeakMap();
  const opening = new Map();
  const updating = new Set();
  let shutdown;
  const now = () => { const time = clock(); check(int(time), 'unavailable'); return time; };
  const timer = tickMs === 0 ? null : setInterval(() => {
    for (const room of rooms.values()) {
      if (!room.ready || updating.has(room) || (room.state.closed && !room.needsCleanup())) continue;
      updating.add(room);
      void room.order(() => room.settleClock()).finally(() => updating.delete(room)).catch(() => {});
    }
  }, tickMs);
  timer?.unref();

  function existing(scope) {
    check(!shutdown, 'closed');
    check(scopeValid(scope));
    const room = rooms.get(scope.roomId);
    if (!room) {
      check(!store.load(scope), 'unavailable');
      throw new RoomError('forbidden');
    }
    check(scopeEqual(room.scope, scope), 'forbidden');
    return room;
  }

  function recordAttempt(room, attempt) {
    let rows = attempts.get(room);
    if (!rows) attempts.set(room, rows = []);
    if (rows.length === 128) rows.shift();
    rows.push(attempt);
  }

  function evidence(scope, query) {
    check(!shutdown, 'closed');
    check(scopeValid(scope));
    const room = rooms.get(scope.roomId);
    if (room ? !scopeEqual(scope, room.scope) : !store.load(scope)) return null;
    const row = query();
    return row ? { ...scope, memberId: row.member_id, seatId: row.seat_id, generation: row.generation,
      revision: row.revision, submissionId: row.submission_id, status: row.status } : null;
  }

  function scopedPermission(connection, scope) {
    const { context } = connection;
    check(context.projectId === scope.projectId && context.buildId === scope.buildId &&
      (!context.scope || scopeEqual(context.scope, scope)) && (!connection.scope || scopeEqual(connection.scope, scope)), 'forbidden');
  }

  async function create(connection, request) {
    check(connection.context.role === 'host' && !connection.context.scope && !connection.scope, 'forbidden');
    const definition = definitions.get(bindingId(connection.context));
    check(definition?.public.gameId === request.data.gameId &&
      definition.public.definitionVersion === request.data.definitionVersion, 'unsupported_game');
    const scope = { projectId: definition.public.projectId, buildId: definition.public.buildId, roomId: randomUUID() };
    const prepareCreate = connection.prepareCreate;
    connection.prepareCreate = undefined;
    if (prepareCreate) prepareCreate(Object.freeze({ ...scope }));
    const room = new Room({ state: newState(scope, definition), tick: 0, time: now() }, definition, options);
    const job = room.order(() => room.create());
    opening.set(scope.roomId, job);
    try {
      const result = await job;
      rooms.set(scope.roomId, room);
      connection.scope = scope;
      return [envelope(room.time, room.tick, scope, { result })];
    } finally {
      opening.delete(scope.roomId);
    }
  }

  const host = Object.freeze({
    decodeJson: decode,
    permissionKey: guardOf,
    admit(scope, principal, expiresAtMs) {
      const room = existing(scope);
      check(room.ready && !room.state.closed, 'closed');
      check(id(principal) && int(expiresAtMs));
      const time = room.nextTime();
      check(expiresAtMs > time, 'expired');
      room.expireAdmission(time);
      const admission = token();
      room.admissions.set(admission, { principal, expiresAtMs });
      return admission;
    },
    advance(scope) {
      const room = existing(scope);
      return room.order(() => room.settleClock(true));
    },
    seatAuthority(scope, seatId) {
      const room = existing(scope);
      check(id(seatId));
      return room.order(async () => {
        await room.settleClock();
        const seat = room.state.seats.get(seatId);
        if (room.state.closed || !seat?.memberId || !room.members.get(seat.memberId)?.connection) return null;
        return { seatId, generation: seat.generation };
      });
    },
    surrenderSeat(scope, request) {
      const room = existing(scope);
      check(fields(request, ['memberId', 'principal', 'seatId', 'generation', 'surrenderId'], ['recipient']));
      const { memberId, principal, seatId, generation, surrenderId, recipient } = request;
      check([memberId, principal, seatId, surrenderId].every(id) && int(generation, 1));
      if (Object.hasOwn(request, 'recipient')) {
        check(fields(recipient, ['memberId', 'expiresAtMs']) && id(recipient.memberId) && int(recipient.expiresAtMs));
      }
      const toMemberId = recipient?.memberId, expiresAtMs = recipient?.expiresAtMs;
      return room.order(async () => {
        check(room.ready && !room.state.closed, 'closed');
        await room.settleClock();
        const member = room.state.members.get(memberId);
        check(member?.principal === principal && room.members.get(memberId)?.connection, 'forbidden');
        const seat = room.state.seats.get(seatId);
        check(seat?.memberId === memberId && seat.generation === generation, 'revoked');
        if (recipient) room.checkOfferRecipient(toMemberId, memberId, expiresAtMs);
        const binding = { seatId, generation };
        room.startRevoke(memberId, binding, false);
        seat.surrender = { generation, surrenderId, memberId };
        room.save(); // The displacement and its attribution are one durable cut.
        return room.revoke(null, binding);
      });
    },
    surrenderedSeat(scope, locator) {
      const room = existing(scope);
      check(fields(locator, ['seatId', 'generation', 'surrenderId']));
      const { seatId, generation, surrenderId } = locator;
      check(id(seatId) && int(generation, 1) && id(surrenderId));
      return room.order(() => {
        const snapshot = store.load(scope);
        check(snapshot, 'unavailable');
        const matches = surrender => surrender?.generation === generation && surrender.surrenderId === surrenderId;
        if (matches(snapshot.state.seats.get(seatId)?.surrender)) return true;
        check(!matches(room.state.seats.get(seatId)?.surrender), 'unavailable');
        return false;
      });
    },
    offerAfterSurrender(scope, request) {
      const room = existing(scope);
      check(fields(request, ['seatId', 'generation', 'surrenderId', 'memberId', 'expiresAtMs']));
      const { seatId, generation, surrenderId, memberId, expiresAtMs } = request;
      check([seatId, surrenderId, memberId].every(id) && int(generation, 1) && int(expiresAtMs));
      return room.order(async () => {
        check(room.ready && !room.state.closed, 'closed');
        await room.settleClock();
        const seat = room.state.seats.get(seatId), surrender = seat?.surrender;
        check(seat?.generation === generation && seat.memberId === null && surrender?.generation === generation &&
          surrender.surrenderId === surrenderId && id(surrender.memberId), 'revoked');
        return room.offer({ seatId, memberId, expiresAtMs }, surrender);
      });
    },
    checkpoint(scope) {
      const room = existing(scope);
      return room.order(async () => { await room.settleClock(); return room.checkpoint(); });
    },
    async restore(scope) {
      check(!shutdown, 'closed');
      check(scopeValid(scope));
      check(!rooms.has(scope.roomId) && !opening.has(scope.roomId), 'conflict');
      const snapshot = store.load(scope);
      check(snapshot, 'forbidden');
      const definition = definitions.get(bindingId(scope));
      check(definition && definition.stamp === snapshot.state.definitionStamp, 'unsupported_game');
      const room = new Room(snapshot, definition, options);
      const job = room.order(() => room.restore());
      opening.set(scope.roomId, job);
      try { await job; rooms.set(scope.roomId, room); }
      finally { opening.delete(scope.roomId); }
    },
    acknowledge(scope, submissionId, outcome) {
      const room = existing(scope);
      check(id(submissionId) && outcomeValid(outcome));
      return room.order(() => room.acknowledge(submissionId, outcome));
    },
    reconcile(scope, submissionId) {
      const room = existing(scope);
      check(id(submissionId));
      // Order the read after submission, but never hold the whole room queue
      // while the game looks up one seat's receipt. Serialize settlement again.
      return room.order(() => ({ lookup: room.lookup(submissionId) })).then(({ lookup }) => lookup).then(result => {
        check(!shutdown, 'closed');
        return room.order(() => {
          const row = store.byId(scope, submissionId);
          if (row.status !== 'proposed') {
            check(result.status === 'proposed' || result.status === row.status, 'conflict');
            return { submissionId, status: row.status };
          }
          if (result.status === 'proposed') return result;
          return room.acknowledge(submissionId, result.status);
        });
      });
    },
    recordRefusal(scope, { generation, revision, reason }) {
      const room = existing(scope);
      check((generation === null || int(generation, 1)) && (revision === null || int(revision)) &&
        ['stale', 'disconnected', 'wrong_phase', 'forbidden', 'malformed'].includes(reason));
      recordAttempt(room, { actionId: randomUUID(), atMs: now(), generation, revision,
        submissionId: null, proposal: 'refused', reason, source: 'lobby' });
    },
    inspectRoom(scope) {
      const room = existing(scope);
      const rows = () => {
        check(!shutdown, 'closed');
        return attempts.get(room) ?? [];
      };
      function describe(attempt) {
        const { submissionId } = attempt;
        const outcome = submissionId && store.byId(room.scope, submissionId)?.status;
        const receipt = outcomeValid(outcome) ? { submissionId, status: outcome } : null;
        return { ...room.scope, ...attempt, receipt,
          effect: receipt?.status ?? (submissionId || attempt.reason === 'unavailable' ? 'unknown' : 'not_sent') };
      }
      return Object.freeze({
        timeline: () => rows().map(describe),
        async reconcile(actionId) {
          const attempt = rows().find(row => row.actionId === actionId);
          check(attempt, 'forbidden');
          if (attempt.submissionId) await host.reconcile(room.scope, attempt.submissionId);
          return describe(attempt);
        },
      });
    },
    evidence(scope, submissionId) {
      check(id(submissionId));
      return evidence(scope, () => store.byId(scope, submissionId));
    },
    evidenceByKey(scope, locator) {
      check(fields(locator, ['memberId', 'seatId', 'generation', 'key']) && id(locator.memberId) && id(locator.seatId) &&
        int(locator.generation, 1) && id(locator.key));
      return evidence(scope, () => store.byKey(scope, locator));
    },
    shutdown() {
      shutdown ??= (async () => {
        clearInterval(timer);
        await Promise.allSettled(opening.values());
        await Promise.all([...rooms.values()].map(room => room.order(() => {
          for (const [memberId, live] of room.members) if (live.connection) room.detach(memberId);
        })));
        rooms.clear();
        store.close();
      })();
      return shutdown;
    },
  });

  controls.set(host, {
    context(context, prepareCreate) {
      check(fields(context, ['role', 'principal', 'projectId', 'buildId'], ['scope']) &&
        ['host', 'participant', 'game'].includes(context.role) && [context.principal, context.projectId, context.buildId].every(id));
      check(context.scope === undefined || (scopeValid(context.scope) && context.scope.projectId === context.projectId && context.scope.buildId === context.buildId));
      check(context.role !== 'game' || scopeValid(context.scope));
      check(prepareCreate === undefined ||
        (typeof prepareCreate === 'function' && context.role === 'host' && context.scope === undefined));
      check(definitions.has(bindingId(context)), 'forbidden');
      const copy = structuredClone(context);
      return { context: copy, scope: context.role === 'participant' ? null : copy.scope ?? null, prepareCreate,
        memberId: null, fenced: false, disconnected: false, tail: Promise.resolve() };
    },
    error(error) { const time = clock(); return envelope(int(time) ? time : 0, 0, null, { error: wireCode(error) }); },
    command(connection, text, deliver) {
      return carrierOrder(connection, async () => {
        check(!shutdown, 'closed');
        check(!connection.disconnected, 'forbidden');
        const request = requestValid(decode(text));
        if (request.op === 'create') {
          deliver(await create(connection, request));
          return;
        }
        scopedPermission(connection, request.scope);
        if (connection.context.role !== 'participant') check(connection.scope, 'forbidden');
        const room = existing(request.scope);
        // Hand off authorized bytes inside the same order that fences the carrier and lease.
        await room.order(async () => {
          const messages = await room.command(connection, request);
          if (request.op === 'action' && connection.memberId) {
            // Record before transport delivery. Never retain caller-controlled text, even a rejected seat or key.
            const reply = messages.at(-1);
            const { generation, revision } = request.data;
            recordAttempt(room, { actionId: reply.messageId, atMs: reply.serverTimeMs, generation, revision, source: 'room',
              submissionId: reply.result?.submissionId ?? null, proposal: reply.result?.status ?? 'refused',
              reason: reply.error ?? null });
          }
          deliver(messages);
        });
      });
    },
    poll(connection, deliver, includeProjection) {
      return carrierOrder(connection, () => {
        check(connection.scope && connection.memberId, 'forbidden');
        const room = existing(connection.scope);
        return room.order(async () => deliver(await room.poll(connection, includeProjection)));
      });
    },
    disconnect(connection) {
      return carrierOrder(connection, () => {
        connection.disconnected = true;
        if (!connection.scope || !connection.memberId || shutdown) return;
        const room = existing(connection.scope);
        return room.order(() => {
          if (room.members.get(connection.memberId)?.connection === connection) room.detach(connection.memberId);
        });
      });
    },
  });
  return host;
}

/** Bind one authenticated principal without opening a socket. Only the trusted host supplies context. */
export function connectLocal(host, context, onEvent) {
  const control = controls.get(host);
  check(control);
  const connection = control.context(context);
  // Use the same wire codec, cursor and reply checks as a remote peer. Neither
  // the URL nor the transport token leaves this private client.
  return createRoomClient({ url: 'http://127.0.0.1', token: token(), onEvent,
    async fetch({ pathname }, { body }) {
      if (pathname === '/disconnect') {
        await control.disconnect(connection);
        return new Response(null, { status: 204 });
      }
      let response;
      const deliver = (messages, status = 200) => {
        const text = messages.map(message => `${JSON.stringify(message)}\n`).join('');
        response = new Response(text, { status, headers: { 'Content-Type': 'application/x-ndjson' } });
      };
      try {
        if (pathname === '/events') await control.poll(connection, deliver);
        else {
          check(Buffer.byteLength(body) <= MAX_MESSAGE_BYTES);
          await control.command(connection, body, deliver);
        }
      } catch (error) { deliver([control.error(error)], 400); }
      return response;
    },
  });
}

// Transport-private authentication. An HTTP request carries one JSON command; the
// paired NDJSON response ends with the reply, preceded only by authorized catch-up.
// GET /events polls the same delivery stream. Neither endpoint accepts a principal.
export async function listenLoopback(host, { includeProjection = false } = {}) {
  const control = controls.get(host);
  check(control);
  const sessions = new Map();
  let closing;
  const server = createServer(async (req, res) => {
    const origin = req.headers.origin;
    const address = server.address();
    const authorizedOrigin = origin && /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::[0-9]+)?$/.test(origin);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (authorizedOrigin) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    }
    try {
      check(!closing && address && req.headers.host === `127.0.0.1:${address.port}` && (!origin || authorizedOrigin), 'forbidden');
      const method = req.method;
      const path = req.url;
      check(path === '/command' || path === '/events' || path === '/disconnect', 'forbidden');
      if (method === 'OPTIONS' && authorizedOrigin) {
        res.writeHead(204, { 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' }).end();
        return;
      }
      const match = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization ?? '');
      const connection = match ? sessions.get(match[1]) : null;
      check(connection, 'forbidden');
      if (method === 'POST' && path === '/disconnect') {
        sessions.delete(match[1]);
        await control.disconnect(connection);
        res.writeHead(204).end();
        return;
      }
      const deliver = messages => { if (!res.destroyed) send(res, 200, messages); };
      if (method === 'POST' && path === '/command') {
        const text = await body(req);
        await control.command(connection, text, deliver);
      } else if (method === 'GET' && path === '/events') await control.poll(connection, deliver, includeProjection);
      else throw new RoomError('malformed');
    } catch (error) {
      if (!res.destroyed) send(res, 400, [control.error(error)]);
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}`;
  return Object.freeze({
    url,
    credential(context, prepareCreate) {
      check(!closing, 'closed');
      const connection = control.context(context, prepareCreate);
      const credential = token();
      sessions.set(credential, connection);
      return credential;
    },
    close() {
      closing ??= (async () => {
        const stopped = new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
        server.closeAllConnections();
        await stopped;
        const connections = [...sessions.values()];
        sessions.clear();
        await Promise.all(connections.map(connection => control.disconnect(connection)));
      })();
      return closing;
    },
  });
}

async function body(req) {
  check(req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() === 'application/json');
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let text = '';
  let size = 0;
  try {
    for await (const chunk of req) {
      size += chunk.length;
      check(size <= MAX_MESSAGE_BYTES);
      text += decoder.decode(chunk, { stream: true });
    }
    return text + decoder.decode();
  } catch { throw new RoomError('malformed'); }
}

function send(res, status, messages) {
  res.writeHead(status, { 'Content-Type': 'application/x-ndjson; charset=utf-8' });
  for (const message of messages) res.write(`${JSON.stringify(message)}\n`);
  res.end();
}

export { ROOM_VERSION };