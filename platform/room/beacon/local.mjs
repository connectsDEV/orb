import { join } from 'node:path';
import { createRoomClient } from '@bagle/room';
import { createRoomHost, listenLoopback } from '@bagle/room/node';
import { createBeaconGame } from './game.mjs';
import { openBeaconGameStore } from './game-store.mjs';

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

function openGame(options) {
  const store = openBeaconGameStore(join(options.directory, `game-${encodeURIComponent(options.scope.roomId)}.sqlite`));
  try { return createBeaconGame({ ...options, store }); }
  catch (error) { store.close(); throw error; }
}

/** Run the original game locally with an injected authoritative clock. No provider is needed. */
export async function openLocalBeacon({
  directory, startMs, clock, graceMs, idleMs, withholdOutcomeResponses = false,
  gameFactory = openGame, wrapExchange = exchange => exchange,
}) {
  const labels = new Map();
  const filename = join(directory, 'rooms.sqlite');
  let host, loopback, operator, games;

  function client(role, principal, { onEvent, factory = createRoomClient, scope } = {}) {
    const token = loopback.credential({ role, principal, projectId, buildId, ...(scope && { scope }) });
    return factory({ url: loopback.url, token, onEvent });
  }

  async function open(scope) {
    const activeGames = games = new Map();
    host = await createRoomHost({ filename, clock, graceMs, idleMs, games: [{
      ...beacon, projectId, buildId, maxInputAgeMs: 100, schemas,
      exchange: async ({ scope, clock: gameClock, signal }) => {
        const game = await gameFactory({
          directory, scope, startMs, clock: gameClock, signal,
          label: memberId => labels.get(memberId) ?? memberId,
        });
        if (signal?.aborted) {
          await game.stop?.();
          signal.throwIfAborted();
        }
        activeGames.set(scope.roomId, game);
        return wrapExchange(async (request, signal) => {
          const options = { reportedOnly: withholdOutcomeResponses, signal };
          if (game.exchange) return game.exchange(request, options);
          const { version, scope, messageId, op, data } = request;
          return { version, scope, messageId, result: await game[op](data, options) };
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
    const activeGames = games;
    loopback = host = operator = games = undefined;
    try { await carrier?.close(); }
    finally {
      try { await runtime?.shutdown(); }
      finally {
        if (activeGames) await Promise.all([...activeGames.values()].map(game => game.stop?.()));
      }
    }
  }

  await open();
  return {
    get operator() { return operator; },
    create: () => operator.request('create', beacon),
    admit: (scope, principal, expiresAtMs) => host.admit(scope, principal, expiresAtMs),
    label(memberId, name) { labels.set(memberId, name); },
    connect: (principal, onEvent, factory) => client('participant', principal, { onEvent, factory }),
    advance: scope => host.advance(scope),
    async checkpoint(scope) {
      const cut = await host.checkpoint(scope);
      await games.get(scope.roomId).confirmCheckpoint?.(cut);
      return cut;
    },
    commit: (scope, submissionId) => games.get(scope.roomId).commit(submissionId),
    effects: scope => games.get(scope.roomId).effects(),
    async acknowledge(scope, submissionId) {
      const outcome = await games.get(scope.roomId).report(submissionId);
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
