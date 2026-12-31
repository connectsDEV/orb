import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGripCrew } from './adapter.mjs';

const grant = (memberId, generation = 1, epoch = 1, expiresAtMs = 20) => ({ memberId, generation, epoch, expiresAtMs });
const ticket = ({ memberId, generation, epoch }, sequence = 0) => ({ memberId, generation, epoch, sequence });
const control = (epoch = 1) => ({ epoch, grip: 'close', brake: true, gong: false, sand: false });
const departure = (window = 'boarding:1', epoch = 1) => ({ epoch, window, kind: 'departure' });
const stop = (window = 'stop:1:0', epoch = 1) => ({ epoch, window, kind: 'stop' });

function trip(initial) {
  let now = 0;
  let state = { inputEpoch: 1, stopWindow: null, departureWindow: null, ...initial };
  let appliedControls = null;
  const bells = [];
  const crew = createGripCrew({
    clock: () => now,
    state: () => state,
    controls: frame => { appliedControls = frame; },
    signal: kind => bells.push(kind),
  });
  return {
    crew,
    host: crew.host,
    bells,
    get controls() { return appliedControls; },
    advance(next) { now = next; },
    update(change) { state = { ...state, ...change }; },
  };
}

test('one member per role; conductor cannot drive and driver cannot signal', () => {
  const run = trip({ departureWindow: 'boarding:1' });
  const driver = grant('driver-1'), conductor = grant('conductor-1');
  const { host, crew } = run;
  assert.equal(host.bind('driver', driver), true);
  assert.equal(host.bind('conductor', driver), false);
  assert.equal(host.bind('conductor', conductor), true);
  assert.equal(host.bind('driver', grant('conductor-1', 2)), false);
  assert.equal(host.submit('driver', ticket(conductor), control()), false);
  assert.equal(host.submit('conductor', ticket(driver), departure()), false);
  assert.equal(host.submit('conductor', ticket(conductor), control()), false);
  assert.equal(host.submit('driver', ticket(driver), departure()), false);
  assert.equal(host.submit('driver', ticket(driver), { ...control(), wheel: 1 }), false);
  assert.equal(host.submit('conductor', ticket(conductor), { ...departure(), brake: false }), false);

  const frame = control();
  assert.equal(host.submit('driver', ticket(driver), frame), true);
  frame.grip = 'open';
  frame.brake = false;
  assert.equal(host.submit('conductor', ticket(conductor), departure()), true);
  assert.equal(crew.step(), true);
  assert.deepEqual(run.controls, control());
  assert.deepEqual(run.bells, ['departure']);
  assert.equal(host.submit('driver', ticket(driver), control()), false);
});

test('early, repeated and crossed-dwell signals never ring; next opportunity is usable', () => {
  const run = trip();
  const conductor = grant('conductor-1');
  assert.equal(run.host.bind('conductor', conductor), true);
  assert.equal(run.host.submit('conductor', ticket(conductor), departure()), false);
  run.update({ departureWindow: 'boarding:1' });
  assert.equal(run.host.submit('conductor', ticket(conductor), departure()), true);
  assert.equal(run.host.submit('conductor', ticket(conductor, 1), departure()), false);
  run.crew.step();
  assert.equal(run.host.submit('conductor', ticket(conductor, 1), departure()), false);

  run.update({ departureWindow: null, stopWindow: 'stop:1:0' });
  assert.equal(run.host.submit('conductor', ticket(conductor, 1), stop()), true);
  run.crew.step();
  assert.equal(run.host.submit('conductor', ticket(conductor, 2), stop()), false);
  run.update({ stopWindow: null, departureWindow: 'boarding:2' });
  assert.equal(run.host.submit('conductor', ticket(conductor, 2), departure('boarding:2')), true);
  run.update({ departureWindow: 'boarding:3' });
  run.crew.step();
  assert.deepEqual(run.bells, ['departure', 'stop']);
  assert.equal(run.host.submit('conductor', ticket(conductor, 3), departure('boarding:3')), true);
  run.crew.step();
  assert.deepEqual(run.bells, ['departure', 'stop', 'departure']);
});

