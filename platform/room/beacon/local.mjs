import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRoomClient } from '@bagle/room';
import { createRoomHost, listenLoopback } from '@bagle/room/node';
import { createBeaconGame } from './game.mjs';

export const beacon = Object.freeze({ gameId: 'beacon', definitionVersion: '2.1' });
const projectId = 'beacon-example';
const buildId = 'beacon-2.1';
const oneOf = (...values) => ({ enum: values });
const integer = (minimum, maximum) => ({ type: 'integer', minimum, maximum });
const object = properties => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const label = { type: 'string', maxLength: 64 };
const seat = oneOf('L', 'R');
const choice = oneOf('push', 'hold');
const turn = integer(1, 15);
const nullable = schema => ({ anyOf: [{ type: 'null' }, schema] });
const intentRecorded = { submissionId: { type: 'string', maxLength: 256 }, seatId: seat, turn };

const schemas = {
  public: object({ turn, resolvedTurn: integer(0, 15), position: integer(0, 8), L: label, R: label, winner: oneOf(null, 'L', 'R', 'tie') }),
  private: nullable(object({
    distanceToHome: integer(0, 8),
    intent: nullable(object({ submissionId: intentRecorded.submissionId, choice, status: oneOf('applied') })),
  })),
  choice, input: { type: 'null' }, events: { intentRecorded: object(intentRecorded) },
};

/** Run the original game locally with an injected authoritative clock. No provider is needed. */
export async function openLocalBeacon({ directory, startMs, clock, graceMs, idleMs, withholdOutcomeResponses = false }) {
  const labels = new Map();
  const filename = join(directory, 'rooms.sqlite');
  let host, loopback, operator, games;

  function client(role, principal, { onEvent, factory = createRoomClient, scope } = {}) {
    const token = loopback.credential({ role, principal, projectId, buildId, ...(scope && { scope }) });
    return factory({ url: loopback.url, token, onEvent });
  }

  async function open(scope) {
    games = new Map();
    host = await createRoomHost({ filename, clock, graceMs, idleMs, games: [{
      ...beacon, projectId, buildId, maxInputAgeMs: 100, schemas,
      exchange: ({ scope }) => {
        const path = join(directory, `game-${encodeURIComponent(scope.roomId)}.json`);
        const game = createBeaconGame({
          startMs,
          label: memberId => labels.get(memberId) ?? memberId,
          load() {
            try { return JSON.parse(readFileSync(path, 'utf8')); }
            catch (error) { if (error.code !== 'ENOENT') throw error; }
          },
          save(state) {
            writeFileSync(`${path}.next`, JSON.stringify(state), { flush: true });
            renameSync(`${path}.next`, path);
          },
        });
        games.set(scope.roomId, game);
        return async ({ version, scope, messageId, op, data }) => ({
          version, scope, messageId,
          result: op === 'lookup' ? game.lookup(data, { reportedOnly: withholdOutcomeResponses }) : game[op](data),
        });
      },
    }] });
    try {
      loopback = await listenLoopback(host);
      operator = client('host', 'beacon-operator', { scope });
    } catch (error) {
      await stop();
      throw error;
    }
  }

  async function stop() {
    const carrier = loopback;
    const runtime = host;
    loopback = host = operator = undefined;
    try { await carrier?.close(); }
    finally { await runtime?.shutdown(); }
  }

  await open();
  return {
    get operator() { return operator; },
    create: () => operator.request('create', beacon),
    admit: (scope, principal, expiresAtMs) => host.admit(scope, principal, expiresAtMs),
    label(memberId, name) { labels.set(memberId, name); },
    connect: (principal, onEvent, factory) => client('participant', principal, { onEvent, factory }),
    advance: scope => host.advance(scope),
    checkpoint: scope => host.checkpoint(scope),
    commit: (scope, submissionId) => games.get(scope.roomId).commit(submissionId),
    effects: scope => games.get(scope.roomId).effects(),
    async acknowledge(scope, submissionId) {
      const outcome = games.get(scope.roomId).report(submissionId);
      return host.acknowledge(scope, submissionId, outcome);
    },
    async restart(scope) {
      await stop();
      await open(scope);
      await host.restore(scope);
    },
    stop,
  };
}
