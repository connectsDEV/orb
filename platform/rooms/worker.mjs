import { randomUUID } from 'node:crypto';
import { routePartykitRequest, Server } from 'partyserver';
import { MAX_MESSAGE_BYTES, ROOM_VERSION, RoomError, check, decode, fields, id, int, requestValid } from '../room/protocol.mjs';
import { byteLength, permitsRequest, roomName, roomScope } from './address.mjs';
import { carrier, DurableRoom, failure, validGrant } from './durable-room.mjs';

const route = /^\/parties\/room\/([A-Za-z0-9_-]+)$/;
const controlRoute = /^\/rooms\/([A-Za-z0-9_-]+)\/(command|admit|drain|activate|fixture)$/;
const headers = { 'Cache-Control': 'no-store' };
const json = (body, status = 200) => Response.json(body, { status, headers });
const fail = (status, error) => json({ error }, status);
const tokenValid = token => typeof token === 'string' && token.length > 0 && token.length <= 1024;
const httpsOrigin = value => {
  try { const url = new URL(value); return url.protocol === 'https:' && url.origin === value; }
  catch { return false; }
};
const nameValid = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(value);

function textFrame(text) {
  check(typeof text === 'string' && text.length <= MAX_MESSAGE_BYTES && byteLength(text) <= MAX_MESSAGE_BYTES);
  return decode(text);
}

async function readJson(request) {
  check(request.headers.get('Content-Type')?.split(';', 1)[0] === 'application/json' && request.body);
  const reader = request.body.getReader();
  const utf8 = new TextDecoder('utf-8', { fatal: true });
  let total = 0, text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_MESSAGE_BYTES) { await reader.cancel(); throw new RoomError('malformed'); }
      text += utf8.decode(value, { stream: true });
    }
    return decode(text + utf8.decode());
  } catch (error) {
    if (error instanceof TypeError) throw new RoomError('malformed');
    throw error;
  } finally { reader.releaseLock(); }
}

function safeClose(connection, code, reason) {
  try { connection.close(code, reason); } catch { /* The carrier already dropped. */ }
}

// A hibernatable socket closed during onConnect may never deliver its close
// frame through the upgrade. Refuse outside the object, without a room slot.
function refuseUpgrade() {
  const [client, server] = Object.values(new WebSocketPair());
  server.accept();
  server.close(1013, 'Room unavailable');
  return new Response(null, { status: 101, webSocket: client });
}

/** Bound entry for a creator's reviewed HTTPS Worker, not a loopback fallback. */
export function createBoundPartyRooms({ serverOrigin, browserOrigins = [], ...options }) {
  if (!httpsOrigin(serverOrigin) || !browserOrigins.every(httpsOrigin)) throw new TypeError('Expected explicit HTTPS origins');
  const policy = { mode: 'bound', serverOrigin, browserOrigins: [...browserOrigins] };
  return createPartyRooms({ ...options, originPolicy: () => policy, fixtureProbe: false });
}

