import type { Delivery, RoomClient } from '../room/client.mjs';

/** One physical carrier. After a drop, create a new client and explicitly resume using the previous cursor. */
export function createPartyRoomClient<Public = unknown, Private = unknown, Choice = unknown,
  Input = unknown, Events extends object = {}>(options: Readonly<{
    url: string;
    token: string;
    mode?: 'bound' | 'loopback';
    WebSocket?: typeof globalThis.WebSocket;
    timeoutMs?: number;
    onEvent?: (message: Delivery<Public, Private, Choice, Events>) => void;
  }>): RoomClient<Public, Private, Choice, Input, Events> & Readonly<{ transportClosed: boolean }>;
