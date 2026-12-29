import { once } from 'node:events';
import { connectSidecar } from '../godot/sidecar.mjs';
import { MAX_BYTES, decode, encode, requireThat } from '../godot/wire.mjs';
import { pinnedWs } from './tls.mjs';

// Fixed child entrypoint. No executable, host, path, credential or loader from the project.
async function run() {
  const [{ assignment, port, cert, staleEpoch }] = await once(process, 'message');
  requireThat(Number.isInteger(port) && port > 0 && port <= 65535);
  const url = `wss://127.0.0.1:${port}/game`;
  const Ws = await pinnedWs();
  let staleInput, priorEvents;
  class LocalSocket extends Ws {
    constructor(endpoint) {
      requireThat(endpoint === url);
      super(endpoint, { ca: cert, rejectUnauthorized: true, agent: false, maxPayload: MAX_BYTES,
        handshakeTimeout: 2000, perMessageDeflate: false, followRedirects: false });
      this.once('upgrade', response => {
        requireThat(response.socket.encrypted && response.socket.authorized);
        process.send({ type: 'verified' });
      });
      this.once('close', (code, reason) => {
        if (code === 4000 && reason.toString() === 'forbidden') process.send({ type: 'forbidden' });
      });
    }
    send(data, ...args) {
      // Inject a valid event-bearing input response under a fenced epoch, not a malformed frame.
      if (staleEpoch) {
        const frame = decode(data);
        if (frame.op === 'reply' && frame.reply.messageId === staleInput) {
          requireThat(priorEvents?.length === 1);
          process.send({ type: 'stale-input' });
          frame.reply.result.events = priorEvents;
          data = encode({ ...frame, epoch: staleEpoch });
        } else if (frame.reply?.result?.events?.length) priorEvents = frame.reply.result.events;
      }
      super.send(data, ...args);
    }
  }
  const peer = connectSidecar({ url, assignment, WebSocket: LocalSocket, timeoutMs: 3000,
    engine: {
      async request(request, signal) {
        if (request.op === 'advance' && request.data.frames.length) staleInput = request.messageId;
        const answer = once(process, 'message', { signal });
        process.send({ type: 'request', request });
        const [reply] = await answer;
        return reply;
      },
      close() { process.removeListener('disconnect', disconnected); },
    },
  });
  function disconnected() { peer.close(); }
  process.once('disconnect', disconnected);
  try {
    await peer.ready;
    process.send({ type: 'ready' });
    await peer.done;
  } catch (error) {
    if (error.code !== 'unavailable') throw error;
  } finally {
    if (process.connected) process.disconnect();
  }
}

if (import.meta.main && process.send) await run();
