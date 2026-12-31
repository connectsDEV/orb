import { RoomError } from '@bagle/room';
import { bindKartRoom } from './room-input.mjs';

function requireReady(condition) {
  if (!condition) throw new RoomError('unavailable');
}

// Private game-side composition: the trusted supervisor supplies one approved
// startEngine pipe. No room field can select a process, script, or method.
export async function openKartEngine({ scope, profile, seed, pipe, signal }) {
  const lifetime = new AbortController();
  let sequence = 0;
  let tail = Promise.resolve();
  let startedAt;
  let requestBytes = 0;
  let responseBytes = 0;
  function close() {
    if (lifetime.signal.aborted) return;
    lifetime.abort();
    signal.removeEventListener('abort', close);
    pipe.close();
  }
  function checkLive() {
    requireReady(!lifetime.signal.aborted && !signal.aborted);
  }
  function command(op, ...args) {
    // Item enqueue is asynchronous and lookup does not block the Room clock.
    // The native pipe itself allows only one outstanding line. No retransmit.
    const result = tail.then(async () => {
      checkLive();
      const seq = ++sequence;
      const line = { seq, op, args };
      const bytes = Buffer.byteLength(JSON.stringify(line)) + 1;
      requireReady(Number.isSafeInteger(seq) && bytes <= 8192);
      const reply = await pipe.request(line, lifetime.signal);
      checkLive();
      requireReady(reply?.seq === seq && Object.hasOwn(reply, 'result') && Object.keys(reply).length === 2);
      if (startedAt !== undefined && op !== 'metrics') {
        requestBytes += bytes;
        responseBytes += Buffer.byteLength(JSON.stringify(reply)) + 1;
      }
      return reply.result;
    });
    tail = result.then(() => {}, close);
    return result;
  }
  async function accepted(op, ...args) {
    const result = await command(op, ...args);
    if (result !== true) close();
    requireReady(result === true);
    return result;
  }
  const race = {
    async binding(...args) {
      const active = await command('binding', ...args);
      requireReady(typeof active === 'boolean');
      return active;
    },
    read: seat => command('read', seat),
    advance: (tick, frames) => accepted('advance', tick, frames),
    enqueueItem: order => accepted('enqueue', order),
    lookup: submission => command('lookup', submission),
  };
  try {
    signal.addEventListener('abort', close, { once: true });
    checkLive();
    const { projectId, buildId, roomId } = scope;
    const game = bindKartRoom({ projectId, buildId, openRace: () => race });
    requireReady([projectId, buildId, roomId].every(id => typeof id === 'string' && id.length > 0) &&
      profile.gameId === game.gameId && profile.definitionVersion === game.definitionVersion &&
      Number.isInteger(seed) && seed > 0 && seed <= 0x7fffffff);
    await accepted('setup', seed);
    const exchange = await game.exchange({ scope: { projectId, buildId, roomId }, clock: Date.now, signal: lifetime.signal });
    checkLive();
    const engine = Object.freeze({ close, async request(message, cancellation) {
      checkLive();
      cancellation.addEventListener('abort', close, { once: true });
      try {
        requireReady(!cancellation.aborted);
        const reply = await exchange(message, lifetime.signal);
        checkLive();
        return reply;
      } catch (error) {
        close();
        throw error;
      } finally { cancellation.removeEventListener('abort', close); }
    } });
    return Object.freeze({
      engine,
      start() {
        checkLive();
        requireReady(startedAt === undefined);
        startedAt = performance.now();
        return accepted('start');
      },
      async metrics() {
        checkLive();
        requireReady(startedAt !== undefined);
        const ages = await command('metrics');
        requireReady(Array.isArray(ages) && ages.length === game.maxInputAgeMs &&
          ages.every(n => Number.isSafeInteger(n) && n >= 0));
        const samples = ages.reduce((total, count) => total + count, 0);
        requireReady(Number.isSafeInteger(samples));
        function percentile(p) {
          if (!samples) return null;
          let rank = Math.ceil(samples * p);
          return ages.findIndex(count => (rank -= count) <= 0);
        }
        // Compact JSON + LF equivalents, not TCP, WSS or rendered-player traffic.
        return { samples, p50Ms: percentile(0.5), p95Ms: percentile(0.95),
          elapsedMs: performance.now() - startedAt, requestBytes, responseBytes };
      },
    });
  } catch (error) {
    close();
    throw error;
  }
}
