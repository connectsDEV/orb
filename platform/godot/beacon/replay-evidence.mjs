import { randomUUID } from 'node:crypto';
import { replayBeacon } from '../../room/beacon/replay.mjs';
import { openSidecarBeacon } from './replay-sidecar.mjs';
import { directedEvent } from './paired-evidence.mjs';

/** Run the original Node game and replay, recording only public main-transcript evidence. */
export async function replayOfflineBeaconEvidence(pin) {
  let main = false;
  const run = { kind: 'offline', sources: {} };
  const clients = {};
  const evidence = { run, clients };
  const boards = new Set([0]);
  const inspections = new Map();
  for (const [at, op, name] of pin.steps) {
    if (op === 'resolve') boards.add(at);
    if (op === 'inspect') {
      if (!inspections.has(at)) inspections.set(at, new Set());
      inspections.get(at).add(name);
    }
  }
  evidence.report = await replayBeacon(pin, {
    onCase(name) { main = name === 'main'; },
    async openLocal(options) {
      const local = await openSidecarBeacon(options);
      if (!main) return local;
      run.startMs = options.startMs;
      return Object.assign(Object.create(local), {
        async create() {
          const reply = await local.create();
          run.scope = reply.scope;
          return reply;
        },
        async effects(scope) {
          const committed = await local.effects(scope);
          evidence.committed = committed;
          return committed;
        },
        connect(name, onEvent, factory) {
          const frames = clients[name] ??= [];
          const source = run.sources[name] ??= randomUUID();
          const at = () => options.clock() - options.startMs;
          const peer = local.connect(name, envelope => {
            const kind = envelope.result.name;
            if (directedEvent(kind)) frames.push({ at: at(), kind, source, envelope });
            onEvent(envelope);
          }, factory);
          return Object.create(peer, {
            request: { value: async (kind, data, target) => {
              const time = at();
              const action = kind === 'action' && { key: data.key, choice: data.choice, seatId: data.seatId, generation: data.generation };
              try {
                const envelope = await peer.request(kind, data, target);
                if (action || kind === 'join' || kind === 'resume' ||
                    (kind === 'snapshot' && (boards.has(time) || inspections.get(time)?.has(name)))) {
                  frames.push({ at: time, kind, source, envelope, ...(action && { action }) });
                }
                return envelope;
              } catch (error) {
                if (action && error.reply) frames.push({ at: time, kind, source, envelope: error.reply, action });
                throw error;
              }
            } },
          });
        },
      });
    },
  });
  return { evidence, expected: structuredClone(run) };
}
