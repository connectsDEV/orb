import { ROOM_VERSION, RoomError } from '../room/client.mjs';

export { ROOM_VERSION, RoomError };
export const AUTHORITY_VERSION = 'bagle/authority/v1';
export const MAX_BYTES = 512 * 1024;
export const id = value => typeof value === 'string' && value.length > 0;
export const int = (value, min = 0) => Number.isSafeInteger(value) && value >= min;
export const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export const fields = (value, ...keys) => record(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
export const scopeValid = value => fields(value, 'projectId', 'buildId', 'roomId') && Object.values(value).every(id);
export const profileValid = value => fields(value, 'gameId', 'definitionVersion') && Object.values(value).every(id);
export const cutValid = value => fields(value, 'checkpointId', 'tick') && id(value.checkpointId) && int(value.tick);
export const same = (a, b) => Object.keys(a).length === Object.keys(b).length && Object.keys(a).every(key => a[key] === b[key]);
export const grantValid = value => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);

export function requireThat(condition, code = 'malformed') {
  if (!condition) throw new RoomError(code);
}

// JSON.parse owns JSON grammar. Walk its tokens separately to reject key aliases,
// duplicate keys, oversized integers and excessive nesting before trusting values.
export function decode(text) {
  requireThat(typeof text === 'string' && Buffer.byteLength(text) <= MAX_BYTES);
  let parsed;
  try { parsed = JSON.parse(text); } catch { throw new RoomError('malformed'); }
  requireThat(record(parsed));
  const tokens = text.matchAll(/"(?:[^"\\]|\\[\s\S])*"|[{}\[\]:,]|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/g);
  let token = tokens.next().value?.[0];
  function take() { const consumed = token; token = tokens.next().value?.[0]; return consumed; }
  function value(depth) {
    requireThat(depth <= 64);
    const first = take();
    if (first === '{') {
      const keys = new Set();
      if (token !== '}') do {
        const key = JSON.parse(take());
        requireThat(!keys.has(key));
        keys.add(key);
        take(); // colon
        value(depth + 1);
      } while (token === ',' && take());
      take(); // closing brace
    } else if (first === '[') {
      if (token !== ']') do { value(depth + 1); } while (token === ',' && take());
      take();
    } else if (/^-?\d/.test(first)) {
      const number = Number(first);
      requireThat(Number.isFinite(number) && (!Number.isInteger(number) || Number.isSafeInteger(number)));
    }
  }
  value(0);
  return parsed;
}

export function encode(value) {
  const text = JSON.stringify(value);
  requireThat(typeof text === 'string' && Buffer.byteLength(text) <= MAX_BYTES);
  return text;
}

const bindingValid = value => fields(value, 'seatId', 'generation') && id(value.seatId) && int(value.generation, 1);
const optionalBinding = value => value === null || bindingValid(value);
const frameValid = value => fields(value, 'seatId', 'generation', 'epoch', 'frame', 'sampleTick', 'expiresAtMs', 'value') &&
  id(value.seatId) && int(value.generation, 1) && int(value.epoch, 1) && int(value.frame) && int(value.sampleTick) && int(value.expiresAtMs);
const ops = new Map([
  ['membership', data => fields(data, 'memberId', 'change', 'authority') && id(data.memberId) &&
    ['join', 'leave', 'claim', 'revoke'].includes(data.change) && optionalBinding(data.authority) &&
    ((data.change === 'join' && data.authority === null) ||
      (data.change === 'leave') || (['claim', 'revoke'].includes(data.change) && data.authority !== null))],
  ['project', data => fields(data, 'memberId', 'authority', 'tick', 'serverTimeMs') && id(data.memberId) &&
    optionalBinding(data.authority) && int(data.tick) && int(data.serverTimeMs)],
  ['submit', data => fields(data, 'submissionId', 'memberId', 'seatId', 'generation', 'revision', 'decisionId', 'deadlineMs', 'choice') &&
    [data.submissionId, data.memberId, data.seatId, data.decisionId].every(id) && int(data.generation, 1) &&
    int(data.revision, 1) && (data.deadlineMs === null || int(data.deadlineMs))],
  ['advance', data => fields(data, 'tick', 'serverTimeMs', 'frames') && int(data.tick) && int(data.serverTimeMs) &&
    Array.isArray(data.frames) && data.frames.every(frameValid)],
  ['lookup', data => fields(data, 'submissionId') && id(data.submissionId)],
  ['checkpoint', data => fields(data, 'tick') && int(data.tick)],
  ['restore', cutValid],
]);
export const requestValid = (value, scope) => fields(value, 'version', 'scope', 'messageId', 'op', 'data') &&
  value.version === ROOM_VERSION && scopeValid(value.scope) && same(value.scope, scope) && id(value.messageId) &&
  ops.get(value.op)?.(value.data) === true;
export const replyValid = (value, request) => (fields(value, 'version', 'scope', 'messageId', 'result') ||
  (fields(value, 'version', 'scope', 'messageId', 'error') && id(value.error))) && value.version === request.version &&
  scopeValid(value.scope) && same(value.scope, request.scope) && value.messageId === request.messageId;

export function watch(socket, { message, lost, open }) {
  const receive = event => message(event.data);
  socket.addEventListener('message', receive);
  socket.addEventListener('error', lost);
  socket.addEventListener('close', lost);
  if (open) socket.addEventListener('open', open, { once: true });
  return () => {
    socket.removeEventListener('message', receive);
    socket.removeEventListener('error', lost);
    socket.removeEventListener('close', lost);
    if (open) socket.removeEventListener('open', open);
  };
}

export function socketUrl(raw) {
  let url;
  try { url = new URL(raw); } catch { throw new RoomError('malformed'); }
  requireThat(url.protocol === 'wss:' && !url.username && !url.password && !url.search && !url.hash, 'forbidden');
  return url.href;
}
