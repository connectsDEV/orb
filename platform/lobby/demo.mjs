import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { listenLobby } from '@bagle/lobby';

const paths = new Map([
  ['/', [new URL('./ui/index.html', import.meta.url), 'text/html']],
  ['/beacon.mjs', [new URL('./ui/beacon.mjs', import.meta.url), 'text/javascript']],
  ['/client.mjs', [new URL(import.meta.resolve('@bagle/lobby/client')), 'text/javascript']],
  ['/style.css', [new URL(import.meta.resolve('@bagle/lobby/style.css')), 'text/css']],
]);

export async function openBeaconLobby({ createRoomClient, createRoomHost, listenLoopback,
  beaconDefinition, createBeaconGame, openBeaconGameStore }, {
  wrapExchange, wrapGameExchange, assets: supplied, storageDirectory, ...options
} = {}) {
  const assets = supplied ?? new Map(await Promise.all([...paths].map(async ([path, [file, type]]) => [path, {
    type: `${type}; charset=utf-8`, body: await readFile(file),
  }])));
  const games = new Map();
  const definition = beaconDefinition(({ scope, clock, startedAt, memberLabel }) => {
    const store = openBeaconGameStore(storageDirectory === undefined ? ':memory:'
      : join(storageDirectory, `beacon-${encodeURIComponent(scope.roomId)}.sqlite`));
    let game, base, unreported;
    // Keep the original time translation on reopen; the Room clock continues
    // to measure wall time, while Beacon starts its first turn only at Start.
    const gameTime = at => {
      const start = startedAt();
      return start === null ? base : base + at - start;
    };
    const wallTime = at => at + (startedAt() ?? clock()) - base;
    try {
      const saved = storageDirectory === undefined ? null : store.load();
      base = saved?.startMs ?? clock();
      game = createBeaconGame({ scope, startMs: base, clock: () => gameTime(clock()), label: memberLabel, store });
      if (storageDirectory !== undefined) {
        unreported = new Set();
        for (const entry of saved?.submissions ?? []) {
          if (!entry.reported) unreported.add(entry.submissionId);
        }
      }
    } catch (error) { store.close(); throw error; }
    games.set(scope.roomId, game);
    const gameExchange = request => game.exchange(request);
    const gameWire = wrapGameExchange ? wrapGameExchange(gameExchange) : gameExchange;
    const finish = ({ op, data }, reply) => {
      if (op === 'submit' && reply.result?.status === 'proposed') game.report(data.submissionId);
      if (op === 'project' && reply.result) {
        if (startedAt() === null) {
          Object.assign(reply.result, { private: null, choices: [], deadlineMs: null, decisionId: null });
        } else if (reply.result.deadlineMs !== null) {
          reply.result.deadlineMs = wallTime(reply.result.deadlineMs);
        }
      }
      return reply;
    };
    const exchange = (request, signal) => {
      let { data } = request;
      if (request.op === 'advance' || request.op === 'project') data = { ...data, serverTimeMs: gameTime(data.serverTimeMs) };
      else if (request.op === 'submit') data = { ...data, deadlineMs: gameTime(data.deadlineMs) };
      if (request.op === 'lookup' && unreported?.has(data.submissionId)) {
        // Only work recovered from disk needs settlement here; live submissions
        // commit before returning and never depend on lookup availability.
        game.report(data.submissionId);
        unreported.delete(data.submissionId);
      }
      const reply = gameWire(data === request.data ? request : { ...request, data }, signal);
      return reply?.then ? reply.then(result => finish(request, result)) : finish(request, reply);
    };
    return wrapExchange ? wrapExchange(exchange) : exchange;
  });
  try {
    const lobby = await listenLobby({ ...options, assets, definition, legacyTurns: true, storageDirectory,
      room: { createRoomClient, createRoomHost, listenLoopback },
      seats: [{ id: 'L', team: 'L' }, { id: 'R', team: 'R' }],
      chooseBot: () => 'push', isFinished: board => board.winner !== null,
      onRoomClose({ roomId }) {
        games.get(roomId).stop();
        games.delete(roomId);
      },
    });
    return Object.freeze({ url: lobby.url, async close() {
      try { await lobby.close(); }
      finally { for (const game of games.values()) game.stop(); games.clear(); }
    } });
  } catch (error) {
    for (const game of games.values()) game.stop();
    throw error;
  }
}

export async function runDemo(open) {
  const lobby = await open({ storageDirectory: process.env.BAGLE_LOBBY_STORAGE });
  console.log(`Beacon lobby: ${lobby.url}/`);
  process.once('SIGINT', () => void lobby.close());
  process.once('SIGTERM', () => void lobby.close());
}
