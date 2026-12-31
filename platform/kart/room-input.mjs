import { ROOM_VERSION, RoomError } from '@bagle/room';

const maxInputAgeMs = 100;

// Room can abandon a call without native ever settling it. Stop waiting at
// the port boundary, before a late reply can change local lease state.
async function nativeReply(result, signal) {
  if (typeof result?.then !== 'function') return result;
  const cancelled = Promise.withResolvers();
  const abort = () => cancelled.reject(new RoomError('unavailable'));
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  try { return await Promise.race([cancelled.promise, result]); }
  finally { signal.removeEventListener('abort', abort); }
}
const object = properties => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const choice = object({ useItem: { type: 'string', minLength: 1, maxLength: 64 } });
const schemas = {
  public: object({ phase: { enum: ['idle', 'countdown', 'racing', 'done'] } }),
  private: { type: 'null' },
  choice,
  input: object({
    steer: { type: 'number', minimum: -1, maximum: 1 },
    throttle: { type: 'number', minimum: 0, maximum: 1 },
    brake: { type: 'number', minimum: 0, maximum: 1 },
    drift: { type: 'boolean' },
  }),
  events: {},
};
const sameScope = (a, b) => Object.keys(a).length === 3 &&
  a.projectId === b.projectId && a.buildId === b.buildId && a.roomId === b.roomId;
const canonical = value => JSON.stringify(value, (_, item) => item && typeof item === 'object' && !Array.isArray(item)
  ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);

/** Public Room v2 GameBinding. openRace binds a preconfigured native race to this one scope.
 * This source-only harness holds a live cut, not a recoverable checkpoint. See README.md. */
