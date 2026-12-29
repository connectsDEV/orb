import { createHash } from 'node:crypto';
import { canonical, check, decode, fields, id, int, record, schemaCheck } from './protocol.mjs';

const reservedEvents = new Set(['projection', 'offer', 'outcome']);
export const bindingId = ({ projectId, buildId }) => JSON.stringify([projectId, buildId]);

export function gameDefinition(game) {
  const { projectId, buildId, gameId, definitionVersion, maxInputAgeMs, schemas, exchange } = game;
  check([projectId, buildId, gameId, definitionVersion].every(id) && int(maxInputAgeMs, 1) && maxInputAgeMs <= 250 && typeof exchange === 'function');
  check(fields(schemas, ['public', 'private', 'choice', 'input', 'events']));
  const pinned = decode(canonical(schemas));
  check(record(pinned.events));
  const events = new Map(Object.entries(pinned.events).map(([name, schema]) => {
    check(id(name) && !reservedEvents.has(name));
    return [name, schemaCheck(schema)];
  }));
  const publicDefinition = { projectId, buildId, gameId, definitionVersion, maxInputAgeMs, schemas: pinned };
  const stamp = createHash('sha256').update(canonical(publicDefinition)).digest('hex');
  return { public: publicDefinition, stamp, exchange,
    validate: { public: schemaCheck(pinned.public), private: schemaCheck(pinned.private), choice: schemaCheck(pinned.choice),
      input: schemaCheck(pinned.input), events } };
}
