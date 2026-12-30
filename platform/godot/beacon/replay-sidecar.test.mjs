import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { beacon } from '../../room/beacon/local.mjs';
import { createPlayerGateway } from '../player-gateway.mjs';
import { memoryWebSocket } from '../test-carriers.mjs';
import { openSidecarBeacon, replaySidecarBeacon } from './replay-sidecar.mjs';

const transcript = new URL('../../../docs/beacon-v2.json', import.meta.url);

test('public SDK peers and an outbound authority agree on every unedited Beacon row, recovery and committed effect', async () => {
  const bytes = await readFile(transcript);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), '66167819ac454f87768b5f7dc69027fb058b3e41d38606affb77d8608874ffc8');
  const pin = JSON.parse(bytes);
  const observed = await replaySidecarBeacon(pin);
  assert.deepEqual(observed.steps, pin.steps);
  assert.deepEqual(observed.effects, pin.effects);
  assert.deepEqual(observed.variants, pin.variants);
  assert.deepEqual(observed.deliveries.main.Dee, { rpc: 0, outcomes: 0 });
});

async function createdRoom(t, withholdOutcomeResponses) {
  const directory = await mkdtemp(join(tmpdir(), 'orbit-godot-beacon-'));
  const startMs = 1_700_000_000_000;
  let now = startMs;
  const room = await openSidecarBeacon({ directory, startMs, clock: () => now, withholdOutcomeResponses });
  t.after(async () => { await room.stop(); await rm(directory, { recursive: true, force: true }); });
  const { scope } = await room.create();
  return { room, scope, startMs, async nextTurn() { now += 3000; await room.advance(scope); } };
}

async function seatedRoom(t, { withholdOutcomeResponses, principal = 'Ada' } = {}) {
  const { room, scope, startMs, nextTurn } = await createdRoom(t, withholdOutcomeResponses);
  const events = [];
  const client = room.connect(principal, delivery => events.push(delivery.result));
  const admission = room.admit(scope, principal, startMs + 1000);
  const { result: { memberId } } = await client.request('join', { ...beacon, admission }, scope);
  room.label(memberId, principal);
  const { result: { offerId } } = await room.operator.request('offer', { seatId: 'R', memberId, expiresAtMs: startMs + 1000 });
  await client.request('claim', { offerId });
  await client.request('observe', {});
  return { room, client, events, scope, nextTurn };
}

test('normal authority play delivers an applied receipt and reopens choices without a scripted acknowledgment', { timeout: 5000 }, async t => {
  const { room, client, events, scope, nextTurn } = await seatedRoom(t);
  await assert.rejects(room.acknowledge(scope, 'unknown-submission'), { code: 'pending_effect' });
  assert.deepEqual(await room.effects(scope), []);
  const { result: view } = await client.request('snapshot', {});
  const input = { ...view.authority, revision: view.revision, key: 'first-choice', choice: 'push' };
  const { result: pending } = await client.request('action', input);
  assert.equal(pending.status, 'proposed');
  await nextTurn();
  const { result: next } = await client.request('snapshot', {});
  assert.equal(next.public.position, 5);
  assert.deepEqual(next.choices, ['push', 'hold']);
  await client.poll();
  assert.deepEqual(events.filter(event => event.name === 'outcome'), [
    { name: 'outcome', value: { status: 'applied', submissionId: pending.submissionId } },
  ]);
  assert.deepEqual((await client.request('action', input)).result, { ...pending, status: 'applied' });
  assert.deepEqual(await room.effects(scope), [[pending.submissionId, 'Ada:1']]);
});

test('an interruption after proposal cannot commit the explicitly withheld intent on acknowledgment', async t => {
  const { room, client, scope } = await seatedRoom(t, { withholdOutcomeResponses: true });
  const { result: view } = await client.request('snapshot', {});
  const { result: pending } = await client.request('action', { ...view.authority, revision: view.revision, key: 'withheld', choice: 'push' });
  assert.equal(pending.status, 'proposed');
  room.interruptAuthority();
  await assert.rejects(room.acknowledge(scope, pending.submissionId), { code: 'unavailable' });
  assert.deepEqual(await room.effects(scope), []);
});

test('the player gateway resumes the same seated member without a delivery cursor', { timeout: 5000 }, async t => {
  const { room, client, scope } = await seatedRoom(t, { principal: 'Dee' });
  const { memberId } = client;
  const previous = await client.request('snapshot', {});
  assert.equal(previous.result.authority?.seatId, 'R');
  await client.disconnect();

  const replacement = room.connect('Dee');
  const resumed = await replacement.request('resume', { ...beacon, memberId, after: null }, scope);
  assert.equal(resumed.result.memberId, memberId);
  assert(resumed.epoch > previous.epoch);
  assert.deepEqual(resumed.result.projection.authority, previous.result.authority);
  assert.deepEqual((await replacement.request('snapshot', {})).result.authority, previous.result.authority);
});

test('gateway interruption closes an authenticated player socket with code 4000', { timeout: 5000 }, async t => {
  const { room, scope } = await createdRoom(t);
  const gateway = room.connect('Dee', undefined, ({ url, token }) => createPlayerGateway({
    url, scope, authorize: handle => handle === 'fixture-player' ? token : null,
  }));
  const Socket = memoryWebSocket(gateway.accept);
  const player = new Socket('wss://player.invalid/room');
  t.after(() => player.close());
  await once(player, 'open');
  const authentication = once(player, 'message');
  player.send(JSON.stringify({ op: 'authenticate', token: 'fixture-player' }));
  const [authenticated] = await authentication;
  assert.deepEqual(JSON.parse(authenticated.data), { op: 'authenticated' });

  const closed = once(player, 'close');
  gateway.interrupt();
  const [close] = await closed;
  assert.equal(close.code, 4000);
});

test('a released carrier cannot acknowledge fresh input after resume, and interruption closes the player route', async t => {
  const { room, scope, startMs } = await createdRoom(t);
  const first = room.connect('Dee');
  const admission = room.admit(scope, 'Dee', startMs + 1000);
  const { result: { memberId } } = await first.request('join', { ...beacon, admission }, scope);
  room.label(memberId, 'Dee');
  const { result: { offerId } } = await room.operator.request('offer', { seatId: 'R', memberId, expiresAtMs: startMs + 1000 });
  const { result: authority } = await first.request('claim', { offerId });
  const view = await first.request('observe', {});
  const input = { ...authority, epoch: view.epoch, sampleTick: view.tick, frame: 0, value: null };
  assert.deepEqual((await first.request('input', input)).result, {});
  const cursor = first.cursor;
  await first.disconnect();

  const second = room.connect('Dee');
  const resumed = await second.request('resume', { ...beacon, memberId, after: cursor }, scope);
  assert.deepEqual(resumed.result.projection.authority, authority);
  assert(resumed.epoch > view.epoch);
  await assert.rejects(second.request('input', { ...input, frame: 1 }), { code: 'stale' });
  assert.deepEqual((await second.request('input', { ...input, sampleTick: resumed.tick, epoch: resumed.epoch })).result, {});
  assert.deepEqual(await room.effects(scope), []);
  room.interruptAuthority();
  await assert.rejects(second.request('snapshot', {}), { code: 'unavailable' });
  const third = room.connect('Dee');
  await assert.rejects(third.request('resume', { ...beacon, memberId, after: null }, scope), { code: 'unavailable' });
});
