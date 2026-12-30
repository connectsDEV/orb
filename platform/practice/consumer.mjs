import { createRoomClient } from '@bagle/room';
import { createRoomHost, listenLoopback } from '@bagle/room/node';
import * as beacon from '@bagle/room/beacon';
import { listenLobby } from '@bagle/lobby';
import * as policy from '@bagle/practice-policy';
import { runPractice } from '@bagle/practice';

const kit = { createRoomClient, createRoomHost, listenLoopback, listenLobby };

export async function practiceGame(controls, binding, options) {
  const { runGamePractice } = await import('@bagle/practice/game');
  return runGamePractice({ ...controls, ...kit }, binding, options);
}

export function practice(controls, options) {
  return runPractice({ ...controls, ...kit, ...beacon, policy }, options);
}

// Explicit fixture consent only. Never use this callback for an actual player.
export function conformance(controls) {
  return practice(controls, { policyRef: '@bagle/practice-policy@0.1.0', consent: grant => grant.id,
    synthetic: true, selfReportedTokens: 909 });
}
