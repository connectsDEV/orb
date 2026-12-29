import { RoomError, check, fields, replyValid } from '../room/protocol.mjs';
import { roomName } from './address.mjs';
import { beacon, beaconBuild } from '../room/beacon/definition.mjs';
import { ROOM_VERSION } from '../room/client.mjs';

export function localOrigin(value) {
  const url = new URL(value);
  check(url.origin === value && url.protocol === 'http:' && url.hostname === '127.0.0.1' && !!url.port, 'forbidden');
  return value;
}

export function fixtureControl(origin, token) {
  localOrigin(origin);
  check(typeof token === 'string' && token.length >= 32);
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  async function post(path, data, signal = AbortSignal.timeout(5000)) {
    const response = await fetch(new URL(path, origin), { headers, method: 'POST', body: JSON.stringify(data), signal, redirect: 'error' });
    const result = await response.json();
    if (response.ok) return result;
    const error = result.messages ? replyValid(result.messages[0]).error : result.error;
    throw new RoomError(error ?? 'unavailable');
  }
  const scoped = (scope, op, body) => post(`/rooms/${roomName(scope)}/${op}`, body);
  function reply(value) {
    check(fields(value, ['messages']) && value.messages.length === 1);
    const result = replyValid(value.messages[0]);
    if (result.error) throw new RoomError(result.error, result);
    return result;
  }
  return {
    create: async () => reply(await post('/rooms', { ...beaconBuild, ...beacon })),
    command: async (scope, op, data) => reply(await scoped(scope, 'command', { version: ROOM_VERSION, scope, op, data })),
    admit: async (scope, principal, expiresAtMs) => (await scoped(scope, 'admit', { principal, expiresAtMs })).admission,
    fixture: async (scope, op, args) => (await scoped(scope, 'fixture', { op, ...args })).result,
    drain: scope => scoped(scope, 'drain', {}),
    activate: scope => scoped(scope, 'activate', {}),
    url: scope => `${origin}/parties/room/${roomName(scope)}`,
  };
}