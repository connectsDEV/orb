import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { openJsonLines } from './json-lines.mjs';
import {
  AUTHORITY_VERSION, RoomError, cutValid, decode, encode, fields, grantValid, id, int, profileValid,
  replyValid, requestValid, requireThat, same, scopeValid, socketUrl, watch,
} from './wire.mjs';

/** The sidecar supplies a trusted local engine pipe and makes exactly one outbound connection. */
export function connectSidecar({ url, assignment, engine, WebSocket: Socket = globalThis.WebSocket, timeoutMs = 750 }) {
  url = socketUrl(url);
  requireThat(fields(assignment, 'grant', 'scope', 'profile', 'epoch', 'expiresAtMs') && grantValid(assignment.grant) &&
    scopeValid(assignment.scope) && profileValid(assignment.profile) && int(assignment.epoch, 1) && int(assignment.expiresAtMs) &&
    int(timeoutMs, 1) && timeoutMs <= 30_000 && typeof engine?.request === 'function' && typeof engine?.close === 'function');
  let grant = assignment.grant;
  const scope = { ...assignment.scope }, profile = { ...assignment.profile }, epoch = assignment.epoch;
  const socket = new Socket(url);
  const abort = new AbortController();
  let session, cut, busy = false, closed = false;
  let resolveReady, rejectReady, resolveClosed;
  const ready = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
  const done = new Promise(resolve => { resolveClosed = resolve; });
  function close() {
    if (closed) return;
    closed = true;
    grant = undefined;
    clearTimeout(handshake);
    unwatch();
    abort.abort();
    try { engine.close(); }
    finally {
      if (socket.readyState !== 3) {
        // ws can emit an error after closing a socket whose TLS handshake is still in progress.
        const ignore = () => {};
        socket.addEventListener('error', ignore);
        socket.addEventListener('close', () => socket.removeEventListener('error', ignore), { once: true });
        try { socket.close(4000, 'authority disconnected'); } catch { /* Socket already lost. */ }
      }
      rejectReady(new RoomError('unavailable'));
      resolveClosed();
    }
  }
  function send(op, data) { socket.send(encode({ version: AUTHORITY_VERSION, epoch, session, op, ...data })); }
  async function dispatch(request) {
    busy = true;
    try {
      const reply = await engine.request(request, abort.signal);
      if (closed) return;
      requireThat(replyValid(reply, request));
      if (request.op === 'restore' && reply.result?.restored === true) cut = null;
      send('reply', { reply });
    } catch { close(); }
    finally { busy = false; }
  }
  const unwatch = watch(socket, {
    open() {
      try { send('attach', { grant, scope, profile }); } catch { close(); }
      grant = undefined;
    },
    lost: close,
    message(raw) {
      try {
        const message = decode(raw);
        requireThat(message.version === AUTHORITY_VERSION && message.epoch === epoch, 'stale');
        if (!session) {
          requireThat(fields(message, 'version', 'epoch', 'session', 'op', 'scope', 'profile', 'cut') && message.op === 'session' &&
            id(message.session) && scopeValid(message.scope) && same(message.scope, scope) && profileValid(message.profile) &&
            same(message.profile, profile) && (message.cut === null || cutValid(message.cut)));
          session = message.session;
          cut = message.cut;
          engine.attached?.(session, cut);
          clearTimeout(handshake);
          resolveReady(Object.freeze({ scope: Object.freeze(scope), epoch }));
          return;
        }
        requireThat(message.session === session, 'stale');
        if (message.op === 'ping') {
          requireThat(fields(message, 'version', 'epoch', 'session', 'op', 'nonce') && id(message.nonce));
          send('pong', { nonce: message.nonce });
          return;
        }
        const { request } = message;
        requireThat(!busy && message.op === 'request' && fields(message, 'version', 'epoch', 'session', 'op', 'request') &&
          requestValid(request, scope) && (cut ? request.op === 'restore' && cutValid(request.data) && same(request.data, cut)
            : request.op !== 'restore'));
        void dispatch(request);
      } catch { close(); }
    },
  });
  const handshake = setTimeout(close, timeoutMs);
  return Object.freeze({ ready, done, close });
}

/** Launch one operator-pinned local binary, not a room-provided program or command line. */
export function startEngine({ executable, args, cwd, env, timeoutMs }) {
  requireThat(id(executable) && isAbsolute(executable) && id(cwd) && isAbsolute(cwd) && Array.isArray(args) && args.every(arg => typeof arg === 'string'));
  // Explicit runtime allowlist supplied by the local supervisor; never inherit sidecar credentials.
  const child = spawn(executable, args, { cwd, env: env ?? {}, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] });
  const pipe = openJsonLines({ input: child.stdout, output: child.stdin, timeoutMs });
  // A kill request is not proof of exit. An unconfirmed launch never releases a fence.
  const exited = new Promise(resolve => child.once('exit', resolve));
  child.once('error', pipe.close).once('exit', pipe.close);
  return Object.freeze({
    request: pipe.request, exited, lost: pipe.lost,
    close() { pipe.close(); child.kill(); },
  });
}
