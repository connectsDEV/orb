import { createRoomClient, RoomError } from '../../room/client.mjs';

export function sdkSocketPeer({ url, token, onEvent }, acquire) {
  let started, socket, dropped, pending, count = 0;
  async function connect() {
    const { Socket, socketUrl, handle, release } = acquire();
    try { socket = new Socket(socketUrl); }
    catch { release(); throw new RoomError('unavailable'); }
    let finishDrop;
    dropped = new Promise(resolve => { finishDrop = resolve; });
    return new Promise((resolve, reject) => {
      const fail = () => {
        const error = new RoomError('unavailable');
        release();
        reject(error);
        pending?.reject(error);
        pending = undefined;
      };
      const sendAuth = () => {
        try { socket.send(JSON.stringify({ op: 'authenticate', token: handle })); }
        catch { fail(); socket.close(); }
      };
      const receive = event => {
        let value;
        try { value = JSON.parse(event.data); }
        catch { fail(); socket.close(); return; }
        if (value?.op === 'authenticated') { resolve(); return; }
        if (!pending || value?.id !== pending.id || !Array.isArray(value.messages)) {
          fail();
          socket.close();
          return;
        }
        const { resolve: settle } = pending;
        pending = undefined;
        settle(value.messages);
      };
      socket.addEventListener('error', fail);
      socket.addEventListener('open', sendAuth, { once: true });
      socket.addEventListener('message', receive);
      socket.addEventListener('close', () => {
        socket.removeEventListener('error', fail);
        socket.removeEventListener('open', sendAuth);
        socket.removeEventListener('message', receive);
        fail();
        finishDrop();
      }, { once: true });
    });
  }
  return createRoomClient({ url, token, onEvent, async fetch(path, options) {
    if (path.pathname === '/disconnect') {
      socket?.close();
      await dropped;
      return new Response(null, { status: 204 });
    }
    await (started ??= connect());
    if (socket.readyState !== 1) throw new RoomError('unavailable');
    const id = String(++count);
    const messages = await new Promise((resolve, reject) => {
      pending = { id, resolve, reject };
      try {
        socket.send(JSON.stringify({ id, ...(path.pathname === '/events' ? { poll: true } : { request: JSON.parse(options.body) }) }));
      } catch {
        pending = undefined;
        socket.close();
        reject(new RoomError('unavailable'));
      }
    });
    return new Response(messages.map(message => `${JSON.stringify(message)}\n`).join(''), { headers: { 'Content-Type': 'application/x-ndjson' } });
  } });
}
