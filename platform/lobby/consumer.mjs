import { createRoomClient } from '@bagle/room';
import { createRoomHost, listenLoopback } from '@bagle/room/node';
import * as beacon from '@bagle/room/beacon';
import { openBeaconLobby, runDemo } from './demo.mjs';

export const openLobbyDemo = options => openBeaconLobby({ createRoomClient, createRoomHost, listenLoopback, ...beacon }, options);
if (import.meta.main) await runDemo(openLobbyDemo);
