import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { MAX_MESSAGE_BYTES, ROOM_VERSION, RoomError } from '../room/protocol.mjs';
import { openConditionalRoom } from './recoverable-game.mjs';
import { openLocalConditionalStorage } from './sqlite.mjs';

export const processCutEntry = new URL(import.meta.url);
export const cutOptIn = 'after-action-commit';
export const cutKey = 'light-once';
export const startMs = 1_700_000_000_000;
export const scope = { projectId: 'signal-stack', buildId: 'signal-stack-1', roomId: 'process-cut' };
const kit = new URL('../../kit/', import.meta.url);

export async function pinnedWebSocket() {
  const require = createRequire(new URL('package.json', kit));
  const lock = JSON.parse(await readFile(new URL('package-lock.json', kit), 'utf8'));
  const { version, integrity } = lock.packages['node_modules/ws'];
  assert.equal(version, '8.23.4');
  assert.equal(integrity, 'sha512-fCvBW950sCPQdxt9hnxMvBNfEuoVX+yoX47AfFV1lrNkH2UVa51ek9M44MbNYqJ8yL6akB3JNdzSYGjeDv3DMw==');
  assert.equal(await realpath(require.resolve('ws/package.json')),
    await realpath(new URL('node_modules/ws/package.json', kit)), 'use the installed kit dependency only');
  assert.equal(require('ws/package.json').version, version);
  return require('ws');
}

const object = properties => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const lights = [1, 2];
export const definition = {
  projectId: scope.projectId, buildId: scope.buildId, gameId: 'signal-stack', definitionVersion: '1', maxInputAgeMs: 100,
  schemas: {
    public: object({ lamps: { type: 'integer', minimum: 0, maximum: 6 } }), private: { type: 'null' },
    choice: object({ light: { enum: lights } }), input: { type: 'null' }, events: {},
  },
  exchange() {
    let lamps = 0, keeper, checkpoint;
    const legal = light => lights.includes(light) && lamps + light <= 6;
    const outcomes = new Map();
    const decision = () => `signal:${lamps}`;
    const controls = (memberId, authority) => keeper?.memberId === memberId && authority?.seatId === 'signal' &&
      keeper.generation === authority.generation;
    const rules = {
      membership({ change, memberId, authority }) {
        if (change === 'claim') {
          if (keeper || authority.seatId !== 'signal') return { accepted: false };
          keeper = { memberId, generation: authority.generation };
        }
        if ((change === 'leave' || change === 'revoke') && keeper?.memberId === memberId) keeper = undefined;
        return { accepted: true };
      },
      project({ memberId, authority }) {
        const choices = controls(memberId, authority) ? lights.filter(legal).map(light => ({ light })) : [];
        return { public: { lamps }, private: null, choices, deadlineMs: null, decisionId: choices.length ? decision() : null };
      },
      submit(data) {
        const { memberId, decisionId, submissionId, choice: { light } } = data;
        if (!controls(memberId, data) || decisionId !== decision() || !legal(light)) {
          outcomes.set(submissionId, 'rejected');
          return { status: 'rejected' };
        }
        lamps += light;
        outcomes.set(submissionId, 'applied');
        return { status: 'proposed' };
      },
      lookup: ({ submissionId }) => ({ status: outcomes.get(submissionId) ?? 'unknown' }),
      advance: () => ({ events: [] }),
      checkpoint({ tick }) {
        checkpoint = { checkpointId: `signal:${tick}:${lamps}`, tick };
        return checkpoint;
      },
      restore({ checkpointId, tick }) {
        // The journal has replayed everything after this cut, including moves
        // whose acknowledgement never reached the original carrier.
        return { restored: checkpoint?.checkpointId === checkpointId && checkpoint.tick === tick };
      },
    };
    return ({ version, scope, messageId, op, data }) => ({ version, scope, messageId, result: rules[op](data) });
  },
};

