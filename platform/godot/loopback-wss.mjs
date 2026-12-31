import { createServer } from 'node:https';
import { MAX_BYTES, RoomError } from './wire.mjs';
import { BROWSER_PLAYER_PATH, DESKTOP_PLAYER_PATH, isUpgradeHeader, pairedPlayerAssets, pairedUpgrade } from './browser-player.mjs';

const SOCKET_LIMIT = 16;
const HANDSHAKE_MS = 2000;

function allowedNodeUpgrade(request, host) {
  if (request.method !== 'GET' || request.headers.host !== host ||
    request.headers.upgrade?.toLowerCase() !== 'websocket' ||
    request.headers.connection?.toLowerCase() !== 'upgrade') return false;
  const seen = new Set();
  for (let i = 0; i < request.rawHeaders.length; i += 2) {
    const name = request.rawHeaders[i].toLowerCase();
    if (!isUpgradeHeader(name) || seen.has(name)) return false;
    seen.add(name);
  }
  return true;
}

export function beaconUpgradeTarget(request, host, pairedPlayer) {
  if (request.url === '/game' || request.url === '/room') {
    if (allowedNodeUpgrade(request, host)) return request.url === '/game' ? 'game' : 'player';
  } else if (pairedPlayer && pairedUpgrade(request, host, pairedPlayer)) return 'player';
}

/** First-party loopback only. The protocol endpoints authenticate in their first frame.
 * Passing pairedPlayer enables a same-origin browser path and a reviewed HTTPS asset map.
 * Set pairedPlayer.desktop to true to enable the separate native Godot WebSocketPeer path. */
export async function listenBeaconWss({ key, cert, WebSocketServer, acceptGame, acceptPlayer, pairedPlayer }) {
  if (!key || !cert) throw new RoomError('unavailable');
  const paired = pairedPlayer === undefined ? undefined : {
    desktop: pairedPlayer.desktop === true,
    serve: pairedPlayerAssets(pairedPlayer.assets),
    serveWeb: pairedPlayer.webAssets && pairedPlayerAssets(pairedPlayer.webAssets),
  };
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
  function httpRequest(request, response) {
    const connection = sockets.get(endpoint(request.socket));
    if (!closing && connection?.secure === request.socket) {
      const serve = paired.serveWeb && request.url.startsWith('/index.') ? paired.serveWeb : paired.serve;
      if (serve(request, response, host)) return;
    }
    refuse(request, response);
  }
  const requestHandler = paired ? httpRequest : refuse;
  function upgrade(request, socket, head) {
    const connection = sockets.get(endpoint(socket));
    if (closing || connection?.secure !== socket) { socket.destroy(); return; }
    const target = beaconUpgradeTarget(request, host, paired);
    if (!target) { socket.destroy(); return; }
    wss.handleUpgrade(request, socket, head, peer => {
      clearTimeout(connection.deadline);
      // Keep an error handler until the actual close, even after application listeners detach.
      const ignore = () => {};
      peer.on('error', ignore);
      peer.once('close', () => peer.off('error', ignore));
      try { (target === 'game' ? acceptGame : acceptPlayer)(peer); }
      catch { peer.terminate(); }
    });
  }
  function fail() {
    if (rejectStartup) rejectStartup(new RoomError('unavailable'));
    else void close();
  }
  function close() {
    return closing ??= Promise.resolve().then(async () => {
      server.off('upgrade', upgrade).off('request', requestHandler)
        .off('checkContinue', refuse).off('checkExpectation', refuse);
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
    .on('request', requestHandler).on('upgrade', upgrade).on('error', fail);
  if (paired) server.on('checkContinue', refuse).on('checkExpectation', refuse);
  wss.on('error', fail);
  try {
    await new Promise((resolve, reject) => {
      rejectStartup = reject;
      server.listen(0, '127.0.0.1', resolve);
    });
    host = `127.0.0.1:${server.address().port}`;
    rejectStartup = undefined;
    return Object.freeze({
      gameUrl: `wss://${host}/game`, playerUrl: `wss://${host}/room`, close,
      ...(paired && { origin: `https://${host}`, browserPlayerUrl: `wss://${host}${BROWSER_PLAYER_PATH}` }),
      ...(paired?.desktop && { desktopPlayerUrl: `wss://${host}${DESKTOP_PLAYER_PATH}` }),
    });
  } catch (error) {
    rejectStartup = undefined;
    await close();
    throw error;
  }
}
