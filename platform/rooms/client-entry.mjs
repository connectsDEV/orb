import { createRoomClient as createNodeClient } from '../room/client.mjs';
import { createPartyRoomClient } from './client.mjs';

export { createPartyRoomClient };

// Shared Beacon browser application: only its carrier depends on the selected host.
export function createRoomClient(options) {
  const url = new URL(options.url);
  return url.pathname.startsWith('/parties/room/') ? createPartyRoomClient({ ...options, mode: 'loopback' }) : createNodeClient(options);
}