async function serve(directory, mode) {
  assert.equal(process.env.BAGLE_CONDITIONAL_PROCESS_CUT, cutOptIn);
  assert.ok(process.connected && typeof process.send === 'function');
  assert.ok(isAbsolute(directory) && resolve(directory) === process.cwd() && /^orbit-room-process-cut-[A-Za-z0-9]+$/.test(basename(directory)));
  assert.ok(mode === 'initial' || mode === 'recover');
  // In addition to normal teardown, follow the parent out if it dies while the
  // post-commit reply is parked. No child starts or terminates another process.
  process.on('disconnect', () => process.exit(0));
  const { WebSocketServer } = await pinnedWebSocket();
  const stamp = createHash('sha256').update(await readFile(processCutEntry)).digest('hex');
  const pathname = `/${randomUUID()}`;
  const keeperPath = `${pathname}/keeper`;
  const strangerPath = `${pathname}/stranger`;
  const expiresAtMs = startMs + 600_000;
  const host = { role: 'host', principal: 'fixture-host', expiresAtMs };
  const send = (event, data) => process.send({ event, ...data });
  let time = startMs;
  let armed = false;
  let room, storage;

  async function acquire() {
    const db = new DatabaseSync(join(directory, 'room.sqlite'), { timeout: 1000 });
    storage = openLocalConditionalStorage(db);
    const local = storage;
    room = await openConditionalRoom({ definition, scope, stamp, replayProfile: 'deterministic-no-ticks-v1', clock: () => time,
      storage: { ...local, async compareAndSwap(expected, value) {
        const version = local.compareAndSwap(expected, value);
        if (version !== null && armed) {
          armed = false;
          // The SQLite COMMIT returned; the conditional room has not received
          // its CAS result and cannot have sent an action reply. Never release.
          send('action-committed', { pid: process.pid, version: Number(version) });
          await new Promise(() => {});
        }
        return version;
      } },
    });
  }

  const request = (op, data) => ({ version: ROOM_VERSION, scope, op, data });
  const status = async () => ({ wake: await room.nextWake(), version: Number(storage.readVersion()) });
  await acquire();
  if (mode === 'initial') await room.create({ gameId: definition.gameId, definitionVersion: definition.definitionVersion });
  const control = {
    async admit() { return { admission: await room.admit({ principal: 'keeper', expiresAtMs }) }; },
    async offer(memberId) {
      const [reply] = await room.hostCommand(host, request('offer', { memberId, seatId: 'signal', expiresAtMs }));
      assert.ifError(reply.error);
      return { offerId: reply.result.offerId };
    },
    status,
    async alarm() { time += 1; await room.alarm(); return status(); },
    async pulse() {
      for (let i = 0; i < 5; i++) { time += 1; await room.pulse(); }
      return status();
    },
    async takeover() { await acquire(); return status(); },
  };
  process.on('message', async ({ op, data }) => {
    if (!Object.hasOwn(control, op)) return;
    try { send(op, await control[op](data)); }
    catch (error) { send(op, { error: String(error) }); }
  });
  const ws = new WebSocketServer({ host: '127.0.0.1', port: 0, maxPayload: MAX_MESSAGE_BYTES, perMessageDeflate: false,
    verifyClient: ({ req }) => req.url === keeperPath || req.url === strangerPath });
  ws.on('connection', (socket, req) => {
    const connection = room.connect({ role: 'participant', principal: req.url === keeperPath ? 'keeper' : 'stranger', expiresAtMs });
    connection.catch(() => {});
    socket.on('error', () => {});
    socket.once('close', () => { connection.then(peer => peer.disconnect()).catch(() => {}); });
    socket.on('message', async text => {
      const reply = await (async () => {
        try {
          const peer = await connection;
          const message = JSON.parse(text);
          if (message.op === 'poll') return await peer.poll();
          const cutAction = mode === 'initial' && req.url === keeperPath && message.op === 'action' &&
            message.data?.key === cutKey;
          if (cutAction) armed = true;
          try { return await peer.command(message); }
          finally { if (cutAction) armed = false; }
        } catch (error) {
          return [{ error: error instanceof RoomError ? error.code : 'unavailable' }];
        }
      })();
      if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(reply));
    });
  });
  await once(ws, 'listening');
  send('ready', { pid: process.pid, url: `ws://127.0.0.1:${ws.address().port}${pathname}`, ...await status() });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(processCutEntry)) await serve(...process.argv.slice(2));
