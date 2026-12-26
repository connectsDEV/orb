import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openNative } from './native.mjs';
import { openRoom } from './room.mjs';
import { createGame } from '../../games/ship/game.mjs';
import { button } from '../../games/ship/public/deck.mjs';
import { loadPreset } from '../../games/ship/preset.mjs';
import { nativePath } from '../../games/ship/server.mjs';

const { roster } = loadPreset(nativePath);

test('three independent seat leases drive a native task victory; replacement casts a vote on the unchanged ship', async (t) => {
  let now = 0;
  const clock = () => now,
    observed = [];
  // Fixed deal for the test: the pilot is the impostor. Every task must be done by an agent.
  const game = createGame({ roster, clock, random: () => 0.1 });
  const room = openRoom({
    roster,
    game,
    clock,
    controllers: openNative(nativePath),
    onConfirmed: (effect) => observed.push(effect),
  });
  t.after(() => room.close());
  async function until(ms) {
    while (now < ms) {
      now += 100;
      await room.tick();
    }
  }
  const act = (type, entry) =>
    room.dispatch({ type, phase: room.view().phase, round: room.view().round, ...entry });
  await until(4100);
  assert.equal(room.view().role, 'imp');
  assert.equal(room.inspect().filter((a) => a.effects > 0).length, 3);
  assert.equal(await act('move', button), true);
  const original = room.inspect().find((x) => x.seatId === 'beacon');
  assert.equal(await act('swap', { seatId: 'beacon' }), true);
  assert.equal(await act('swap', { seatId: 'pilot' }), false);
  await until(12100);
  assert.equal(await act('action', { id: 'button' }), true);
  assert.equal(room.view().phase, 'discuss');
  assert.equal(await act('action', { id: 'vote:moth' }), false);
  await until(24100);
  assert.equal(await act('action', { id: 'vote:skip' }), true);
  await until(24800);
  assert.equal(room.view().phase, 'eject');
  const vote = observed.find((e) => e.seatId === 'beacon' && e.kind === 'vote');
  assert.equal(vote.controller, 'rules');
  assert.ok(vote.generation > original.generation);
  assert.equal('summary' in room.view(), false);
  await until(160000);
  const result = room.view();
  assert.equal(result.result?.reason, 'tasks');
  assert.equal(result.progress.done, 12);
  assert.equal(result.summary.humanActions, 2);
  assert.equal(new Set(observed.map((e) => e.submissionId)).size, observed.length);
  assert.equal(
    result.summary.agents.every((p) => p.effects > 0),
    true,
  );
  assert.equal(await act('swap', { seatId: 'beacon' }), false);
});

test('closing a room while a proposal is in flight cancels its effect', async () => {
  let time = 0;
  const clock = () => time;
  const game = createGame({ roster, clock, random: () => 0.93 });
  const controller = openNative(nativePath);
  const room = openRoom({ game, controllers: controller, roster, clock });
  time = 4000;
  const pending = room.tick();
  room.close();
  await pending;
  assert.ok(room.inspect().every((seat) => seat.effects === 0));
  assert.equal(await room.dispatch({ type: 'action', phase: 'play', round: 0, id: 'button' }), false);
});
