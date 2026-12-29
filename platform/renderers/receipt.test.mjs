import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import { createRoomClient } from '@bagle/room';
import { createRoomHost, listenLoopback } from '@bagle/room/node';
import * as beacon from '@bagle/room/beacon';
import { openBeaconLobby } from '../lobby/demo.mjs';
import { fromLobby, recordedTurn } from './state.mts';

test('a private notification cannot certify another turn, effect, seat or a rejected intent', () => {
  const receipt = { submissionId: 'a', turn: 3, status: 'applied' };
  const event = { name: 'intentRecorded', value: { seatId: 'R', turn: 3, submissionId: 'a' } };
  assert.equal(recordedTurn('R', receipt, event), 3);
  assert.equal(recordedTurn('L', receipt, event), null);
  assert.equal(recordedTurn('R', receipt, null), null);
  for (const changed of [{ turn: 4 }, { submissionId: 'b' }, { status: 'rejected' }]) {
    assert.equal(recordedTurn('R', { ...receipt, ...changed }, event), null);
  }
});

test('two controls share a board, not an intent or RPC, across duplicate input and reconnect', async t => {
  let now = 10_000;
  const lobby = await openBeaconLobby({ createRoomClient, createRoomHost, listenLoopback, ...beacon }, {
    assets: new Map(), privateEvent: 'intentRecorded', clock: () => now, tickMs: 0,
  });
  t.after(() => lobby.close());
  async function send(session, route, data) {
    const response = await fetch(`${lobby.url}/api/${route}`, {
      method: data ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json', ...(session && { Authorization: `Bearer ${session}` }) },
      body: JSON.stringify(data),
    });
    assert.equal(response.status, 200);
    return response.json();
  }
  async function match(name) {
    const { session } = await send(null, 'match', { name, optIn: true, attempt: randomBytes(32).toString('base64url') });
    await send(session, 'ready', { ready: true });
    return session;
  }
  async function view(session, route = 'state', data) {
    const { state: { room, you } } = await send(session, route, data);
    return fromLobby({ game: room.game, you, busy: false });
  }
  const left = await match('Ada');
  const right = await match('Bo');
  await send(left, 'start', {});
  const push = { turn: 1, choice: 'push' };
  const [first, duplicate] = await Promise.all([send(right, 'action', push), send(right, 'action', push)]);
  assert.equal(first.action.status, 'applied');
  assert.deepEqual(duplicate.action, first.action);
  now += 100;
  assert.equal(await view(right, 'disconnect', {}), null);
  const other = await view(left);
  assert.equal(other.recorded, null);
  assert.equal(other.projection.private.intent, null);
  assert.ok(!JSON.stringify(other).includes(first.action.submissionId));
  const restored = await view(right, 'resume', {});
  assert.equal(restored.recorded, 1);
  assert.equal(restored.projection.private.intent.submissionId, first.action.submissionId);
  assert.deepEqual(restored.projection.choices, []);
  assert.deepEqual(restored.projection.authority, { seatId: 'R', generation: 1 });
  now += 2900;
  const a = await view(left), b = await view(right);
  assert.equal(a.projection.public.position, 5);
  assert.deepEqual(a.projection.public, b.projection.public);
  assert.deepEqual([a.projection.private.distanceToHome, b.projection.private.distanceToHome], [5, 3]);
});
