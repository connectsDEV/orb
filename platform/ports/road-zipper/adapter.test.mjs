import assert from 'node:assert/strict';
import test from 'node:test';
import { createZipperControl } from './adapter.mjs';

const idle = Object.freeze({up: 0, down: 0, left: 0, right: 0});
const brake = Object.freeze({...idle, down: 0.6});
const authority = Object.freeze({memberId: 'driver', generation: 1, epoch: 1});
const lease = Object.freeze({...authority, expiresAtMs: 150});
const ticket = Object.freeze({...authority, sequence: 0});

function fixture() {
  let now = 100;
  let local = idle;
  let run = {
    mode: 'zen', auto: true, pace: 4, s: 128, elapsed: 60, blocks: 1700,
    flipped: false, deposits: new Float32Array([0, 0.25]),
  };
  const control = createZipperControl({
    clock: () => now,
    currentRun: () => run,
    canDrive: () => true,
    resetLocal: () => { local = idle; },
  });
  return {
    control,
    get run() { return run; },
    replaceRun(next) { run = next; },
    advanceTo(ms) { now = ms; },
    setLocal(input) { local = input; },
    tick() {
      const input = control.sample(local);
      run.throttle = input.up;
      run.brake = input.down;
      return input;
    },
  };
}

test('a human takes over at the physics input and hands back the same run', () => {
  const game = fixture();
  const {run, control: {host, handBack}} = game;
  const deposits = run.deposits;
  const packet = {...brake};
  assert.equal(host.submit(ticket, packet), false);
  assert.equal(host.bind(lease), true);
  assert.equal(run.auto, false);
  assert.equal(host.submit({...ticket, memberId: 'spectator'}, packet), false);
  assert.equal(host.submit(ticket, {...packet, lanes: 4}), false);
  assert.equal(host.submit(ticket, {...packet, left: Infinity}), false);
  assert.equal(host.submit(ticket, packet), true);
  assert.equal(host.submit({...ticket, sequence: 1}, idle), false);
  packet.down = 0;
  packet.up = 1;
  game.setLocal({...idle, up: 1});
  assert.deepEqual(game.tick(), brake);
  assert.equal(run.brake, 0.6);
  assert.deepEqual(game.tick(), idle);
  assert.equal(host.submit(ticket, brake), false);
  assert.equal(host.submit({...ticket, sequence: 1}, brake), true);
  assert.equal(handBack(), true);
  assert.equal(run.auto, true);
  assert.deepEqual(game.tick(), idle);
  assert.equal(host.submit({...ticket, sequence: 2}, brake), false);
  assert.equal(host.bind({...lease, epoch: 2}), false);
  assert.equal(game.run, run);
  assert.equal(run.mode, 'zen');
  assert.equal(run.s, 128);
  assert.equal(run.pace, 4);
  assert.equal(run.elapsed, 60);
  assert.equal(run.blocks, 1700);
  assert.equal(run.flipped, false);
  assert.equal(run.deposits, deposits);
  assert.deepEqual([...run.deposits], [0, 0.25]);
});

test('expiry at the deadline drops queued input, clears pedals and fences the lease', () => {
  const game = fixture();
  const {run, control: {host, refresh}} = game;
  assert.equal(host.bind(lease), true);
  assert.equal(host.submit(ticket, brake), true);
  assert.deepEqual(game.tick(), brake);
  assert.equal(host.submit({...ticket, sequence: 1}, {...idle, left: 1}), true);
  game.advanceTo(150);
  refresh();
  assert.equal(run.auto, true);
  assert.equal(run.brake, 0);
  assert.equal(run.blocks, 1700);
  game.setLocal({...idle, left: 1});
  assert.deepEqual(game.tick(), idle);
  assert.deepEqual(game.tick(), idle);
  assert.equal(host.submit({...ticket, sequence: 2}, brake), false);
  assert.equal(host.bind({...lease, expiresAtMs: 200}), false);
  game.setLocal(idle);
  assert.deepEqual(game.tick(), idle);
  game.setLocal(brake);
  assert.deepEqual(game.tick(), brake);
});

test('queued steering cannot cross a Zen relocation or enter a scored shift', () => {
  const game = fixture();
  const {control: {host}} = game;
  assert.equal(host.bind(lease), true);
  assert.equal(host.submit(ticket, {...idle, right: 1}), true);
  const next = {...game.run, auto: true, s: 550};
  game.replaceRun(next);
  assert.deepEqual(game.tick(), idle);
  assert.equal(next.auto, true);
  assert.equal(host.submit({...ticket, sequence: 1}, brake), false);
  game.replaceRun({...next, mode: 'shift'});
  assert.equal(host.bind({...lease, generation: 2}), false);
  game.setLocal(brake);
  assert.deepEqual(game.tick(), brake);
});

test('only current authority can revoke or replace queued control', () => {
  const game = fixture();
  const {control: {host}, run} = game;
  assert.equal(host.bind(lease), true);
  assert.equal(host.submit(ticket, brake), true);
  assert.equal(host.revoke({...authority, memberId: 'spectator'}), false);
  assert.equal(host.bind({...lease, epoch: 2}), true);
  assert.deepEqual(game.tick(), idle);
  assert.equal(run.auto, false);
  assert.equal(host.submit({...ticket, sequence: 1}, brake), false);
  assert.equal(host.submit({...ticket, epoch: 2}, brake), true);
  assert.equal(host.revoke({...authority, epoch: 2}), true);
  assert.deepEqual(game.tick(), idle);
  assert.equal(run.auto, true);
});
