import { createRoomClient } from '@bagle/room';
import { connectLocal, createRoomHost, listenLoopback } from '@bagle/room/node';

const project = { projectId: 'motion-project', buildId: 'motion-build' };
const selection = { gameId: 'relay-run', definitionVersion: '1.0' };
const seatId = 'driver';
const finish = 3;
const tickMs = 10;
const grantLifetimeMs = 10_000;
const object = properties => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });

function relayRun() {
  let x = 0;
  let driver = null;
  let checkpoint;
  const owns = binding => driver !== null && binding.seatId === seatId && binding.generation === driver.generation;
  return ({ version, scope, messageId, op, data }) => {
    let result;
    switch (op) {
      case 'membership': {
        const { change, memberId, authority } = data;
        if (change === 'claim') {
          if (authority.seatId !== seatId || driver !== null || x === finish) {
            result = { accepted: false };
            break;
          }
          driver = { memberId, generation: authority.generation, epoch: 0, frame: -1 };
        } else if (change === 'revoke' && owns(authority) && driver.memberId === memberId) {
          driver = null;
        }
        result = { accepted: true };
        break;
      }
      case 'project':
        result = { public: { x, done: x === finish }, private: null, choices: [], deadlineMs: null, decisionId: null };
        break;
      case 'advance':
        for (const frame of data.frames) {
          if (x === finish) break;
          // Frames are scoped and authenticated by Room; the seat generation binds the driver.
          // Room holds the latest frame, and a resumed carrier can restart its counter in a new epoch.
          if (!owns(frame) || frame.expiresAtMs <= data.serverTimeMs || frame.epoch < driver.epoch ||
              (frame.epoch === driver.epoch && frame.frame <= driver.frame)) continue;
          driver.epoch = frame.epoch;
          driver.frame = frame.frame;
          x += frame.value.step;
        }
        result = { events: [] };
        break;
      case 'submit': result = { status: 'rejected' }; break;
      case 'lookup': result = { status: 'unknown' }; break;
      case 'checkpoint': {
        const { tick } = data;
        result = { checkpointId: `relay-${tick}`, tick };
        checkpoint = { ...result, x, driver: driver && { ...driver } };
        break;
      }
      case 'restore': {
        const restored = checkpoint?.checkpointId === data.checkpointId && checkpoint.tick === data.tick;
        if (restored) {
          x = checkpoint.x;
          driver = checkpoint.driver && { ...checkpoint.driver };
        }
        result = { restored };
        break;
      }
      default: throw new Error(`Unexpected relay run operation: ${op}`);
    }
    return { version, scope, messageId, result };
  };
}

export async function openMotionRoom() {
  let now = 1000;
  const host = createRoomHost({ clock: () => now, games: [{
    ...project, ...selection, maxInputAgeMs: 100,
    schemas: {
      public: object({ x: { type: 'integer', minimum: 0, maximum: finish }, done: { type: 'boolean' } }),
      private: { type: 'null' }, choice: { type: 'null' }, input: object({ step: { const: 1 } }), events: {},
    },
    exchange: relayRun,
  }] });
  let transport;
  let closing;
  function close() {
    return closing ??= (async () => {
      try { await transport?.close(); }
      finally { await host.shutdown(); }
    })();
  }

  try {
    const creator = connectLocal(host, { ...project, role: 'host', principal: 'motion-host' });
    await creator.request('create', selection);
    const scope = creator.scope;
    transport = await listenLoopback(host);
    const { url } = transport;
    const participant = principal => ({ ...project, scope, role: 'participant', principal });
    const admit = name => host.admit(scope, name, now + grantLifetimeMs);
    function invite(name) {
      const context = participant(name);
      const admission = admit(name);
      return { token: transport.credential(context), admission,
        ...(name === 'desktop' && { resumeToken: transport.credential(context) }) };
    }
    const js = createRoomClient({ url, token: transport.credential(participant('motion-js')) });
    await js.request('join', { ...selection, admission: admit('motion-js') }, scope);

    return {
      url, scope, invite, js, close,
      async offer(memberId) {
        const { result } = await creator.request('offer', { seatId, memberId, expiresAtMs: now + grantLifetimeMs });
        return result.offerId;
      },
      async revoke(authority) {
        const { result } = await creator.request('revoke', authority);
        return result;
      },
      advance() {
        now += tickMs;
        return host.advance(scope);
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
