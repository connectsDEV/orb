import {
  ROOM_VERSION, RoomError, authorityValid, canonical, check, decode, fields, id, int,
  replyValid, scopeEqual, statusValid,
} from './protocol.mjs';

export { ROOM_VERSION, RoomError };

function projection(value) {
  return fields(value, ['public', 'private', 'choices', 'revision', 'deadlineMs', 'authority']) &&
    Array.isArray(value.choices) && int(value.revision) && (value.deadlineMs === null || int(value.deadlineMs)) &&
    (value.authority === null || authorityValid(value.authority));
}
const offer = value => fields(value, ['offerId', 'seatId', 'expiresAtMs']) && id(value.offerId) && id(value.seatId) && int(value.expiresAtMs);
const action = value => fields(value, ['submissionId', 'status']) && id(value.submissionId) && statusValid(value.status);
const selection = (result, request) => result.gameId === request.gameId && result.definitionVersion === request.definitionVersion;
const memberCommands = new Set(['join', 'resume', 'leave', 'observe', 'claim', 'snapshot', 'action', 'input']);

function checkResult(op, value, data) {
  let ok;
  switch (op) {
    case 'create': ok = fields(value, ['gameId', 'definitionVersion', 'public']) && selection(value, data); break;
    case 'join': case 'resume':
      ok = fields(value, ['gameId', 'definitionVersion', 'memberId', 'projection', 'offers']) && selection(value, data) &&
        id(value.memberId) && (op !== 'resume' || value.memberId === data.memberId) && projection(value.projection) &&
        Array.isArray(value.offers) && value.offers.every(offer);
      break;
    case 'observe': case 'snapshot': ok = projection(value); break;
    case 'offer': ok = offer(value); break;
    case 'claim': ok = authorityValid(value); break;
    case 'revoke': ok = fields(value, ['status']) && ['vacant', 'draining'].includes(value.status); break;
    case 'action': case 'acknowledge': ok = action(value); break;
    default: ok = fields(value, []);
  }
  check(ok);
}

export function createRoomClient({ url, token, onEvent, fetch: send = globalThis.fetch } = {}) {
  check(id(url) && id(token) && typeof send === 'function' && (onEvent === undefined || typeof onEvent === 'function'));
  const headers = { Authorization: `Bearer ${token}` };
  let scope = null;
  let memberId = null;
  let cursor = null;
  let tail = Promise.resolve();
  let disconnected = false;

  function order(work) {
    const task = tail.then(work);
    tail = task.catch(() => {});
    return task;
  }

  async function read(path, method, value) {
    const response = await send(new URL(path, url), {
      method, headers: value === undefined ? headers : { ...headers, 'Content-Type': 'application/json' },
      body: value === undefined ? undefined : canonical(value), cache: 'no-store', credentials: 'omit', redirect: 'error',
    });
    if (path === '/disconnect' && response.status === 204) return [];
    check(response.headers.get('Content-Type')?.startsWith('application/x-ndjson'), 'unavailable');
    const text = await response.text();
    if (text === '') return [];
    check(text.endsWith('\n'));
    const messages = text.slice(0, -1).split('\n').map(line => replyValid(decode(line)));
    if (!response.ok) {
      check(messages.length === 1 && messages[0].error, 'unavailable');
      throw new RoomError(messages[0].error, messages[0]);
    }
    return messages;
  }

  function consume(reply, snapshot = false) {
    if (!Object.hasOwn(reply, 'epoch')) return;
    const next = { epoch: reply.epoch, sequence: reply.sequence };
    if (cursor === null || next.epoch > cursor.epoch) {
      cursor = Object.freeze(next);
    } else if (next.epoch === cursor.epoch && (next.sequence === cursor.sequence + 1 || (snapshot && next.sequence > cursor.sequence))) {
      cursor = Object.freeze(next);
    }
  }

  function event(reply, expectedScope, beginsEpoch = false) {
    const value = reply.result;
    check(expectedScope && scopeEqual(reply.scope, expectedScope) && Object.hasOwn(reply, 'epoch') &&
      fields(value, ['name', 'value']) && id(value.name));
    if (value.name === 'projection') check(projection(value.value));
    else if (value.name === 'offer') check(offer(value.value));
    else if (value.name === 'outcome') check(action(value.value) && value.value.status !== 'proposed');
    const { epoch, sequence } = reply;
    const contiguous = cursor !== null && epoch === cursor.epoch && sequence === cursor.sequence + 1;
    const newEpoch = beginsEpoch && (cursor === null || epoch > cursor.epoch);
    // A later push must not run twice: once past a carrier gap, and again on safe catch-up.
    if (!contiguous && !newEpoch) return false;
    onEvent?.(reply);
    cursor = Object.freeze({ epoch, sequence });
    return true;
  }

  return Object.freeze({
    get scope() { return scope; },
    get memberId() { return memberId; },
    get cursor() { return cursor; },
    request(op, data, target) {
      return order(async () => {
        check(!disconnected, 'closed');
        const expectedScope = target ?? scope;
        const messages = await read('/command', 'POST', { version: ROOM_VERSION, op, data,
          ...(op !== 'create' && expectedScope && { scope: expectedScope }) });
        const reply = messages.pop();
        check(reply && (messages.length === 0 || (op === 'resume' && !reply.error)) &&
          (!expectedScope || !reply.scope || scopeEqual(reply.scope, expectedScope)));
        if (reply.error) {
          consume(reply);
          throw new RoomError(reply.error, reply);
        }
        checkResult(op, reply.result, data);
        check(reply.scope && (!memberCommands.has(op) || Object.hasOwn(reply, 'epoch')));
        if (messages.length) {
          const first = reply.sequence - messages.length;
          for (let i = 0; i < messages.length; i++) {
            check(messages[i].epoch === reply.epoch && messages[i].sequence === first + i);
          }
          for (let i = 0; i < messages.length; i++) event(messages[i], expectedScope, i === 0);
        }
        if (op === 'create' || op === 'join' || op === 'resume') {
          scope = Object.freeze({ ...reply.scope });
          if (op !== 'create') memberId = reply.result.memberId;
        }
        consume(reply, op === 'snapshot' || op === 'observe' || op === 'join' || op === 'resume');
        if (op === 'leave') memberId = null;
        return reply;
      });
    },
    poll() {
      return order(async () => {
        check(!disconnected, 'closed');
        const messages = await read('/events', 'GET');
        let accepted = 0;
        for (const message of messages) if (event(message, scope)) messages[accepted++] = message;
        messages.length = accepted;
        return messages;
      });
    },
    disconnect() {
      return order(async () => {
        if (disconnected) return;
        disconnected = true;
        await read('/disconnect', 'POST');
      });
    },
  });
}
