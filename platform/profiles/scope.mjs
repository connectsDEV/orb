import { createHash } from 'node:crypto';

const scopeFields = ['projectId', 'buildId', 'eventId', 'sessionId', 'networkId'];
export const identifier = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value);
export const digest = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
export const sha256 = parts => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

export function exact(value, fields) {
  if (!value || typeof value !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(value)) ||
      Reflect.ownKeys(value).length !== fields.length || !fields.every(field => {
        const entry = Object.getOwnPropertyDescriptor(value, field);
        return entry?.enumerable && Object.hasOwn(entry, 'value');
      })) throw new Error('Unexpected or missing public fields.');
}

export function scopeValues(scope) {
  return scopeFields.map(field => scope[field]);
}

export function scopeFor(scope) {
  exact(scope, scopeFields);
  const values = scopeValues(scope);
  if (!values.every(identifier)) throw new Error('Invalid proof profile scope.');
  return Object.freeze(Object.fromEntries(scopeFields.map((field, i) => [field, values[i]])));
}
