import { readFile } from 'node:fs/promises';
import { findPackageJSON } from 'node:module';
import { createRoomClient, ROOM_VERSION } from '@bagle/room';
import { createRoomHost, listenLoopback } from '@bagle/room/node';
import { listenLobby } from '@bagle/lobby';
import { definition } from './game.mjs';

const { gameId, definitionVersion } = definition;
const assets = new Map();
for (const [route, file, type] of [
  ['/', './index.html', 'text/html'], ['/play.mjs', './play.mjs', 'text/javascript'],
  ['/client.mjs', '@bagle/lobby/client', 'text/javascript'], ['/style.css', '@bagle/lobby/style.css', 'text/css'],
]) assets.set(route, { type: `${type}; charset=utf-8`, body: await readFile(new URL(import.meta.resolve(file))) });
async function version(name) {
  return JSON.parse(await readFile(findPackageJSON(name, import.meta.url), 'utf8')).version;
}
assets.set('/profile.json', { type: 'application/json', body: JSON.stringify({
  protocol: ROOM_VERSION, gameId, definitionVersion, room: await version('@bagle/room'), lobby: await version('@bagle/lobby'),
}) });
export function openLastLight(overrides) {
  const page = overrides ? new Map([...assets, ...overrides]) : assets;
  return listenLobby({ room: { createRoomClient, createRoomHost, listenLoopback }, definition, assets: page,
    seats: [{ id: 'Sun', team: 'Sun' }, { id: 'Moon', team: 'Moon' }],
    chooseBot: game => game.choices[0], isFinished: board => board.winner !== null,
  });
}

if (import.meta.main) {
  const lobby = await openLastLight();
  console.log(lobby.url);
  process.once('SIGINT', () => void lobby.close());
  process.once('SIGTERM', () => void lobby.close());
}