test('driver epoch change, expiry and handback retire inputs and neutralize held controls', () => {
  const run = trip({ departureWindow: 'boarding:1' });
  const driver = grant('driver-1'), conductor = grant('conductor-1', 1, 1, 10);
  const resumed = grant('driver-1', 1, 2), replacement = grant('driver-2', 2, 1, 40);
  const { host, crew } = run;
  assert.equal(host.bind('driver', driver), true);
  assert.equal(host.bind('conductor', conductor), true);
  assert.equal(host.submit('driver', ticket(driver), control()), true);
  assert.equal(crew.step(), true);
  assert.equal(run.controls.brake, true);
  assert.equal(host.submit('driver', ticket(driver, 1), { ...control(), brake: false }), true);
  assert.equal(host.bind('driver', resumed), true);
  assert.equal(run.controls, null);
  assert.equal(crew.step(), false);
  assert.equal(host.submit('driver', ticket(driver, 2), control()), false);
  assert.equal(host.submit('conductor', ticket(conductor), departure()), true);
  assert.equal(host.submit('driver', ticket(resumed), control()), true);
  run.advance(10);
  assert.equal(crew.step(), true);
  assert.deepEqual(run.bells, []);
  assert.equal(host.bind('conductor', grant('conductor-1', 1, 2)), false);

  const { memberId, generation, epoch } = resumed;
  assert.equal(host.revoke('driver', { memberId, generation, epoch }), true);
  assert.equal(run.controls, null);
  assert.equal(host.submit('driver', ticket(resumed, 1), control()), false);
  assert.equal(host.bind('driver', replacement), true);
  assert.equal(host.submit('driver', ticket(replacement), control()), true);
  assert.equal(crew.step(), true);
  assert.deepEqual(run.controls, control());
  run.advance(40);
  assert.equal(crew.step(), false);
  assert.equal(run.controls, null);
});

test('idle expiry clears both leases without applying queued inputs', () => {
  const run = trip({ departureWindow: 'boarding:1' });
  const driver = grant('driver-1'), conductor = grant('conductor-1', 1, 1, 21);
  const { host, crew } = run;
  assert.equal(host.bind('driver', driver), true);
  assert.equal(host.bind('conductor', conductor), true);
  assert.equal(host.submit('driver', ticket(driver), control()), true);
  crew.step();

  assert.equal(host.submit('driver', ticket(driver, 1), { ...control(), brake: false }), true);
  assert.equal(host.submit('conductor', ticket(conductor), departure()), true);
  run.advance(19);
  assert.equal(crew.expire(), false);
  assert.equal(run.controls.brake, true);
  assert.deepEqual(run.bells, []);

  run.advance(20);
  assert.equal(crew.expire(), false);
  assert.equal(run.controls, null);
  assert.deepEqual(run.bells, []);
  run.advance(21);
  assert.equal(crew.expire(), true);
  assert.equal(crew.step(), false);
  assert.deepEqual(run.bells, []);
  assert.equal(host.bind('driver', grant('driver-1', 1, 2, 40)), false);
  assert.equal(host.bind('conductor', grant('conductor-1', 1, 2, 40)), false);
});

test('queued controls cannot cross a paused or restarted input epoch', () => {
  const run = trip({ departureWindow: 'boarding:1' });
  const driver = grant('driver-1'), conductor = grant('conductor-1');
  assert.equal(run.host.bind('driver', driver), true);
  assert.equal(run.host.bind('conductor', conductor), true);
  assert.equal(run.host.submit('driver', ticket(driver), control()), true);
  assert.equal(run.host.submit('conductor', ticket(conductor), departure()), true);
  run.crew.clearInput();
  run.update({ inputEpoch: 2 });
  assert.equal(run.crew.step(), false);
  assert.equal(run.controls, null);
  assert.deepEqual(run.bells, []);
  assert.equal(run.host.submit('driver', ticket(driver, 1), control()), false);
  assert.equal(run.host.submit('driver', ticket(driver, 1), control(2)), true);
  assert.equal(run.host.submit('conductor', ticket(conductor, 1), departure('boarding:1', 2)), true);
  assert.equal(run.crew.step(), true);
  assert.deepEqual(run.bells, ['departure']);
});
