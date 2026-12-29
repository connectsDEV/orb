import { canonical, decode, scopeValid } from '../room/protocol.mjs';

const named = /^[A-Za-z0-9_-]{1,400}$/;
const loopback = host => ['127.0.0.1', '[::1]', 'localhost'].includes(host);
const bytes = new TextEncoder();
const text = new TextDecoder('utf-8', { fatal: true });

export function roomName(scope) {
  if (!scopeValid(scope)) throw new TypeError('Invalid room scope');
  const ids = bytes.encode(canonical([scope.projectId, scope.buildId, scope.roomId]));
  if (ids.length > 300) throw new TypeError('Room scope is too long for the route');
  return btoa(String.fromCharCode(...ids)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

export function roomScope(name) {
  if (!named.test(name)) return null;
  try {
    const values = decode(text.decode(Uint8Array.from(atob(name.replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0))));
    if (!Array.isArray(values) || values.length !== 3) return null;
    const [projectId, buildId, roomId] = values;
    const scope = { projectId, buildId, roomId };
    return roomName(scope) === name ? scope : null;
  } catch { return null; }
}

function origin(value) {
  if (!value || value === 'null') return null;
  try {
    const url = new URL(value);
    return url.origin === value ? url : null;
  } catch { return null; }
}

/** Trusted deployment configuration, never derived from a forwarded header. */
export function permitsRequest(request, { mode, serverOrigin, browserOrigins = [] }) {
  const url = new URL(request.url);
  const peer = request.headers.get('Origin');
  const client = origin(peer);
  if (url.username || url.password || (peer !== null && !client)) return false;
  if (mode === 'loopback') {
    return url.protocol === 'http:' && loopback(url.hostname) && (!client || (client.protocol === 'http:' && loopback(client.hostname)));
  }
  const bound = origin(serverOrigin);
  return mode === 'bound' && bound?.protocol === 'https:' && !loopback(bound.hostname) && url.origin === serverOrigin &&
    (!client || (client.protocol === 'https:' && (peer === serverOrigin || browserOrigins.includes(peer))));
}

export function socketAddress(value, mode) {
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash ||
    !(mode === 'loopback' ? url.protocol === 'http:' && loopback(url.hostname) : mode === 'bound' && url.protocol === 'https:' && !loopback(url.hostname))) {
    throw new TypeError('Invalid room transport origin');
  }
  const match = /^\/parties\/room\/([^/]+)$/.exec(url.pathname);
  if (!match || !roomScope(match[1])) throw new TypeError('Invalid named room route');
  return { origin: url.origin, host: url.host, room: match[1], protocol: mode === 'loopback' ? 'ws' : 'wss' };
}

export const byteLength = value => bytes.encode(value).length;