export function bindKartRoom({ projectId, buildId, openRace }) {
  return {
    projectId, buildId, gameId: 'turbo-tots-kart', definitionVersion: 'kart-input/1', maxInputAgeMs, schemas,
    async exchange({ scope, clock, signal }) {
      const race = await openRace(scope, signal);
      const leases = new Map();
      const messages = new Map();
      const submissions = new Map();
      let tick = -1;
      let motionUncertain = false;
      let tail = Promise.resolve();
      const owner = (memberId, seatId, generation) => {
        const lease = leases.get(seatId);
        return lease?.active === true && lease.memberId === memberId && lease.generation === generation;
      };
      async function fence(memberId, seatId, generation, signal) {
        const lease = leases.get(seatId);
        const matches = lease?.memberId === memberId && lease.generation === generation;
        if (matches) lease.active = false;
        const accepted = await nativeReply(race.binding(memberId, seatId, generation, false), signal);
        if (matches && accepted) leases.delete(seatId);
        return accepted;
      }

      async function dispatch(op, data, signal) {
        switch (op) {
          case 'membership': {
            const { memberId, change, authority } = data;
            if (change === 'claim' || change === 'revoke') {
              const { seatId, generation } = authority;
              if (change === 'claim') {
                if (leases.has(seatId)) return { accepted: false };
                const accepted = await nativeReply(race.binding(memberId, seatId, generation, true), signal);
                if (accepted) leases.set(seatId, { memberId, generation, active: true, epoch: 0, frame: -1 });
                return { accepted };
              }
              return { accepted: await fence(memberId, seatId, generation, signal) };
            }
            if (change === 'leave') {
              for (const [seatId, lease] of leases) if (lease.memberId === memberId) {
                if (!await fence(memberId, seatId, lease.generation, signal)) return { accepted: false };
              }
            }
            return { accepted: true };
          }
          case 'project': {
            const { memberId, authority } = data;
            const seatId = authority && owner(memberId, authority.seatId, authority.generation) ? authority.seatId : null;
            const { phase, chargeId, decisionId } = await nativeReply(race.read(seatId), signal);
            return { public: { phase }, private: null, choices: chargeId === null || seatId === null ? [] : [{ useItem: chargeId }],
              deadlineMs: null, decisionId: seatId === null ? null : decisionId };
          }
          case 'submit': {
            const { submissionId, memberId, seatId, generation, decisionId, choice: { useItem } } = data;
            const previous = submissions.get(submissionId);
            const fingerprint = canonical(data);
            if (previous !== undefined) {
              if (previous !== fingerprint) throw new RoomError('conflict');
              return { status: 'proposed' };
            }
            if (!owner(memberId, seatId, generation) || useItem !== decisionId) return { status: 'rejected' };
            // Record possible dispatch before calling native. Even if the reply never arrives, only lookup may follow.
            submissions.set(submissionId, fingerprint);
            // An enqueue reply (including a rejection or a hung delivery) is not an outcome.
            // Native orders enqueue, physics commits, and fences; only lookup can resolve this ID.
            void Promise.resolve().then(() => race.enqueueItem({ submissionId, memberId, seatId, generation, chargeId: useItem }))
              .catch(() => {});
            return { status: 'proposed' };
          }
          case 'advance': {
            if (data.tick <= tick) throw new RoomError('stale');
            const now = Math.max(data.serverTimeMs, clock());
            const frames = Object.create(null);
            for (const sample of data.frames) {
              const { seatId, generation, epoch, frame, sampleTick, expiresAtMs, value } = sample;
              const lease = leases.get(seatId);
              if (!lease?.active || lease.generation !== generation || epoch < lease.epoch ||
                  (epoch === lease.epoch && frame < lease.frame)) continue;
              const basis = canonical([sampleTick, expiresAtMs, value]);
              if (epoch === lease.epoch && frame === lease.frame && basis !== lease.basis) continue;
              Object.assign(lease, { epoch, frame, basis });
              const issuedAtMs = expiresAtMs - maxInputAgeMs;
              if (issuedAtMs <= now && now < expiresAtMs && sampleTick <= data.tick) {
                frames[seatId] = { generation, epoch, issuedAtMs, expiresAtMs, value };
              }
            }
            let retired;
            try {
              // A reply retires all these samples, whether consumed by physics or dropped.
              // Never let a successful resume cross an ambiguous native motion delivery.
              retired = await nativeReply(race.advance(data.tick, frames), signal);
            } catch (error) {
              motionUncertain = true;
              throw error;
            }
            if (!retired) throw new RoomError('unavailable');
            tick = data.tick;
            return { events: [] };
          }
          case 'lookup':
            return { status: submissions.has(data.submissionId) ? await nativeReply(race.lookup(data.submissionId), signal) : 'unknown' };
          case 'checkpoint':
            if (data.tick !== tick) throw new RoomError('unavailable');
            return { checkpointId: `live-kart:${tick}`, tick };
          case 'restore':
            // No durable physics/outcome cut exists in a new exchange.
            return { restored: tick >= 0 && data.tick === tick && data.checkpointId === `live-kart:${tick}` };
          default:
            throw new RoomError('malformed');
        }
      }

      return (request, signal) => {
        const { version, scope: target, messageId, op, data } = request;
        if (version !== ROOM_VERSION || !sameScope(target, scope)) throw new RoomError('forbidden');
        const fingerprint = canonical([op, data]);
        const previous = messages.get(messageId);
        if (previous) {
          if (previous.fingerprint !== fingerprint) throw new RoomError('conflict');
          if (previous.reply) return previous.reply;
        }
        const entry = previous ?? { fingerprint };
        const retryFence = op === 'membership' && (data.change === 'revoke' || data.change === 'leave');
        const reply = tail.then(async () => {
          if (signal.aborted || (motionUncertain && !retryFence && op !== 'lookup')) throw new RoomError('unavailable');
          return { version, scope, messageId, result: await dispatch(op, data, signal) };
        });
        entry.reply = reply;
        messages.set(messageId, entry);
        const settled = reply.catch(() => {
          // Room sends the same message ID after an unavailable fence. Retain its fingerprint,
          // but let that exact idempotent request reach native again.
          if (retryFence) entry.reply = null;
        });
        // Receipt reads wait behind prior commands, but do not hold the game clock while in transit.
        if (op !== 'lookup') tail = settled;
        return reply;
      };
    },
  };
}
