import { definition } from '../web/game.mjs';
import { createRoomClient } from '../room/client.mjs';
import { createRoomHost, listenLoopback } from '../room/node.mjs';
import { listenLobby } from '../lobby/server.mjs';
import { runGamePractice } from '@bagle/practice/game';
import { controls } from './controls.mjs';

const policy = {
  reference: 'last-light/take-two@1.0.0',
  limitation: 'Takes two when legal; it does not plan ahead.',
  choose: ({ choices }) => choices.find(choice => choice.take === 2) ?? choices[0],
};

export const binding = {
  definition,
  seats: [{ id: 'Sun', team: 'Sun' }, { id: 'Moon', team: 'Moon' }],
  chooseBot: game => game.choices[0],
  isFinished: board => board.winner !== null,
  policy,
};

export const rehearsal = {
  policyRef: 'last-light/take-two@1.0.0',
  illegalChoice: { take: 3 },
  humanChoice: game => game.choices[0],
};

export function practiceLastLight(options) {
  return runGamePractice({ ...controls, createRoomClient, createRoomHost, listenLoopback, listenLobby }, binding, {
    ...rehearsal, ...options,
  });
}

if (import.meta.main) {
  const [, , mode, ...extra] = process.argv;
  if (extra.length || (mode !== undefined && mode !== '--timeout')) {
    console.error('Usage: node platform/practice/last-light.mjs [--timeout]');
    process.exitCode = 2;
  } else {
    console.log(JSON.stringify(await practiceLastLight({
      handback: mode === '--timeout' ? 'timeout' : 'stop', consent: grant => grant.id,
    })));
  }
}
