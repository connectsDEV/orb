export const ROOM_VERSION = 'bagle/room/v2';
export const MAX_MESSAGE_BYTES = 256 * 1024;
const maxDepth = 48;

export class RoomError extends Error {
  constructor(code, reply) {
    super(code);
    this.name = 'RoomError';
    this.code = code;
    if (reply !== undefined) this.reply = reply;
  }
}

export const check = (condition, code = 'malformed') => {
  if (!condition) throw new RoomError(code);
};
export const id = value => typeof value === 'string' && value.length > 0;
export const int = (value, minimum = 0) => Number.isSafeInteger(value) && value >= minimum;
const number = value => typeof value === 'number' && Number.isFinite(value) &&
  (!Number.isInteger(value) || Number.isSafeInteger(value));
export const record = value => value !== null && typeof value === 'object' &&
  (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
export const fields = (value, required, optional = []) => record(value) &&
  required.every(key => Object.hasOwn(value, key)) &&
  Object.keys(value).every(key => required.includes(key) || optional.includes(key));

// JSON.parse discards duplicate keys (including keys equivalent after unescaping).
// Decode one strict JSON value and retain object names until their scope closes.
export function decode(text) {
  check(typeof text === 'string' && text.length <= MAX_MESSAGE_BYTES);
  let at = 0;
  const token = /[\x20\t\n\r]*(?:([{}\[\],:])|("(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*")|(-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)|(true|false|null))/y;
  let current;
  function next() {
    token.lastIndex = at;
    current = token.exec(text);
    if (current) at = token.lastIndex;
    return current?.[1];
  }
  function value(depth) {
    check(current && depth <= maxDepth);
    const [, mark, string, digits, atom] = current;
    if (mark === '{') {
      const out = {};
      if (next() !== '}') {
        do {
          check(current?.[2]);
          const key = JSON.parse(current[2]);
          check(!Object.hasOwn(out, key) && next() === ':');
          next();
          const item = value(depth + 1);
          if (key === '__proto__') Object.defineProperty(out, key, { value: item, enumerable: true });
          else out[key] = item;
        } while (current?.[1] === ',' && (next(), true));
        check(current?.[1] === '}');
      }
      next();
      return out;
    }
    if (mark === '[') {
      const out = [];
      if (next() !== ']') {
        do out.push(value(depth + 1));
        while (current?.[1] === ',' && (next(), true));
        check(current?.[1] === ']');
      }
      next();
      return out;
    }
    check(!mark);
    const result = string !== undefined ? JSON.parse(string) : digits !== undefined ? Number(digits) : JSON.parse(atom);
    check(digits === undefined || number(result));
    next();
    return result;
  }
  next();
  const result = value(0);
  check(!current && /^[\x20\t\r\n]*$/.test(text.slice(at)));
  return result;
}

// Structural identity for validated JSON. Object insertion order is not part of a choice.
export function canonical(value, depth = 0) {
  check(depth <= maxDepth);
  if (value === null || typeof value === 'boolean' || typeof value === 'string' || number(value)) return JSON.stringify(value);
  if (Array.isArray(value)) {
    const entries = [];
    for (const item of value) entries.push(canonical(item, depth + 1));
    return `[${entries.join(',')}]`;
  }
  check(record(value));
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key], depth + 1)}`).join(',')}}`;
}

const scopeKeys = ['projectId', 'buildId', 'roomId'];
export const scopeValid = value => fields(value, scopeKeys) && scopeKeys.every(key => id(value[key]));
export const scopeEqual = (a, b) => scopeKeys.every(key => a?.[key] === b?.[key]);
export const authorityValid = value => fields(value, ['seatId', 'generation']) && id(value.seatId) && int(value.generation, 1);
export const authorityEqual = (a, b) => a === b || (a !== null && b !== null && a.seatId === b.seatId && a.generation === b.generation);
export const outcomeValid = value => value === 'applied' || value === 'rejected';
export const statusValid = value => value === 'proposed' || outcomeValid(value);
const selection = ['gameId', 'definitionVersion'];
const cursorValid = cursor => cursor === null || (fields(cursor, ['epoch', 'sequence']) && int(cursor.epoch, 1) && int(cursor.sequence));
export const errorCodes = new Set(['malformed', 'unsupported_version', 'unsupported_game', 'forbidden', 'expired', 'revoked', 'stale', 'conflict', 'unavailable', 'pending_effect', 'illegal_choice', 'already_acted', 'closed']);

const operations = Object.freeze({
  create: selection,
  join: [...selection, 'admission'],
  resume: [...selection, 'memberId', 'after'],
  leave: [], observe: [], snapshot: [], close: [],
  offer: ['seatId', 'memberId', 'expiresAtMs'],
  claim: ['offerId'],
  revoke: ['seatId', 'generation'],
  action: ['seatId', 'generation', 'revision', 'key', 'choice'],
  input: ['seatId', 'generation', 'epoch', 'frame', 'sampleTick', 'value'],
  acknowledge: ['submissionId', 'outcome'],
});
const ids = new Set([...selection, 'admission', 'memberId', 'seatId', 'offerId', 'key', 'submissionId']);
const counts = new Set(['frame', 'revision', 'sampleTick', 'expiresAtMs']);

