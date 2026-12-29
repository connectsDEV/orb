import { createRoomClient } from '@bagle/room';
import { createRoomHost, listenLoopback } from '@bagle/room/node';
import * as beacon from '@bagle/room/beacon';
import { listenLobby } from '@bagle/lobby';
import * as policy from '@bagle/practice-policy';
import { runPractice } from '@bagle/practice';

export function practice(controls, options) {
  return runPractice({ ...controls, createRoomClient, createRoomHost, listenLoopback, ...beacon, listenLobby, policy }, options);
}

// Explicit fixture consent only. Never use this callback for an actual player.
export function conformance(controls) {
  return practice(controls, { policyRef: '@bagle/practice-policy@0.1.0', consent: grant => grant.id,
    synthetic: true, selfReportedTokens: 909 });
}
