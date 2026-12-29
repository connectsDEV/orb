import { createServer } from 'node:https';
import { MAX_BYTES, RoomError } from './wire.mjs';

const SOCKET_LIMIT = 16;
const HANDSHAKE_MS = 2000;
const upgradeHeaders = new Set(['host', 'connection', 'upgrade', 'sec-websocket-key', 'sec-websocket-version']);

function allowedUpgrade(request, host) {
  if (request.method !== 'GET' || request.headers.host !== host ||
    !['/game', '/room'].includes(request.url) || request.headers.upgrade?.toLowerCase() !== 'websocket' ||
    request.headers.connection?.toLowerCase() !== 'upgrade') return false;
  const seen = new Set();
  for (let i = 0; i < request.rawHeaders.length; i += 2) {
    const name = request.rawHeaders[i].toLowerCase();
    if (!upgradeHeaders.has(name) || seen.has(name)) return false;
    seen.add(name);
  }
  return true;
}

/** First-party Node trial only. The protocol endpoints still authenticate in their first frame. */
export async function listenBeaconWss({ key, cert, WebSocketServer, acceptGame, acceptPlayer }) {
  if (!key || !cert) throw new RoomError('unavailable');
  const server = createServer({ key, cert, handshakeTimeout: HANDSHAKE_MS });
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: MAX_BYTES });
  const sockets = new Map();
  let host, closing, rejectStartup;

  // The raw and TLS sockets wrap the same connection to this single IPv4 listener.
  const endpoint = socket => `${socket.remoteAddress}:${socket.remotePort}`;
  function connected(socket) {
    const address = endpoint(socket);
    if (closing || sockets.size >= SOCKET_LIMIT || sockets.has(address)) { socket.destroy(); return; }
    const connection = { socket, secure: undefined, deadline: undefined };
    connection.deadline = setTimeout(() => (connection.secure ?? socket).destroy(), HANDSHAKE_MS);
    connection.deadline.unref();
    sockets.set(address, connection);
    socket.once('close', () => forget(address, connection));
  }
  function forget(address, connection) {
    clearTimeout(connection.deadline);
    if (sockets.get(address) === connection) sockets.delete(address);
  }
  function secured(socket) {
    const address = endpoint(socket);
    const connection = sockets.get(address);
    if (closing || !connection) { socket.destroy(); return; }
    connection.secure = socket;
    socket.once('close', () => forget(address, connection));
  }
  function refuse(request, response) {
    response.writeHead(403, { Connection: 'close', 'Content-Length': 0 }).end();
  }
  function upgrade(request, socket, head) {
    const connection = sockets.get(endpoint(socket));
    if (closing || connection?.secure !== socket || !allowedUpgrade(request, host)) { socket.destroy(); return; }
    wss.handleUpgrade(request, socket, head, peer => {
      clearTimeout(connection.deadline);
      // Keep an error handler until the actual close, even after application listeners detach.
      const ignore = () => {};
      peer.on('error', ignore);
      peer.once('close', () => peer.off('error', ignore));
      try { (request.url === '/game' ? acceptGame : acceptPlayer)(peer); }
      catch { peer.terminate(); }
    });
  }
  function fail() {
    if (rejectStartup) rejectStartup(new RoomError('unavailable'));
    else void close();
  }
  function close() {
    return closing ??= Promise.resolve().then(async () => {
      server.off('upgrade', upgrade).off('request', refuse);
      const ended = Promise.all([
        new Promise(resolve => server.close(resolve)),
        new Promise(resolve => wss.close(resolve)),
      ]);
      for (const peer of wss.clients) peer.terminate();
      for (const { socket, secure } of sockets.values()) {
        secure?.destroy();
        socket.destroy();
      }
      await ended;
      server.off('connection', connected).off('secureConnection', secured).off('error', fail);
      wss.off('error', fail);
    });
  }
  server.on('connection', connected).on('secureConnection', secured)
    .on('request', refuse).on('upgrade', upgrade).on('error', fail);
  wss.on('error', fail);
  try {
    await new Promise((resolve, reject) => {
      rejectStartup = reject;
      server.listen(0, '127.0.0.1', resolve);
    });
    host = `127.0.0.1:${server.address().port}`;
    rejectStartup = undefined;
    return Object.freeze({ gameUrl: `wss://${host}/game`, playerUrl: `wss://${host}/room`, close });
  } catch (error) {
    rejectStartup = undefined;
    await close();
    throw error;
  }
}
