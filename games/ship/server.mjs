import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { styleText } from 'node:util';
import { openNative } from '../../tools/rooms/native.mjs';
import { openRoom, roomVersion } from '../../tools/rooms/room.mjs';
import { acceptsOffer } from '../../tools/rooms/sponsored.mjs';
import { loadPreset } from './preset.mjs';
import { createGame } from './game.mjs';

const assets = new Map(
  Object.entries({
    '/': 'index.html',
    '/app.mjs': 'app.mjs',
    '/deck.mjs': 'deck.mjs',
    '/draw.mjs': 'draw.mjs',
    '/cast.mjs': 'cast.mjs',
    '/scenery.mjs': 'scenery.mjs',
    '/feedback.mjs': 'feedback.mjs',
    '/style.css': 'style.css',
    '/license': '../upstream/LICENSE',
  }).map(([route, file]) => [
    route,
    {
      type: { html: 'text/html', css: 'text/css', mjs: 'text/javascript' }[file.split('.').pop()] ?? 'text/plain',
      body: readFileSync(resolve(import.meta.dirname, 'public', file)),
    },
  ]),
);

export const nativePath = resolve(import.meta.dirname, '../../artifacts/native/bagle.exe');

async function readInput(req) {
  let body = '';
  req.setEncoding('utf8');
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 2048) return null;
  }
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

// Bind loopback only. A separate deployment and authorization review is required
// for any externally accessible origin; no gateway credentials are held by default.
export function createHost({ clock = Date.now, sponsorship = null } = {}) {
  const preset = loadPreset(nativePath);
  const { title, digest, roster, review } = preset;
  const rooms = new Map();
  const closingRooms = new Set();
  function expired(session, now) {
    return now - session.seen > 90000 || now - session.birth > 1800000;
  }
  function remove(key) {
    const session = rooms.get(key);
    if (!session) return;
    rooms.delete(key);
    const closing = session.room.close();
    closingRooms.add(closing);
    void closing.then(() => closingRooms.delete(closing));
  }
  const heartbeat = setInterval(() => {
    const now = clock();
    for (const [key, session] of rooms) {
      if (expired(session, now)) remove(key);
      else {
        try {
          session.room.tick();
        } catch (error) {
          console.error('Room stopped:', error.name);
          remove(key);
        }
      }
    }
  }, 50);
  heartbeat.unref();

  async function handle(req, res) {
    const url = new URL(req.url, 'http://127.0.0.1');
    const host = req.headers.host;
    const port = req.socket.localPort;
    const send = (status, data) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(data));
    };
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'; object-src 'none'; img-src 'self' data:",
    );
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    if (
      (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) ||
      (req.headers.origin && req.headers.origin !== `http://${host}`)
    )
      return send(403, { error: 'This room is private.' });
    const route = url.pathname;
    const asset = assets.get(route);
    if (asset && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': asset.type + '; charset=utf-8' });
      return res.end(asset.body);
    }
    if (route === '/api/crew' && req.method === 'GET') {
      return send(200, {
        version: roomVersion,
        title,
        digest,
        review: review.id,
        roster,
        offer: sponsorship?.offer() ?? null,
      });
    }
    const key = req.headers.authorization?.match(/^Bearer ([0-9a-f]{64})$/)?.[1];
    if (rooms.has(key) && expired(rooms.get(key), clock())) remove(key);
    const session = rooms.get(key);
    if (route !== '/api/start' && !session) return send(401, { error: 'Room expired. Start a fresh match.' });
    if (req.method === 'GET' && route === '/api/seat') {
      session.seen = clock();
      return send(200, session.room.view());
    }
    if (req.method !== 'POST' || req.headers['content-type'] !== 'application/json')
      return send(400, { error: 'Expected a room command.' });
    const body = await readInput(req);
    if (!body || typeof body !== 'object') return send(400, { error: 'Malformed command.' });
    if (session && (rooms.get(key) !== session || expired(session, clock())))
      return send(401, { error: 'Room expired. Start a fresh match.' });
    if (route === '/api/start') {
      const wantsSponsor = body.mode === 'sponsored';
      const offer = wantsSponsor && sponsorship?.offer();
      if (
        body.digest !== digest ||
        body.review !== review.id ||
        body.version !== roomVersion ||
        (wantsSponsor ? !acceptsOffer(body, offer) : body.mode !== 'local')
      )
        return send(409, { error: 'The crew setup changed. Review it again.' });
      if (rooms.size >= 8 && !session) return send(429, { error: 'All rooms are busy.' });
      const receipt = preset.accept(body.review);
      const sponsor = wantsSponsor ? sponsorship.claim(body) : null;
      if (wantsSponsor && !sponsor) return send(409, { error: 'The sponsor offer is no longer available.' });
      if (session) remove(key);
      const token = randomBytes(32).toString('hex');
      const room = openRoom({
        game: createGame({ roster, clock }),
        roster,
        controllers: openNative(nativePath),
        sponsor,
        clock,
      });
      rooms.set(token, { room, seen: clock(), birth: clock(), sequence: 0 });
      return send(201, { token, matchId: receipt.id, seat: room.view() });
    }
    if (route === '/api/leave') {
      remove(key);
      return send(200, { ok: true });
    }
    if (route !== '/api/input') return send(404, { error: 'Unknown command.' });
    // Stop is a fence, not gameplay. A newer movement packet must never cancel it.
    if (body.type === 'stop') return send(200, { accepted: await session.room.dispatch({ type: 'stop' }) });
    if (!Number.isSafeInteger(body.sequence) || body.sequence <= session.sequence)
      return send(409, { error: 'Expired command.' });
    session.sequence = body.sequence;
    session.seen = clock();
    const accepted = await session.room.dispatch(body);
    return send(200, { accepted });
  }
  const server = createServer((req, res) => {
    handle(req, res).catch((error) => {
      console.error('Private room request failed:', error.name);
      if (!res.headersSent) res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'The private host is unavailable. Check the local build and restart.' }));
    });
  });
  server.on('close', () => {
    clearInterval(heartbeat);
    for (const key of rooms.keys()) remove(key);
    sponsorship?.stop();
  });
  // Called after Stop or HTTP shutdown, once no new paid actions may start.
  server.drain = async () => {
    const pending = [...closingRooms];
    for (const { room } of rooms.values()) pending.push(room.drain());
    await Promise.all(pending);
    await sponsorship?.drain();
  };
  return server;
}

if (import.meta.main) {
  const port = Number(process.argv[2] ?? 48372);
  const host = createHost();
  host.listen(port, '127.0.0.1', () => {
    console.log(styleText('green', `Private Bagle room: http://127.0.0.1:${host.address().port}/`));
  });
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => host.close());
}
