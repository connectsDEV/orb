import assert from 'node:assert/strict';
import test from 'node:test';
import { closeCompanionControl, finishCompanionTick, openCompanionControl, stepCompanionControl } from './adapter.mjs';

const seatId = 'match-a:companion';
const member = { memberId: 'agent', generation: 7, epoch: 1 };
const ticket = (sequence, authority = member) => ({ ...authority, sequence });
const grant = (authority = member) => ({ ...authority, expiresAtMs: 200 });
const left = { seatId, side: 'left' };

function fixture(arenaOptions) {
  let time = 100;
  const player = { state: 0 }, robot = { state: 0, bot: true };
  const arena = {
    game: 'zombies', live: true, p: [player, robot], open: [false, true],
    mate: p => p === robot && robot.bot && !player.bot,
    ...arenaOptions,
  };
  const options = { seatId, clock: () => time };
  const control = openCompanionControl(arena, options);
  const moves = [];
  const move = (...args) => { moves.push(args); return 0.26; };
  const step = (p = robot, o = player) => stepCompanionControl(arena, p, o, 0.1, move);
  return { arena, player, robot, options, control, moves, step, advance: now => { time = now; } };
}

test('one authorized choice reaches native movement on the same robot and uses its native result', () => {
  const { arena, player, robot, control, moves, step } = fixture();
  assert.equal(control.bind(grant()), true);
  const input = { ...left };
  assert.equal(control.submit(ticket(0), input), true);
  input.side = 'right';
  assert.equal(control.submit(ticket(1), input), false);
  assert.equal(step(), 0.26);
  assert.equal(control.submit(ticket(0), input), false);
  assert.equal(step(), undefined);
  assert.deepEqual(moves, [[robot, player, 1, 0.1, arena.open]]);
});

test('rejects unbound authority, another member or seat, and a request for raw movement', () => {
  const { control, moves, step } = fixture();
  assert.equal(control.submit(ticket(0), left), false);
  assert.equal(control.bind(grant()), true);
  assert.equal(control.submit(ticket(0, { ...member, memberId: 'spectator' }), left), false);
  assert.equal(control.submit(ticket(0), { ...left, seatId: 'match-b:companion' }), false);
  assert.equal(control.submit(ticket(0), { ...left, x: 100 }), false);
  assert.equal(control.submit(ticket(0), { ...left, side: 1 }), false);
  assert.equal(step(), undefined);
  assert.deepEqual(moves, []);
});

test('not ready, wrong actor, rescue, and a native special behavior cannot defer the move', () => {
  const { arena, player, control, moves, step } = fixture({ live: false });
  assert.equal(control.bind(grant()), true);
  assert.equal(control.submit(ticket(0), left), false);
  arena.live = true;
  assert.equal(control.submit(ticket(0), left), true);
  assert.equal(step(player), undefined);
  assert.equal(control.submit(ticket(1), left), true);
  player.state = 1;
  assert.equal(step(), undefined);
  player.state = 0;
  assert.equal(control.submit(ticket(2), left), true);
  finishCompanionTick(arena);
  assert.equal(step(), undefined);
  assert.deepEqual(moves, []);
});

test('an idle referee can expire the grant before play and never revive it on a newer carrier', () => {
  const { arena, control, advance } = fixture({ live: false });
  assert.equal(control.bind(grant()), true);
  assert.equal(control.expire(), false);
  advance(200);
  assert.equal(control.expire(), true);
  arena.live = true;
  assert.equal(control.bind(grant({ ...member, epoch: 2 })), false);
  closeCompanionControl(arena);
  assert.equal(control.expire(), true);
});

test('resume drops the queued old epoch; revoke and expiry fence handback', () => {
  const { control, moves, step, advance } = fixture();
  assert.equal(control.bind(grant()), true);
  assert.equal(control.submit(ticket(0), left), true);
  const resumed = { ...member, epoch: 2 };
  assert.equal(control.bind(grant(resumed)), true);
  assert.equal(control.submit(ticket(1), left), false);
  assert.equal(step(), undefined);
  assert.equal(control.submit(ticket(0, resumed), left), true);
  assert.equal(control.revoke(resumed), true);
  assert.equal(control.bind(grant({ ...resumed, epoch: 3 })), false);
  assert.equal(step(), undefined);
  const fresh = { ...member, generation: 8 };
  assert.equal(control.bind(grant(fresh)), true);
  assert.equal(control.submit(ticket(0, fresh), left), true);
  advance(200);
  assert.equal(step(), undefined);
  assert.equal(control.submit(ticket(1, fresh), left), false);
  assert.deepEqual(moves, []);
});

test('duel, training, swapped robot, and closed referee cannot retain companion control', () => {
  assert.equal(fixture({ game: 'blast' }).control, null);
  assert.equal(fixture({ train: true, mate: () => false }).control, null);
  const { arena, robot, options, control, moves, step } = fixture();
  assert.equal(control.bind(grant()), true);
  assert.equal(control.submit(ticket(0), left), true);
  arena.p[1] = { ...robot };
  assert.equal(step(), undefined);
  arena.p[1] = robot;
  assert.equal(control.submit(ticket(1), left), true);
  closeCompanionControl(arena);
  assert.equal(openCompanionControl(arena, options), null);
  assert.equal(control.bind(grant({ ...member, generation: 8 })), false);
  assert.equal(control.submit(ticket(2), left), false);
  assert.equal(step(), undefined);
  assert.deepEqual(moves, []);
});
