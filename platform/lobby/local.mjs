import { createRoomClient } from '../room/client.mjs';
import { createRoomHost, listenLoopback } from '../room/node.mjs';
import * as beacon from '../room/beacon/index.mjs';
import { openBeaconLobby, runDemo } from './demo.mjs';

export const openLobbyDemo = options => openBeaconLobby({ createRoomClient, createRoomHost, listenLoopback, ...beacon }, options);
if (import.meta.main) await runDemo(openLobbyDemo);
