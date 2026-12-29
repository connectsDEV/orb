import { scopeEqual } from './protocol.mjs';

export const encodeState = state => JSON.stringify(state, (_, value) => value instanceof Map ? [...value] : value);

export function decodeSnapshot(row, scope) {
  if (!row) return null;
  const state = JSON.parse(row.state);
  if (!scopeEqual(state.scope, scope)) return null;
  for (const name of ['members', 'seats', 'offers', 'decisions', 'departures']) state[name] = new Map(state[name]);
  for (const member of state.members.values()) member.decisions = new Map(member.decisions);
  if (state.admissions) state.admissions = new Map(state.admissions);
  return { state, tick: row.tick, time: row.time };
}
