import assert from 'node:assert/strict';
import test from 'node:test';
import { createGuestDriver, guestGrant } from './adapter.mjs';

const room = 'e'.repeat(64);
const grant = { room, seatId: 'strada-guest', memberId: 'driver-two', generation: 3, epoch: 1, expiresAtMs: 300 };
const ticket = { memberId: 'driver-two', generation: 3, epoch: 1, sequence: 0 };
const press = { throttle: 0.75, brake: 0, turn: -0.4, hand: 0 };
const released = { throttle: 0, brake: 0, turn: 0, hand: 0 };

function ready() {
  let now = 100;
  const pair = {};
  const driver = createGuestDriver({ room, pair, clock: () => now });
  driver.gate(pair, true);
  return { driver, pair, controller: driver.controller, time(value) { now = value; } };
}

test('a returning guest keeps its native pair and only the new epoch supplies steering and pedals', () => {
  const { driver, controller } = ready();
  assert.equal(controller.bind(grant), true);
  assert.equal(controller.submit(ticket, press), true);
  assert.equal(controller.bind({ ...grant, epoch: 2 }), true);
  assert.deepEqual(driver.controls(), released, 'no first-tab input survives reconnect');
  assert.equal(controller.bind({ ...grant, memberId: 'other-driver', epoch: 3 }), false);
  assert.equal(controller.revoke(ticket), false);
  assert.equal(controller.submit({ ...ticket, sequence: 99 }, press), false);

  const resumed = { ...ticket, epoch: 2 };
  const input = { ...press };
  assert.equal(controller.submit(resumed, input), true);
  input.throttle = 0;
  assert.deepEqual(driver.controls(), press);
  assert.equal(controller.submit(resumed, press), false);
  assert.deepEqual(driver.controls(), released, 'an applied input never repeats at the next physics tick');
});

test('expiry fences a pending input and the old generation, even with a higher sequence or epoch', () => {
  const { driver, controller, time } = ready();
  assert.equal(controller.bind(grant), true);
  assert.equal(controller.submit(ticket, press), true);
  time(300);
  assert.deepEqual(driver.controls(), released);
  assert.equal(controller.bind({ ...grant, epoch: 9, expiresAtMs: 400 }), false);
  assert.equal(controller.submit({ ...ticket, sequence: 1 }, press), false);
  assert.equal(controller.bind({ ...grant, generation: 4, expiresAtMs: 400 }), true);
  const fresh = { ...ticket, generation: 4 };
  assert.equal(controller.submit(fresh, press), true);
  assert.equal(controller.revoke(fresh), false, 'an input packet is not a revocation');
  const { memberId, generation, epoch } = fresh;
  assert.equal(controller.revoke({ memberId, generation, epoch }), true);
  assert.deepEqual(driver.controls(), released);
});

test('a suspended or replaced native pair cannot consume a queued driving action', () => {
  const { driver, controller, pair } = ready();
  assert.equal(controller.bind(grant), true);
  assert.equal(controller.submit(ticket, press), true);
  driver.gate(pair, false);
  assert.equal(controller.submit({ ...ticket, sequence: 1 }, press), false);
  driver.gate(pair, true);
  assert.deepEqual(driver.controls(), released);
  assert.equal(controller.submit({ ...ticket, sequence: 2 }, press), true);
  driver.gate({}, true);
  assert.deepEqual(driver.controls(), released);
  driver.close();
  driver.gate(pair, true);
  assert.equal(controller.bind({ ...grant, generation: 4 }), false);
  assert.equal(controller.submit({ ...ticket, sequence: 3 }, press), false);
});

test('guest authority cannot be substituted from another room or seat, or carry a host pass', () => {
  const { driver, controller } = ready();
  assert.equal(controller.submit(ticket, press), false);
  for (const wrongGrant of [
    { ...grant, room: 'a'.repeat(64) },
    { ...grant, seatId: 'strada-host' },
    { ...grant, host: 'host-pass-placeholder' },
    { ...grant, expiresAtMs: 100 }
  ]) {
    assert.equal(guestGrant(wrongGrant, room, 100), undefined);
    assert.equal(controller.bind(wrongGrant), false);
  }
  assert.deepEqual(guestGrant(grant, room, 100), { memberId: 'driver-two', generation: 3, epoch: 1, expiresAtMs: 300 });
  assert.equal(controller.bind(grant), true);
  for (const input of [
    { ...press, seat: 0 }, { ...press, host: 'host-pass-placeholder' },
    { ...press, turn: 1.01 }, { ...press, brake: -0.01 }, { ...press, throttle: '1' }, { ...press, hand: NaN }
  ]) assert.equal(controller.submit(ticket, input), false);
  assert.deepEqual(driver.controls(), released);
  assert.equal(controller.submit(ticket, press), true, 'malformed input does not spend the valid sequence');
  assert.deepEqual(driver.controls(), press);
});
