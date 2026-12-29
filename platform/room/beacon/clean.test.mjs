import assert from 'node:assert/strict';
import test from 'node:test';
import { createRoomClient } from '@bagle/room';
import { createRoomHost, listenLoopback } from '@bagle/room/node';
import { typedStation } from './clean-consumer.mts';

const projectId = 'clean-station-project';
const buildId = 'clean-station-build';
const selection = { gameId: 'station', definitionVersion: 'one' };
const stationName = 'North Calibration Station';
const text = { type: 'string', maxLength: 100 };
const task = { task: 'calibrate' };
const object = properties => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });

async function cleanHost(t) {
  const games = new Map();
  let now = 7000;
  const host = await createRoomHost({ filename: ':memory:', clock: () => now, games: [{
    projectId, buildId, ...selection, maxInputAgeMs: 20,
    schemas: {
      public: object({ completed: { type: 'integer' } }),
      private: object({ stationName: text }),
      choice: object({ task: { const: 'calibrate' } }),
      input: object({ steady: { type: 'boolean' } }),
      events: { calibrated: object({ effectId: text, stationName: text }) },
    },
    exchange: ({ scope }) => {
      let holder = null, pending = null;
      const effects = new Set();
      let next = [];
      const game = {
        membership({ change, memberId, authority }) {
          if (change === 'claim') {
            if (authority.seatId !== 'console' || holder) return { accepted: false };
            holder = { memberId, ...authority };
          } else if (holder?.memberId === memberId && (change === 'leave' || change === 'revoke')) holder = null;
          return { accepted: true };
        },
        project({ memberId, authority }) {
          const active = holder?.memberId === memberId && holder.generation === authority?.generation;
          return {
            public: { completed: effects.size }, private: active ? { stationName } : null,
            choices: active && !effects.size ? [task] : [], decisionId: active ? 'station-calibration' : null,
            deadlineMs: active ? 9000 : null,
          };
        },
        submit(command) {
          if (command.memberId !== holder?.memberId || command.generation !== holder.generation ||
              command.decisionId !== 'station-calibration' || command.choice.task !== 'calibrate' ||
              now >= command.deadlineMs || effects.size) return { status: 'rejected' };
          pending = command;
          return { status: 'proposed' };
        },
        checkpoint: ({ tick }) => ({ checkpointId: `station-${tick}`, tick }),
        lookup: ({ submissionId }) => ({ status: effects.has(submissionId) ? 'applied' : pending?.submissionId === submissionId ? 'proposed' : 'unknown' }),
        advance() { const events = next; next = []; return { events }; },
        confirm(id) {
          assert.equal(id, pending?.submissionId);
          const { memberId, seatId, generation } = pending;
          assert.deepEqual({ memberId, seatId, generation }, holder);
          effects.add(id);
          pending = null;
          next.push({ memberId, authority: { seatId, generation }, name: 'calibrated', value: { effectId: id, stationName } });
        },
      };
      games.set(scope.roomId, game);
      return async ({ version, scope, messageId, op, data }) => ({ version, scope, messageId, result: game[op](data) });
    },
  }] });
  let transport;
  t.after(async () => {
    try { await transport?.close(); }
    finally { await host.shutdown(); }
  });
  transport = await listenLoopback(host);
  const token = (role, principal) => transport.credential({ role, principal, projectId, buildId });
  const operator = () => createRoomClient({ url: transport.url, token: token('host', 'operator') });
  return {
    host, token, operator, url: transport.url,
    participant: (principal, options) => createRoomClient({ url: transport.url, token: token('participant', principal), ...options }),
    async confirm(scope, id) {
      games.get(scope.roomId).confirm(id);
      await host.acknowledge(scope, id, 'applied');
      now++;
      await host.advance(scope);
    },
  };
}

const refuses = (promise, code) => assert.rejects(promise, { code });

