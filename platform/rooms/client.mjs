import PartySocket from 'partysocket';
import { createRoomClient as createClient } from '../room/client.mjs';
import { RoomError, check, decode, fields } from '../room/protocol.mjs';
import { socketAddress } from './address.mjs';

const headers = { 'Content-Type': 'application/x-ndjson' };

export function createPartyRoomClient({ url, token, onEvent, mode = 'bound', WebSocket = globalThis.WebSocket, timeoutMs = 5000 }) {
  const endpoint = socketAddress(url, mode);
  let socket, ready, connecting, active, closed = false, sequence = 0;

  function fail(code = 'unavailable') {
    closed = true;
    const error = new RoomError(code);
    connecting?.reject(error);
    active?.reject(error);
    connecting = undefined;
    active = undefined;
    socket?.close();
  }

  function send(value) {
    check(socket?.readyState === 1 && socket.send(JSON.stringify(value)) === true, 'unavailable');
  }

  function awaitFrame(assign, work) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => fail(), timeoutMs);
      assign({ resolve(value) { clearTimeout(timer); resolve(value); }, reject(error) { clearTimeout(timer); reject(error); } });
      try { work(); } catch { fail(); }
    });
  }

  function connect() {
    if (ready) return ready;
    const { host, room, protocol } = endpoint;
    socket = new PartySocket({ host, room, party: 'room', protocol, WebSocket, startClosed: true,
      maxRetries: 0, maxEnqueuedMessages: 0, connectionTimeout: timeoutMs });
    socket.onopen = () => {
      try { send({ op: 'authenticate', token }); } catch { fail(); }
    };
    socket.onclose = () => { if (!closed) fail(); };
    socket.onerror = () => { if (!closed) fail(); };
    socket.onmessage = event => {
      if (closed) return;
      try {
        // The frame can contain several independently bounded v2 deliveries.
        const frame = JSON.parse(event.data);
        if (connecting) {
          if (fields(frame, ['op', 'error']) && frame.op === 'authenticate' && frame.error === 'forbidden') return fail('forbidden');
          check(fields(frame, ['op']) && frame.op === 'authenticated');
          const waiter = connecting;
          connecting = undefined;
          waiter.resolve();
          return;
        }
        check(active && fields(frame, ['id', 'messages']) && frame.id === active.id && Array.isArray(frame.messages));
        const waiter = active;
        active = undefined;
        waiter.resolve(frame.messages);
      } catch { fail(); }
    };
    ready = awaitFrame(waiter => { connecting = waiter; }, () => socket.reconnect());
    return ready;
  }

  const client = createClient({ url, token, onEvent, async fetch(path, init) {
    if (path.pathname === '/disconnect') {
      if (!closed) { closed = true; socket?.close(); }
      return new Response(null, { status: 204 });
    }
    check(!closed, 'unavailable');
    await connect();
    const id = String(++sequence);
    const value = path.pathname === '/command' ? { id, request: decode(init.body) } : { id, poll: true };
    const messages = await awaitFrame(waiter => { active = { id, ...waiter }; }, () => send(value));
    const body = messages.length ? `${messages.map(message => JSON.stringify(message)).join('\n')}\n` : '';
    return new Response(body, { headers, status: path.pathname === '/events' && messages.some(message => message.error) ? 409 : 200 });
  } });
  return Object.freeze(Object.create(client, { transportClosed: { get: () => closed } }));
}