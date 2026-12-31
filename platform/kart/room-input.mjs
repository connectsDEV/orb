import { ROOM_VERSION, RoomError } from '@bagle/room';

const maxInputAgeMs = 100;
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
      let tail = Promise.resolve();
      const owner = (memberId, seatId, generation) => {
        const lease = leases.get(seatId);
        return lease?.memberId === memberId && lease.generation === generation;
      };

      async function dispatch(op, data) {
        switch (op) {
          case 'membership': {
            const { memberId, change, authority } = data;
            if (change === 'claim' || change === 'revoke') {
              const { seatId, generation } = authority;
              if (change === 'claim') {
                if (leases.has(seatId)) return { accepted: false };
                const accepted = await race.binding(memberId, seatId, generation, true);
                if (accepted) leases.set(seatId, { memberId, generation, epoch: 0, frame: -1 });
                return { accepted };
              }
              if (owner(memberId, seatId, generation)) leases.delete(seatId);
              return { accepted: await race.binding(memberId, seatId, generation, false) };
            }
            if (change === 'leave') {
              for (const [seatId, lease] of leases) if (lease.memberId === memberId) {
                if (!await race.binding(memberId, seatId, lease.generation, false)) return { accepted: false };
                leases.delete(seatId);
              }
            }
            return { accepted: true };
          }
          case 'project': {
            const { memberId, authority } = data;
            const seatId = authority && owner(memberId, authority.seatId, authority.generation) ? authority.seatId : null;
            const { phase, chargeId, decisionId } = await race.read(seatId);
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
            await race.useItem({ submissionId, memberId, seatId, generation, chargeId: useItem });
            return { status: 'proposed' };
          }
          case 'advance': {
            if (data.tick <= tick) throw new RoomError('stale');
            const now = Math.max(data.serverTimeMs, clock());
            const frames = Object.create(null);
            for (const sample of data.frames) {
              const { seatId, generation, epoch, frame, sampleTick, expiresAtMs, value } = sample;
              const lease = leases.get(seatId);
              if (!lease || lease.generation !== generation || epoch < lease.epoch ||
                  (epoch === lease.epoch && frame < lease.frame)) continue;
              const basis = canonical([sampleTick, expiresAtMs, value]);
              if (epoch === lease.epoch && frame === lease.frame && basis !== lease.basis) continue;
              Object.assign(lease, { epoch, frame, basis });
              const issuedAtMs = expiresAtMs - maxInputAgeMs;
              if (issuedAtMs <= now && now < expiresAtMs && sampleTick <= data.tick) {
                frames[seatId] = { generation, issuedAtMs, expiresAtMs, value };
              }
            }
            if (!await race.stage(data.tick, frames)) throw new RoomError('unavailable');
            tick = data.tick;
            return { events: [] };
          }
          case 'lookup':
            return { status: submissions.has(data.submissionId) ? await race.lookup(data.submissionId) : 'unknown' };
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
          return previous.reply;
        }
        const reply = tail.then(async () => {
          if (signal.aborted) throw new RoomError('unavailable');
          return { version, scope, messageId, result: await dispatch(op, data) };
        });
        tail = reply.catch(() => {}); // A lost reply cannot reorder the next native call or poison the queue.
        messages.set(messageId, { fingerprint, reply });
        return reply;
      };
    },
  };
}
