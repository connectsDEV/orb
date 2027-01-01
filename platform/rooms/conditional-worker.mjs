// Local operator rehearsal only. The public application modules remain
// byte-for-byte separate; this carrier does not confer deployment authority.
import { DurableObject } from 'cloudflare:workers';
import { definition } from './server.mjs';
import { MAX_MESSAGE_BYTES, ROOM_VERSION, RoomError, fields, id, int } from '../room/protocol.mjs';
import { conditionalObject, objectTokenValid } from './conditional-object.mjs';
import { openConditionalWorkerRoom } from './recoverable-game.mjs';

const scope = Object.freeze({ projectId: 'bellwake', buildId: 'bellwake-2', roomId: 'recovery' });
const unavailable = () => new Response(null, { status: 503 });
const denied = () => new Response(null, { status: 403 });
const valid = (grant, env) => fields(grant, ['token','principal','expiresAtMs']) && grant.token === env.PLAYER &&
  id(grant.principal) && int(grant.expiresAtMs) && Date.now() < grant.expiresAtMs && grant.expiresAtMs <= Number(env.EXPIRES);

// The trial controller alone uses this endpoint. Block browser origins, keep
// control credentials off the public socket and never route arbitrary paths.
export default {
  async fetch(request, env) {
    const { hostname, pathname, search } = new URL(request.url);
    if (hostname !== '127.0.0.1' || search || request.headers.has('Origin') || request.headers.has('Cookie') ||
        ![env.CONTROL, env.PLAYER, env.OBJECT].every(objectTokenValid) || new Set([env.CONTROL, env.PLAYER, env.OBJECT]).size !== 3 ||
        !int(Number(env.EXPIRES)) || Date.now() >= Number(env.EXPIRES)) return denied();
    if (pathname === '/play') {
      if (request.method !== 'GET' || request.headers.has('Authorization') || request.headers.get('Upgrade') !== 'websocket') return denied();
    } else if (request.headers.get('Authorization') !== `Bearer ${env.CONTROL}` ||
        !(pathname === '/control' && request.method === 'POST' || pathname === '/status' && request.method === 'GET')) return denied();
    return env.HOST.getByName(scope.roomId).fetch(request);
  },
};

export class ConditionalHost extends DurableObject {
  room;
  clients = new Set();
  failed = false;

  interrupt() {
    this.failed = true;
    for (const client of this.clients) client.close(4000, 'authority interrupted');
    this.clients.clear();
  }

  async fetch(request) {
    if (this.failed) return unavailable();
    const path = new URL(request.url).pathname;
    try {
      if (path === '/play') return this.room ? this.play() : unavailable();
      if (path === '/status') return this.room ? this.status() : unavailable();
      const text = await request.text();
      if (Buffer.byteLength(text) > MAX_MESSAGE_BYTES) return denied();
      const { op, data } = JSON.parse(text);
      if (op === 'acquire') {
        if (this.room || !fields(data, []) || !this.ctx.storage.transactionSync(() => {
          const { sql } = this.ctx.storage;
          sql.exec('CREATE TABLE IF NOT EXISTS local_owner (id INTEGER PRIMARY KEY) STRICT');
          return sql.exec('INSERT INTO local_owner VALUES (1) ON CONFLICT DO NOTHING').rowsWritten === 1;
        })) return denied();
        const { CUT_URL, OBJECT, STAMP } = this.env;
        if (!/^[a-f0-9]{64}$/.test(STAMP)) return denied();
        const storage = conditionalObject({ url: CUT_URL, token: OBJECT, fetch });
        this.room = await openConditionalWorkerRoom({ scope, definition, stamp: STAMP, storage }, this.ctx.storage);
        return Response.json({ acquired: true });
      }
      if (!this.room) return unavailable();
      if (op === 'create') return Response.json(await this.room.create({ gameId: 'bellwake', definitionVersion: '2' }));
      if (op === 'admit' && data.expiresAtMs <= Number(this.env.EXPIRES)) return Response.json(await this.room.admit(data));
      if (op === 'offer' && data.expiresAtMs <= Number(this.env.EXPIRES)) {
        return Response.json(await this.room.hostCommand({ role: 'host', principal: 'operator', expiresAtMs: Number(this.env.EXPIRES) },
          { version: ROOM_VERSION, op, scope, data }));
      }
      if (op === 'pulse' || op === 'alarm') {
        await this.room[op]();
        return await this.status();
      }
      return denied();
    } catch {
      this.interrupt();
      return unavailable();
    }
  }

  async status() {
    try { return Response.json({ wake: await this.room.nextWake() }); }
    catch { this.interrupt(); return unavailable(); }
  }

  play() {
    if (this.clients.size >= 32) return denied();
    const [client, server] = Object.values(new WebSocketPair());
    let peer, busy = false, closed = false;
    const timeout = setTimeout(() => server.close(1008, 'unauthenticated'), 5000);
    const drop = () => {
      clearTimeout(timeout);
      closed = true;
      this.clients.delete(server);
      if (peer && !this.failed) peer.disconnect().catch(() => this.interrupt());
      peer = undefined;
    };
    server.accept();
    this.clients.add(server);
    server.addEventListener('close', drop, { once: true });
    server.addEventListener('error', drop, { once: true });
    server.addEventListener('message', async event => {
      if (closed || this.failed) return;
      if (busy || typeof event.data !== 'string' || Buffer.byteLength(event.data) > MAX_MESSAGE_BYTES ||
          Date.now() >= Number(this.env.EXPIRES)) return server.close(1008, 'refused');
      let message;
      try { message = JSON.parse(event.data); }
      catch { return server.close(1008, 'refused'); }
      if (message === null || typeof message !== 'object' || Array.isArray(message)) return server.close(1008, 'refused');
      busy = true;
      try {
        if (!peer) {
          if (!valid(message, this.env)) return server.close(1008, 'refused');
          const { principal, expiresAtMs } = message;
          peer = await this.room.connect({ principal, expiresAtMs, role: 'participant' });
          clearTimeout(timeout);
          if (closed || this.failed) return drop();
          server.send(JSON.stringify({ ready: true }));
        } else {
          const response = message.op === 'poll' ? await peer.poll() : message.op === 'disconnect' ?
            await peer.disconnect() : await peer.command(message);
          if (message.op === 'disconnect') peer = undefined;
          if (!closed && !this.failed) server.send(JSON.stringify(response ?? []));
        }
      } catch (error) {
        if (error instanceof RoomError && error.code !== 'unavailable') server.close(1008, 'refused');
        else this.interrupt();
      } finally { busy = false; }
    });
    return new Response(null, { status: 101, webSocket: client });
  }
}
