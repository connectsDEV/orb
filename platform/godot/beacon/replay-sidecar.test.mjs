import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { beacon } from '../../room/beacon/local.mjs';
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

test('a released carrier cannot acknowledge fresh input after resume, and interruption closes the player route', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'orbit-godot-beacon-'));
  const startMs = 1_700_000_000_000;
  const room = await openSidecarBeacon({ directory, startMs, clock: () => startMs });
  t.after(async () => { await room.stop(); await rm(directory, { recursive: true, force: true }); });
  const { scope } = await room.create();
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
