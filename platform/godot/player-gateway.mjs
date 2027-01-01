import { RoomError, decode, encode, fields, id, int, record, requireThat, scopeValid, same, watch } from './wire.mjs';

const allowed = new Set(['join', 'resume', 'observe', 'snapshot', 'claim', 'revoke', 'action', 'input', 'leave']);
const headers = credential => ({ Authorization: `Bearer ${credential}`, 'Content-Type': 'application/json' });

/** Mount on a WebSocket server with enforced WSS, origin policy and connection limits. Only the
 * configured local public Room SDK carrier is used; never use a URL supplied by a peer. */
export function createPlayerGateway({ url, scope, authorize, beginJoin, capture, available = () => true,
  authoritySignal, timeoutMs = 2000 }) {
  const local = new URL(url);
  requireThat(local.origin === url && local.protocol === 'http:' && local.hostname === '127.0.0.1' &&
    !!local.port && scopeValid(scope) && typeof authorize === 'function' && typeof available === 'function' &&
    int(timeoutMs, 1) && timeoutMs <= 30_000);
  scope = Object.freeze({ ...scope });
  const players = new Set();
  const call = (path, credential, { method, body, signal }) => fetch(`${url}${path}`, {
    method, headers: headers(credential), body, signal, cache: 'no-store', credentials: 'omit', redirect: 'error',
  });

  function interrupt() { for (const close of players) close(4000, 'authority interrupted'); }
  function accept(socket) {
    requireThat(socket.readyState === 1, 'unavailable');
    if (authoritySignal?.aborted || !available()) { socket.close(4000, 'authority interrupted'); return; }
    let closed = false, busy = false, credential;
    const abort = new AbortController();
    const signal = () => AbortSignal.any([abort.signal, AbortSignal.timeout(timeoutMs)]);
    function disconnect(token) {
      return call('/disconnect', token, { method: 'POST', signal: AbortSignal.timeout(timeoutMs) }).catch(() => {});
    }
    const lostAuthority = () => close(4000, 'authority interrupted');
    function close(code = 1000, reason = '') {
      if (closed) return;
      closed = true;
      clearTimeout(handshake);
      abort.abort();
      unwatch();
      players.delete(close);
      authoritySignal?.removeEventListener('abort', lostAuthority);
      if (credential) void disconnect(credential);
      try { socket.close(code, reason); } catch { /* Socket already lost. */ }
    }
    const send = value => { if (!closed) socket.send(encode(value)); };
    const unwatch = watch(socket, {
      lost: () => close(),
      async message(raw) {
        if (!available()) { close(4000, 'authority interrupted'); return; }
        if (busy) { close(1008, 'one request at a time'); return; }
        busy = true;
        try {
          const message = decode(raw);
          if (!credential) {
            requireThat(fields(message, 'op', 'token') && message.op === 'authenticate' && id(message.token), 'forbidden');
            const bound = await authorize(message.token, scope, abort.signal);
            requireThat(typeof bound === 'string' && /^[A-Za-z0-9_-]{43}$/.test(bound), 'forbidden');
            if (closed || !available()) {
              lostAuthority();
              await disconnect(bound);
              return;
            }
            credential = bound;
            clearTimeout(handshake);
            send({ op: 'authenticated' });
            return;
          }
          const poll = fields(message, 'id', 'poll') && message.poll === true;
          requireThat(id(message.id) && (poll || (fields(message, 'id', 'request') && record(message.request) &&
            allowed.has(message.request.op) && scopeValid(message.request.scope) && same(message.request.scope, scope))), 'forbidden');
          // A committed admission belongs to the participant, not the socket.
          // Let its bounded response finish even if the page disappears.
          const commitJoin = !poll && message.request.op === 'join' && beginJoin?.(abort.signal, message.request);
          const response = await call(poll ? '/events' : '/command', credential, {
            method: poll ? 'GET' : 'POST', body: poll ? undefined : encode(message.request),
            signal: commitJoin ? AbortSignal.timeout(timeoutMs) : signal(),
          });
          requireThat(response.headers.get('Content-Type')?.startsWith('application/x-ndjson'), 'unavailable');
          const text = await response.text();
          requireThat(text === '' || text.endsWith('\n'));
          const messages = text === '' ? [] : text.slice(0, -1).split('\n').map(decode);
          if (!available()) { close(4000, 'authority interrupted'); return; }
          if (poll && !response.ok) { close(1008, 'session unavailable'); return; }
          if (commitJoin && response.ok) {
            const memberId = messages.at(-1)?.result?.memberId;
            if (id(memberId)) commitJoin(memberId);
          }
          if (capture && !closed) {
            // A received reply is not proof the participant rendered it.
            // Never hand authentication or admission material to the observer.
            let request = poll ? null : message.request;
            if (request?.op === 'join') {
              const { version, op, scope, data } = request;
              request = { version, op, scope, data: { gameId: data?.gameId, definitionVersion: data?.definitionVersion } };
            }
            const observation = structuredClone({ request, messages });
            capture(abort.signal, observation.request, observation.messages);
          }
          send({ id: message.id, messages });
        } catch (error) {
          if (!credential) {
            try { send({ op: 'authenticate', error: 'forbidden' }); }
            finally { close(1008, 'forbidden'); }
          } else if (error instanceof RoomError && ['malformed', 'forbidden'].includes(error.code)) close(1008, 'forbidden');
          else close(1013, 'room unavailable');
        } finally { busy = false; }
      },
    });
    const handshake = setTimeout(() => close(1008, 'authentication timed out'), timeoutMs);
    handshake.unref();
    players.add(close);
    authoritySignal?.addEventListener('abort', lostAuthority, { once: true });
  }
  return Object.freeze({ accept, interrupt });
}
