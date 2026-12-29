import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { beacon, openLocalBeacon } from '../room/beacon/local.mjs';

const root = new URL('../../', import.meta.url);
const required = ['BAGLE_FLEET_TEST_WASM', 'BAGLE_BADGE_V1_TEST_WASM', 'BAGLE_BADGE_V2_TEST_WASM', 'BAGLE_VERDICT_TEST_WASM'];

// The three handshakes keep this exact room alive during the actual host's update and rollback.
test('a live Beacon match keeps its legal turns and outcome through a Wasm fleet release', { timeout: 120_000 }, async t => {
  for (const name of required) assert.ok(process.env[name], `Set ${name}; see platform/fleet/README.md`);
  const directory = await mkdtemp(join(tmpdir(), 'bagle-fleet-room-'));
  const startMs = 10_000;
  let now = startMs;
  let room, host;
  t.after(async () => {
    host?.kill();
    try { await room?.stop(); }
    finally { await rm(directory, { recursive: true, force: true }); }
  });
  room = await openLocalBeacon({ directory, startMs, clock: () => now });
  const { scope } = await room.create();
  const player = room.connect('Left');
  const { result: { memberId } } = await player.request('join', {
    ...beacon, admission: room.admit(scope, 'Left', startMs + 1000),
  }, scope);
  room.label(memberId, 'Left');
  const { result: { offerId } } = await room.operator.request('offer', {
    seatId: 'L', memberId, expiresAtMs: startMs + 1000,
  }, scope);
  const { result: authority } = await player.request('claim', { offerId });

  const push = async (turn, priorPosition) => {
    const { result: view } = await player.request('snapshot', {});
    assert.deepEqual([view.public.turn, view.public.position, view.public.winner], [turn, priorPosition, null]);
    assert.deepEqual(view.choices, ['push', 'hold']);
    const { result: proposal } = await player.request('action', {
      ...authority, revision: view.revision, key: `turn-${turn}`, choice: 'push',
    });
    assert.equal(proposal.status, 'proposed');
    assert.equal((await room.acknowledge(scope, proposal.submissionId)).status, 'applied');
    now = startMs + turn * 3000;
    await room.advance(scope);
    const { result: { public: after } } = await player.request('snapshot', {});
    assert.deepEqual([after.resolvedTurn, after.position], [turn, priorPosition - 1]);
    return after;
  };

  host = spawn('cargo', [
    'test', '--locked', '--manifest-path', 'contracts/fleet/Cargo.toml', '--test', 'fleet',
    'one_tag_switch_and_rollback_preserve_inventory_and_controls', '--', '--ignored', '--exact', '--nocapture',
  ], {
    cwd: root,
    env: { ...process.env, CARGO_NET_OFFLINE: 'true', BAGLE_FLEET_ROOM_CHECKPOINTS: '1' },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const phases = ['before', 'updated', 'rolled-back'];
  const exchange = async () => {
    let turn = 0;
    for await (const line of createInterface({ input: host.stdout })) {
      const marker = line.indexOf('fleet-room: ');
      if (marker === -1) continue;
      assert.equal(line.slice(marker), `fleet-room: ${phases[turn]}`);
      await push(turn + 1, 4 - turn);
      turn++;
      host.stdin.write('continue\n');
    }
    assert.equal(turn, phases.length);
  };
  const [[status, signal]] = await Promise.all([once(host, 'close'), exchange()]);
  assert.equal(status, 0, `Soroban host acceptance failed (${signal ?? status})`);
  const finished = await push(4, 1);
  assert.equal(finished.winner, 'L');
});