export function requestValid(value) {
  check(record(value) && typeof value.version === 'string');
  check(value.version === ROOM_VERSION, 'unsupported_version');
  check(typeof value.op === 'string' && Object.hasOwn(operations, value.op));
  const { op, data, scope } = value;
  check(fields(value, op === 'create' ? ['version', 'op', 'data'] : ['version', 'op', 'data', 'scope']));
  if (op !== 'create') check(scopeValid(scope));
  check(fields(data, operations[op]));
  for (const [key, item] of Object.entries(data)) {
    if (ids.has(key)) check(id(item));
    else if (counts.has(key)) check(int(item));
    else if (key === 'epoch' || key === 'generation') check(int(item, 1));
    else if (key === 'after') check(cursorValid(item));
    else if (key === 'outcome') check(outcomeValid(item));
  }
  return value;
}

// Closed JSON Schema subset. The message byte/depth budget also bounds every schema.
export function schemaCheck(schema) {
  check(record(schema));
  if (Object.hasOwn(schema, 'anyOf')) {
    check(fields(schema, ['anyOf']) && Array.isArray(schema.anyOf) && schema.anyOf.length > 0);
    const choices = schema.anyOf.map(schemaCheck);
    return value => choices.some(is => is(value));
  }
  if (Object.hasOwn(schema, 'enum') || Object.hasOwn(schema, 'const')) {
    if (Object.hasOwn(schema, 'const')) check(fields(schema, ['const']));
    else check(fields(schema, ['enum']) && Array.isArray(schema.enum) && schema.enum.length > 0);
    const allowed = new Set((Object.hasOwn(schema, 'const') ? [schema.const] : schema.enum).map(value => canonical(value)));
    return value => allowed.has(canonical(value));
  }
  switch (schema.type) {
    case 'object': {
      check(fields(schema, ['type', 'properties', 'additionalProperties'], ['required']) &&
        record(schema.properties) && schema.additionalProperties === false);
      const properties = new Map(Object.entries(schema.properties).map(([key, child]) => [key, schemaCheck(child)]));
      const required = schema.required ?? [];
      check(Array.isArray(required) && required.every(key => typeof key === 'string' && properties.has(key)));
      return value => record(value) && required.every(key => Object.hasOwn(value, key)) &&
        Object.keys(value).every(key => properties.get(key)?.(value[key]));
    }
    case 'array': {
      check(fields(schema, ['type', 'items'], ['maxItems', 'minItems']) &&
        int(schema.minItems ?? 0) && int(schema.maxItems ?? MAX_MESSAGE_BYTES) &&
        (schema.minItems ?? 0) <= (schema.maxItems ?? MAX_MESSAGE_BYTES));
      const item = schemaCheck(schema.items);
      return value => {
        if (!Array.isArray(value) || value.length < (schema.minItems ?? 0) || value.length > (schema.maxItems ?? MAX_MESSAGE_BYTES)) return false;
        for (const entry of value) if (!item(entry)) return false;
        return true;
      };
    }
    case 'integer': case 'number':
      check(fields(schema, ['type'], ['minimum', 'maximum']) && number(schema.minimum ?? 0) && number(schema.maximum ?? 0) &&
        (schema.minimum ?? -Infinity) <= (schema.maximum ?? Infinity));
      return value => number(value) && (schema.type === 'number' || Number.isSafeInteger(value)) &&
        value >= (schema.minimum ?? -Infinity) && value <= (schema.maximum ?? Infinity);
    case 'string':
      check(fields(schema, ['type'], ['minLength', 'maxLength']) && int(schema.minLength ?? 0) &&
        int(schema.maxLength ?? MAX_MESSAGE_BYTES) && (schema.minLength ?? 0) <= (schema.maxLength ?? MAX_MESSAGE_BYTES));
      return value => typeof value === 'string' && value.length >= (schema.minLength ?? 0) && value.length <= (schema.maxLength ?? MAX_MESSAGE_BYTES);
    case 'boolean': case 'null':
      check(fields(schema, ['type']));
      return schema.type === 'null' ? value => value === null : value => typeof value === 'boolean';
    default: throw new RoomError('malformed');
  }
}

export function replyValid(reply) {
  const keys = ['version', 'messageId', 'tick', 'serverTimeMs'];
  check(fields(reply, keys, ['scope', 'sequence', 'epoch', 'result', 'error']) && reply.version === ROOM_VERSION &&
    id(reply.messageId) && int(reply.tick) && int(reply.serverTimeMs) &&
    (Object.hasOwn(reply, 'error') ? errorCodes.has(reply.error) && !Object.hasOwn(reply, 'result') : Object.hasOwn(reply, 'result')) &&
    (!Object.hasOwn(reply, 'scope') || scopeValid(reply.scope)) &&
    (Object.hasOwn(reply, 'epoch') ? int(reply.epoch, 1) && int(reply.sequence, 1) : !Object.hasOwn(reply, 'sequence')));
  return reply;
}
