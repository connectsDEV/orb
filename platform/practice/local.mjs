import { createRoomClient } from '../room/client.mjs';
import { createRoomHost, listenLoopback } from '../room/node.mjs';
import * as beacon from '../room/beacon/index.mjs';
import { listenLobby } from '../lobby/server.mjs';
import * as policy from './policy/index.mjs';
import { runPractice } from '@bagle/practice';
import { controls } from './controls.mjs';

export function practice(options) {
  return runPractice({ ...controls, createRoomClient, createRoomHost, listenLoopback, ...beacon, listenLobby, policy }, options);
}

if (import.meta.main) {
  const [, , mode, ...extra] = process.argv;
  if (extra.length || (mode !== undefined && mode !== '--synthetic')) {
    console.error('Usage: node platform/practice/local.mjs [--synthetic]');
    process.exitCode = 2;
  } else {
    const result = await practice({ policyRef: policy.reference, synthetic: mode === '--synthetic', consent: grant => grant.id });
    console.log(JSON.stringify(result));
  }
}
