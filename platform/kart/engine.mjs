import { RoomError } from '@bagle/room';
import { bindKartRoom } from './room-input.mjs';

function requireReady(condition) {
  if (!condition) throw new RoomError('unavailable');
}

// Private game-side composition: the trusted supervisor supplies one approved
// startEngine pipe. No room field can select a process, script, or method.
export async function openKartEngine({ scope, profile, epoch, seed, pipe, signal, broker, reconcile }) {
  const lifetime = new AbortController();
  let sequence = 0;
  let tail = Promise.resolve();
  let startedAt;
  let firstInputMs;
  let halting = false;
  const unsettled = new Map();
  let awaitingCut = false;
  let lease;
  const assignment = { scope: { ...scope }, profile: { ...profile }, epoch };
  let requestBytes = 0;
  let responseBytes = 0;
  let skippedEmpty = 0;
  function close() {
    if (lifetime.signal.aborted) return;
    lifetime.abort();
    signal.removeEventListener('abort', close);
    pipe.lost.removeEventListener('abort', close);
    pipe.close();
    if (lease && !lease.signal.aborted) broker.interrupt();
  }
  function checkLive() {
    requireReady(!lifetime.signal.aborted && !signal.aborted);
    lease?.assertCurrent();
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
  function settleItems(final = false) {
    if (!awaitingCut && !final) return;
    awaitingCut = false;
    for (const [id, pending] of unsettled) {
      if (pending && !final) continue;
      const lookup = Promise.resolve().then(() => {
        checkLive();
        return reconcile(assignment.scope, id);
      }).then(result => {
        if (result?.submissionId === id && ['applied', 'rejected'].includes(result.status)) unsettled.delete(id);
      }, () => {}); // Keep the unresolved ID fenced. Never redispatch.
      unsettled.set(id, lookup);
    }
  }

  const race = {
    get halted() { return halting; },
    async binding(...args) {
      const active = await command('binding', ...args);
      requireReady(typeof active === 'boolean');
      return active;
    },
    read: seat => command('read', seat),
    async advance(tick, frames) {
      // Room repeats live samples across ticks. The server-issued timestamp,
      // not the first tick that happened to expose a sample, decides admission.
      for (const seat in frames) {
        if (firstInputMs === undefined || frames[seat].issuedAtMs < firstInputMs) delete frames[seat];
      }
      // Native physics is autonomous after start. Keep the initial handshake,
      // every repeated sample, and the cut that settles a queued item.
      if (firstInputMs !== undefined && !awaitingCut && Object.keys(frames).length === 0) {
        checkLive();
        skippedEmpty++;
        return true;
      }
      await accepted('advance', tick, frames);
      // A completed step lets the host look up native outcomes in Room order.
      // Never wait for a callback from the same Room turn or retransmit an item.
      // Once halt starts, the final drain exclusively owns any remaining IDs.
      if (!halting) settleItems();
      return true;
    },
    enqueueItem(order) {
      unsettled.set(order.submissionId, null);
      awaitingCut = true;
      return accepted('enqueue', order);
    },
    lookup: submission => command('lookup', submission),
  };
  try {
    signal.addEventListener('abort', close, { once: true });
    pipe.lost.addEventListener('abort', close, { once: true });
    requireReady(!pipe.lost.aborted);
    checkLive();
    const { projectId, buildId, roomId } = scope;
    const game = bindKartRoom({ projectId, buildId, openRace: () => race });
    requireReady(Number.isSafeInteger(epoch) && epoch > 0 && pipe.exited instanceof Promise &&
      typeof broker?.sealLiveProcess === 'function' && typeof reconcile === 'function' &&
      [projectId, buildId, roomId].every(id => typeof id === 'string' && id.length > 0) &&
      profile.gameId === game.gameId && profile.definitionVersion === game.definitionVersion &&
      Number.isInteger(seed) && seed > 0 && seed <= 0x7fffffff);
    await accepted('setup', seed, game.maxInputAgeMs);
    const exchange = await game.exchange({ scope: { projectId, buildId, roomId }, clock: Date.now, signal: lifetime.signal });
    checkLive();
    const engine = Object.freeze({ close, attached(session, cut) {
      checkLive();
      requireReady(!lease && cut === null);
      lease = broker.sealLiveProcess(assignment, session, pipe.exited);
      lease.signal.addEventListener('abort', close, { once: true });
    }, async request(message, cancellation) {
      checkLive();
      requireReady(lease);
      cancellation.addEventListener('abort', close, { once: true });
      try {
        requireReady(!cancellation.aborted && (startedAt !== undefined || message.op !== 'submit'));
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
      async start() {
        checkLive();
        requireReady(lease && broker.ready && startedAt === undefined);
        startedAt = performance.now();
        await accepted('start');
        firstInputMs = Date.now() + 1;
        return true;
      },
      async closeRoom(creator) {
        checkLive();
        const { projectId, buildId, roomId } = assignment.scope;
        requireReady(firstInputMs !== undefined && !halting && creator.scope?.projectId === projectId &&
          creator.scope.buildId === buildId && creator.scope.roomId === roomId && creator.memberId === null);
        halting = true;
        firstInputMs = undefined;
        try {
          // Quiesce physics first. Leave the pipe open for ordered revocations
          // and lookup of any action the native step already decided.
          await accepted('halt');
          checkLive();
          // No later Room tick is guaranteed. Halt rejects anything not already
          // consumed. Finish original-ID lookups outside the Room order.
          await Promise.all(unsettled.values());
          checkLive();
          // A previous lookup may have missed the final cut. Refresh only
          // unresolved IDs once; a confirmed receipt was already removed.
          if (unsettled.size) {
            settleItems(true);
            await Promise.all(unsettled.values());
            checkLive();
            requireReady(unsettled.size === 0);
          }
          const reply = await creator.request('close', {});
          checkLive();
          return reply;
        } catch (error) {
          close();
          throw error;
        }
      },
      async metrics() {
        checkLive();
        requireReady(startedAt !== undefined);
        const { ages, drivers, timing } = await command('metrics');
        const validTime = sample => [sample.count, sample.totalUs, sample.maxUs]
          .every(n => Number.isSafeInteger(n) && n >= 0) && sample.maxUs <= sample.totalUs;
        requireReady(validTime(timing.mailbox) && validTime(timing.physics));
        requireReady(Array.isArray(ages) && ages.length === game.maxInputAgeMs &&
          ages.every(n => Number.isSafeInteger(n) && n >= 0));
        const samples = ages.reduce((total, count) => total + count, 0);
        let applied = 0;
        for (const seat of ['host', 'guest']) {
          const row = drivers[seat];
          requireReady(['received', 'taken', 'fenced', 'missing', 'noClock', 'early', 'expired', 'applied']
            .every(key => Number.isSafeInteger(row[key]) && row[key] >= 0));
          requireReady(row.applied <= row.taken && row.taken <= row.received &&
            (row.minAgeMs === null && row.maxAgeMs === null && !row.applied ||
             Number.isSafeInteger(row.minAgeMs) && Number.isSafeInteger(row.maxAgeMs) && row.minAgeMs <= row.maxAgeMs));
          const window = timing.paired[seat];
          requireReady(['eligible', 'delivered', 'applied', 'early', 'expired', 'noClock', 'fenced', 'missing']
            .every(key => Number.isSafeInteger(window[key]) && window[key] >= 0));
          requireReady(window.eligible <= 90 && window.eligible === window.delivered + window.missing &&
            window.delivered === window.applied + window.early + window.expired + window.noClock + window.fenced &&
            window.applied <= row.applied && validTime(window.gate) && window.gate.count === window.delivered);
          applied += row.applied;
        }
        requireReady(Number.isSafeInteger(samples) && applied === samples);
        function percentile(p) {
          if (!samples) return null;
          let rank = Math.ceil(samples * p);
          return ages.findIndex(count => (rank -= count) <= 0);
        }
        // Compact JSON + LF equivalents, not TCP, WSS or rendered-player traffic.
        return { samples, drivers, timing, skippedEmpty, p50Ms: percentile(0.5), p95Ms: percentile(0.95),
          elapsedMs: performance.now() - startedAt, requestBytes, responseBytes };
      },
    });
  } catch (error) {
    close();
    throw error;
  }
}
