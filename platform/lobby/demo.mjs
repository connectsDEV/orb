import { readFile } from 'node:fs/promises';
import { listenLobby } from '@bagle/lobby';

const paths = new Map([
  ['/', [new URL('./ui/index.html', import.meta.url), 'text/html']],
  ['/beacon.mjs', [new URL('./ui/beacon.mjs', import.meta.url), 'text/javascript']],
  ['/client.mjs', [new URL(import.meta.resolve('@bagle/lobby/client')), 'text/javascript']],
  ['/style.css', [new URL(import.meta.resolve('@bagle/lobby/style.css')), 'text/css']],
]);

export async function openBeaconLobby({ createRoomClient, createRoomHost, listenLoopback,
  beaconDefinition, createBeaconGame, openBeaconGameStore }, { wrapExchange, assets: supplied, ...options } = {}) {
  const assets = supplied ?? new Map(await Promise.all([...paths].map(async ([path, [file, type]]) => [path, {
    type: `${type}; charset=utf-8`, body: await readFile(file),
  }])));
  const games = new Map();
  const definition = beaconDefinition(({ scope, clock, startedAt, memberLabel }) => {
    const base = clock();
    // The room may admit members while the game is waiting. Translate its time
    // so the original Beacon rules get their full first turn only after Start.
    const gameTime = at => {
      const start = startedAt();
      return start === null ? base : base + at - start;
    };
    const wallTime = at => at + (startedAt() ?? clock()) - base;
    const store = openBeaconGameStore(':memory:');
    let game;
    try { game = createBeaconGame({ scope, startMs: base, clock: () => gameTime(clock()), label: memberLabel, store }); }
    catch (error) { store.close(); throw error; }
    games.set(scope.roomId, game);
    const exchange = request => {
      let { data } = request;
      if (request.op === 'advance' || request.op === 'project') data = { ...data, serverTimeMs: gameTime(data.serverTimeMs) };
      else if (request.op === 'submit') data = { ...data, deadlineMs: gameTime(data.deadlineMs) };
      const reply = game.exchange(data === request.data ? request : { ...request, data });
      if (request.op === 'submit' && reply.result?.status === 'proposed') game.report(data.submissionId);
      if (request.op === 'project' && reply.result) {
        if (startedAt() === null) {
          Object.assign(reply.result, { private: null, choices: [], deadlineMs: null, decisionId: null });
        } else if (reply.result.deadlineMs !== null) {
          reply.result.deadlineMs = wallTime(reply.result.deadlineMs);
        }
      }
      return reply;
    };
    return wrapExchange ? wrapExchange(exchange) : exchange;
  });
  try {
    const lobby = await listenLobby({ ...options, assets, definition, legacyTurns: true,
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
  const lobby = await open();
  console.log(`Beacon lobby: ${lobby.url}/`);
  process.once('SIGINT', () => void lobby.close());
  process.once('SIGTERM', () => void lobby.close());
}