/** Use reviewed build definitions and a trusted, room-scoped credential resolver. */
export function createPartyRooms({ originPolicy, authenticate, openGame, graceMs = 15_000,
  idleMs = 60_000, exchangeTimeoutMs = 1000, maxSockets = 32, maxQueue = 32, fixtureProbe = false } = {}) {
  check([originPolicy, authenticate, openGame].every(callback => typeof callback === 'function') &&
    [graceMs, idleMs, exchangeTimeoutMs, maxSockets, maxQueue].every(n => int(n, 1)));

  async function authorize(token, scope, env, roles, ctx) {
    check(tokenValid(token), 'forbidden');
    const grant = await authenticate(token, scope, env, ctx);
    check(validGrant(grant, Date.now()) && roles.includes(grant.role), 'forbidden');
    return grant;
  }

  class RoomServer extends Server {
    static options = { hibernate: true };
    #sockets = new Map();
    #room;
    #accepted = new Set();
    #scope;

    async fetch(request) {
      const opening = request.headers.get('Upgrade')?.toLowerCase() === 'websocket';
      const key = opening ? new URL(request.url).searchParams.get('_pk') : null;
      try {
        const response = await super.fetch(request);
        // The pinned library can produce a separate 101 with a raw stack on setup failure.
        // Only forward an upgrade that actually reached our own accepted connection hook.
        if (opening && (!this.#accepted.delete(key) || !this.#sockets.has(key))) return fail(503, 'unavailable');
        return response.status >= 500 ? fail(503, 'unavailable') : response;
      } catch {
        return fail(503, 'unavailable');
      } finally { this.#accepted.delete(key); }
    }

    #socket(connection, link, expiresAtMs) {
      return { link, expiresAtMs, close: (code, reason) => safeClose(connection, code, reason) };
    }

    async onStart() {
      this.#scope = roomScope(this.name);
      check(this.#scope, 'forbidden');
      const expired = [];
      for (const connection of this.getConnections()) {
        const link = carrier(connection.state, this.#scope);
        if (!link || link.disconnectedAt !== undefined) {
          if (link?.memberId) expired.push(link);
          safeClose(connection, 1008, 'Authorization expired');
          continue;
        }
        this.#sockets.set(connection.id, this.#socket(connection, link, link.context.expiresAtMs));
      }
      this.#room = new DurableRoom({ scope: this.#scope, storage: this.ctx.storage,
        openGame: scope => openGame(scope, this.env, this.ctx), sockets: this.#sockets,
        graceMs, idleMs, exchangeTimeoutMs, maxQueue, onStorageFailure: () => this.ctx.abort('Room storage unavailable') });
      await this.#room.start(expired);
    }

    async onConnect(connection) {
      try {
        await this.#room.order(async () => {
          const room = await this.#room.existing();
          check(!room.state.draining && !room.state.closed && this.#sockets.size < maxSockets, 'unavailable');
          this.#sockets.set(connection.id, this.#socket(connection, null, Date.now() + 5000));
          await this.#room.schedule();
        });
      } catch {
        this.#sockets.delete(connection.id);
        safeClose(connection, 1013, 'Room unavailable');
      }
      this.#accepted.add(connection.id);
    }

    async onMessage(connection, message) {
      let correlation;
      try {
        await this.#room.order(async () => {
          const socket = this.#sockets.get(connection.id);
          check(socket && socket.expiresAtMs > Date.now(), 'forbidden');
          const frame = textFrame(message);
          if (!socket.link) {
            check(fields(frame, ['op', 'token']) && frame.op === 'authenticate', 'forbidden');
            const grant = await authorize(frame.token, this.#scope, this.env, ['participant'], this.ctx);
            socket.link = { context: grant, scope: null, memberId: null, fenced: false };
            socket.expiresAtMs = grant.expiresAtMs;
            connection.setState({ grant, memberId: null, epoch: 0, authority: null, lastFrame: -1 });
            await this.#room.schedule();
            connection.send('{"op":"authenticated"}');
            return;
          }
          if (fixtureProbe && originPolicy(this.env).mode === 'loopback' && fields(frame, ['op', 'nonce']) &&
            frame.op === 'probe' && typeof frame.nonce === 'string' && frame.nonce.length > 0 && frame.nonce.length <= 64) {
            const probe = await this.#room.fixture({ op: 'probe' });
            connection.send(JSON.stringify({ ...probe, nonce: frame.nonce, scope: this.#scope, connectionId: connection.id,
              memberId: socket.link.memberId, epoch: this.#room.attachment(socket.link)?.epoch ?? null }));
            return;
          }
          check(typeof frame?.id === 'string' && frame.id.length > 0 && frame.id.length <= 128);
          correlation = frame.id;
          let messages;
          if (fields(frame, ['id', 'request'])) {
            const request = requestValid(frame.request);
            check(request.op !== 'create', 'forbidden');
            messages = await this.#room.command(socket.link, request);
          } else {
            check(fields(frame, ['id', 'poll']) && frame.poll === true);
            messages = await this.#room.poll(socket.link);
          }
          const saved = this.#room.attachment(socket.link);
          if (saved) connection.setState(saved);
          connection.send(JSON.stringify({ id: correlation, messages }));
        });
      } catch (error) {
        if (!this.#sockets.get(connection.id)?.link) {
          if (error?.code === 'unavailable') {
            safeClose(connection, 1013, 'Room unavailable');
          } else {
            try { connection.send('{"op":"authenticate","error":"forbidden"}'); } catch { /* Carrier is gone. */ }
            safeClose(connection, 1008, 'Authorization refused');
          }
        } else if (!correlation) safeClose(connection, error?.code === 'unavailable' ? 1013 : 1008, 'Carrier unavailable');
        else {
          try { connection.send(JSON.stringify({ id: correlation, messages: [failure(error)] })); } catch { /* Reconcile on resume. */ }
        }
      }
    }

    async onClose(connection, code) {
      // An empty close frame is reported as 1005, which PartyServer cannot echo.
      if (code === 1005) safeClose(connection, 1000, '');
      if (!this.#sockets.has(connection.id)) return;
      await this.#room.order(async () => {
        const socket = this.#sockets.get(connection.id);
        this.#sockets.delete(connection.id);
        await this.#room.disconnect(socket?.link, socket?.expiresAtMs);
      }, false);
    }

    onError(connection) { return this.onClose(connection); }
    onAlarm() { return this.#room.order(() => this.#room.alarm(), false); }

    async onRequest(request) {
      try {
        const path = new URL(request.url).pathname.split('/').at(-1);
        const token = /^Bearer (\S+)$/.exec(request.headers.get('Authorization') ?? '')?.[1];
        const grant = await authorize(token, this.#scope, this.env, path === 'command' ? ['host', 'game'] : ['host'], this.ctx);
        const body = await readJson(request);
        return await this.#room.order(async () => {
          check(grant.expiresAtMs > Date.now(), 'forbidden');
          if (path === 'create') {
            const value = requestValid(body);
            check(value.op === 'create');
            return json({ messages: [await this.#room.create(value.data)] }, 201);
          }
          if (path === 'command') {
            const value = requestValid(body);
            check(value.op !== 'create' && (grant.role === 'game' ? value.op === 'acknowledge' : value.op !== 'acknowledge'), 'forbidden');
            const link = { context: grant, scope: this.#scope, memberId: null, fenced: false };
            return json({ messages: await this.#room.command(link, value) });
          }
          if (path === 'admit') {
            check(fields(body, ['principal', 'expiresAtMs']) && nameValid(body.principal) && int(body.expiresAtMs));
            return json({ admission: await this.#room.admit(body) });
          }
          if (path === 'fixture') {
            check(originPolicy(this.env).mode === 'loopback', 'forbidden');
            return json({ result: await this.#room.fixture(body) });
          }
          check(['drain', 'activate'].includes(path) && fields(body, []));
          await this.#room.drain(path === 'drain');
          return json({});
        });
      } catch (error) {
        const reply = failure(error);
        return json({ messages: [reply] }, reply.error === 'forbidden' ? 403 : reply.error === 'unavailable' ? 503 : 400);
      }
    }
  }

  return { RoomServer, fetch: async (request, env, ctx) => {
    try {
      if (!permitsRequest(request, originPolicy(env))) return fail(403, 'forbidden');
      const url = new URL(request.url);
      const ws = route.exec(url.pathname);
      const control = controlRoute.exec(url.pathname);
      const forward = new Headers();
      let body;
      if (ws && request.method === 'GET' && request.headers.get('Upgrade')?.toLowerCase() === 'websocket') {
        if (!roomScope(ws[1]) || [...url.searchParams.keys()].some(key => key !== '_pk')) return fail(400, 'malformed');
        for (const name of ['Upgrade', 'Connection', 'Sec-WebSocket-Key', 'Sec-WebSocket-Version', 'Sec-WebSocket-Protocol', 'Origin']) {
          const value = request.headers.get(name);
          if (value !== null) forward.set(name, value);
        }
        url.search = '';
        url.searchParams.set('_pk', randomUUID());
      } else if (!url.search && request.method === 'POST' && (control || url.pathname === '/rooms')) {
        forward.set('Content-Type', 'application/json');
        const token = request.headers.get('Authorization');
        if (token !== null) forward.set('Authorization', token);
        const value = await readJson(request);
        if (control) {
          check(roomScope(control[1]));
          url.pathname = `/parties/room/${control[1]}/${control[2]}`;
          body = JSON.stringify(value);
        } else {
          check(fields(value, ['projectId', 'buildId', 'gameId', 'definitionVersion']) && [value.gameId, value.definitionVersion].every(id));
          const { projectId, buildId, gameId, definitionVersion } = value;
          const scope = { projectId, buildId, roomId: randomUUID() };
          const name = roomName(scope);
          await authorize(/^Bearer (\S+)$/.exec(token ?? '')?.[1], scope, env, ['host']);
          url.pathname = `/parties/room/${name}/create`;
          body = JSON.stringify({ version: ROOM_VERSION, op: 'create', data: { gameId, definitionVersion } });
        }
      } else return fail(404, 'not_found');
      // cf exposes this Worker's own namespace as a callable loopback binding.
      // PartyServer discovers only object-valued namespaces.
      const namespace = env.Room ?? ctx.exports.RoomServer;
      const Room = typeof namespace === 'function' ? {
        idFromName: name => namespace.idFromName(name),
        get: (id, options) => namespace.get(id, options),
      } : namespace;
      const response = await routePartykitRequest(new Request(url, { method: request.method, headers: forward, body }),
        { Room }, { routingRetry: false });
      if (ws && response?.status === 503) return refuseUpgrade();
      return response ?? fail(404, 'not_found');
    } catch (error) {
      const code = error instanceof TypeError ? 'malformed' : failure(error).error;
      return fail(code === 'forbidden' ? 403 : code === 'malformed' ? 400 : 503, code);
    }
  } };
}