test('unrelated clean author adds typed station state and one directed RPC through reconnect and exact replay', async t => {
  const env = await cleanHost(t);
  const operator = env.operator();
  const otherOperator = env.operator();
  const { scope } = await operator.request('create', selection);
  const { scope: otherScope } = await otherOperator.request('create', selection);
  const observerWire = [];
  const observer = env.participant('observer', { onEvent: message => observerWire.push(message.result) });
  const token = () => env.token('participant', 'controller');
  const controller = typedStation(env.url, token());
  const join = (client, principal, target = scope) => client.request('join', {
    ...selection, admission: env.host.admit(target, principal, 10_000),
  }, target);
  const { result: { memberId } } = await join(controller.client, 'controller');
  await join(observer, 'observer');
  const otherPeer = env.participant('other');
  await join(otherPeer, 'other', otherScope);
  await observer.request('observe', {});
  await controller.client.request('observe', {});
  await refuses(observer.request('snapshot', {}, otherScope), 'forbidden');
  await refuses(observer.request('snapshot', {}, { ...scope, projectId: 'different-project' }), 'forbidden');

  const { result: { offerId } } = await operator.request('offer', { memberId, seatId: 'console', expiresAtMs: 8000 }, scope);
  const { result: authority } = await controller.client.request('claim', { offerId });
  const { result: { revision } } = await controller.client.request('snapshot', {});
  assert.deepEqual(await controller.station(), { name: stationName, completed: 0 });
  assert.equal((await observer.request('snapshot', {})).result.private, null);
  await refuses(observer.request('action', { ...authority, revision, key: 'wrong-seat', choice: task }), 'revoked');

  await observer.poll();
  observerWire.length = 0;
  const { result: proposed } = await controller.calibrate(authority, revision, 'calibrate-once');
  assert.equal(proposed.status, 'proposed');
  await observer.poll();
  assert.deepEqual(observerWire, [], 'a private pending proposal must not notify the observer');
  await env.confirm(scope, proposed.submissionId);
  await controller.client.poll();
  await observer.poll();
  assert.deepEqual(controller.calls, [{ effectId: proposed.submissionId, stationName }]);
  const after = controller.client.cursor;
  await controller.client.disconnect();
  const resumed = typedStation(env.url, token());
  const { result: refreshed } = await resumed.client.request('resume', { ...selection, memberId, after }, scope);
  assert.deepEqual(refreshed.projection.authority, authority);
  assert.deepEqual(await resumed.station(), { name: stationName, completed: 1 });
  assert.deepEqual({ ...(await resumed.calibrate(authority, revision, 'calibrate-once')).result }, {
    submissionId: proposed.submissionId, status: 'applied',
  });
  await env.host.advance(scope);
  await resumed.client.poll();
  await observer.poll();
  assert.deepEqual(resumed.calls, []);
  assert(observerWire.every(message => message.name === 'projection' && message.value.private === null));
  assert.equal((await observer.request('snapshot', {})).result.public.completed, 1);
  assert.equal((await otherPeer.request('snapshot', {})).result.public.completed, 0);
  await operator.request('close', {}, scope);
  await refuses(observer.request('snapshot', {}), 'closed');
  await otherOperator.request('close', {}, otherScope);
});

test('unknown protocol, definition and command never consume admission or open a fallback', async t => {
  const env = await cleanHost(t);
  const operator = env.operator();
  const { scope } = await operator.request('create', selection);
  const admission = env.host.admit(scope, 'new-member', 10_000);
  const joinData = { ...selection, admission };
  let transmitted = false;
  const invalidVersion = env.participant('new-member', { async fetch(url, init) {
    if (typeof init?.body !== 'string') return fetch(url, init);
    const packet = JSON.parse(init.body);
    if (packet.op !== 'join') return fetch(url, init);
    transmitted = true;
    return fetch(url, { ...init, body: JSON.stringify({ ...packet, version: 'bagle/room/v999' }) });
  } });
  await refuses(invalidVersion.request('join', joinData, scope), 'unsupported_version');
  assert(transmitted, 'the unknown version must reach the local carrier');
  const member = env.participant('new-member');
  await refuses(member.request('join', { ...joinData, definitionVersion: 'unknown' }, scope), 'unsupported_game');
  await refuses(member.request('join', { ...joinData, grantAuthority: true }, scope), 'malformed');
  assert.equal((await member.request('join', joinData, scope)).result.projection.authority, null);
  await refuses(member.request('calibrateAnything', {}), 'malformed');
  await refuses(member.request('acknowledge', { submissionId: 'foreign', outcome: 'applied' }), 'forbidden');
  assert.equal((await member.request('snapshot', {})).result.public.completed, 0);
  await operator.request('close', {}, scope);
});
