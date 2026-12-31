import assert from 'node:assert/strict';
import test from 'node:test';
import { createIonfallControl } from './adapter.mjs';

const window = { matchId: 0xf0000001, tick: 70, lifeGen: 1, discontinuityGen: 2 };
const frame = { ...window, moveX: -127, moveY: 127, viewYaw: 65535, viewPitch: -32767,
  held: 31, pressMask: 69, weaponSlot: 7 };
const authority = { memberId: 'rival-controller', generation: 3, epoch: 1 };
const ticket = (sequence, authorityFields = authority) => ({ ...authorityFields, sequence });
const binding = { ...authority, expiresAtMs: 500 };

function setup() {
  let at = 240;
  let canBind = true;
  let canSubmit = true;
  let sampleAge = 100;
  const offered = [];
  const revoked = [];
  const control = createIonfallControl({ seatId: 'native-rival', clock: () => at, native: {
    bind: () => canBind,
    revoke(identity) { revoked.push(identity); return true; },
    sample() { return { sampledAtMs: at, sampleExpiresAtMs: at + sampleAge }; },
    submit(sample) { offered.push(sample); return canSubmit; },
  } });
  assert.equal(control.bind(binding), true);
  return { control, offered, revoked,
    submit: (identity, input) => control.submit(control.sample(identity, input)),
    advance: ms => { at += ms; },
    setSampleAge: ms => { sampleAge = ms; },
    refuseBinding: () => { canBind = false; },
    refuseSubmit: () => { canSubmit = false; },
  };
}

const offeredAt = (inputTicket, at = 240) => ({
  ticket: inputTicket, frame, sampledAtMs: at, sampleExpiresAtMs: at + 100,
});

test('offers the captured input, ticket, and native deadline once on the exact window', () => {
  const { control, offered, submit } = setup();
  const mutableFrame = { ...frame };
  const mutableTicket = ticket(0);
  const sample = control.sample(mutableTicket, mutableFrame);
  mutableFrame.pressMask = 0;
  mutableFrame.moveX = 127;
  mutableTicket.memberId = 'different-member';
  assert.equal(control.submit(sample), true);
  assert.equal(submit(ticket(1), frame), false);
  assert.equal(control.step(window), true);
  assert.equal(control.step(window), undefined);
  assert.equal(submit(ticket(0), frame), false);
  assert.deepEqual(offered, [offeredAt(ticket(0))]);
});

test('rejects malformed or out-of-range commands without consuming the next sequence', () => {
  const { control, offered, submit } = setup();
  for (const patch of [{ moveX: -128 }, { moveY: 128 }, { viewYaw: 65536 }, { viewPitch: -32768 },
    { held: 32 }, { held: NaN }, { weaponSlot: 8 }, { weaponSlot: -2 }, { pressMask: 128 },
    { pressMask: 1.5 }, { viewTick: 52 }, { targetId: 1001 }, { sampleExpiresAtMs: 400 },
    { presses: [0, 0, 0, 0, 0, 0, 0] }]) {
    assert.equal(submit(ticket(1), { ...frame, ...patch }), false);
  }
  assert.equal(submit(ticket(1), frame), true);
  assert.equal(control.step(window), true);
  assert.deepEqual(offered, [offeredAt(ticket(1))]);
});

test('retires a queued command when match, life, discontinuity, or exact server tick has changed', () => {
  const { control, offered, submit } = setup();
  let seq = 1;
  for (const changed of [{ tick: 71 }, { lifeGen: 2 }, { discontinuityGen: 3 }, { matchId: 81 }]) {
    const input = ticket(seq++);
    assert.equal(submit(input, frame), true);
    assert.equal(control.step({ ...window, ...changed }), false);
    assert.equal(submit(input, frame), false);
    assert.equal(control.step(window), undefined);
  }
  assert.deepEqual(offered, []);
});

test('revocation and expiry retire queued edges and fence earlier generations', () => {
  const { control, offered, revoked, advance, submit } = setup();
  assert.equal(submit(ticket(0), frame), true);
  assert.equal(control.revoke(authority), true);
  assert.deepEqual(revoked, [authority]);
  assert.equal(control.step(window), undefined);
  const replacement = { ...authority, memberId: 'replacement', generation: 4 };
  assert.equal(control.bind({ ...replacement, expiresAtMs: 300 }), true);
  assert.equal(submit(ticket(1), frame), false);
  assert.equal(submit(ticket(0, replacement), frame), true);
  advance(60);
  assert.equal(control.step(window), undefined);
  assert.equal(control.expire(), true);
  assert.equal(control.bind({ ...replacement, epoch: 2, expiresAtMs: 500 }), false);
  assert.equal(submit(ticket(1, replacement), frame), false);
  assert.deepEqual(offered, []);
});

test('an epoch replacement discards only the old carrier, and native refusal never replays', () => {
  const { control, offered, refuseSubmit, submit } = setup();
  assert.equal(submit(ticket(0), frame), true);
  const resumed = { ...authority, epoch: 2 };
  assert.equal(control.bind({ ...resumed, expiresAtMs: binding.expiresAtMs }), true);
  assert.equal(control.step(window), undefined);
  assert.equal(submit(ticket(1), frame), false);
  refuseSubmit();
  assert.equal(submit(ticket(0, resumed), frame), true);
  assert.equal(control.step(window), false);
  assert.equal(control.step(window), undefined);
  assert.equal(submit(ticket(0, resumed), frame), false);
  assert.deepEqual(offered, [offeredAt(ticket(0, resumed))]);
});

test('a refused native reassignment leaves the already-bound host command alone', () => {
  const { control, offered, refuseBinding, submit } = setup();
  assert.equal(submit(ticket(0), frame), true);
  refuseBinding();
  assert.equal(control.bind({ ...binding, generation: 4 }), false);
  assert.equal(control.step(window), true);
  assert.deepEqual(offered, [offeredAt(ticket(0))]);
});

test('refuses a copied or restamped envelope, preserving the exact native sample', () => {
  const { control, offered, advance } = setup();
  const sample = control.sample(ticket(0), frame);
  assert.equal(control.submit({ ...sample }), false);
  assert.equal(control.submit({ ...sample, sampleExpiresAtMs: 499 }), false);
  assert.equal(control.submit({ ...sample, frame: { ...frame, pressMask: 1 } }), false);
  advance(99);
  assert.equal(control.submit(sample), true);
  assert.equal(control.step(window), true);
  assert.deepEqual(offered, [offeredAt(ticket(0))]);
});

test('rejects admission at the sample deadline even if the native tick has not advanced', () => {
  const { control, offered, advance, submit } = setup();
  const beforeStall = control.sample(ticket(0), frame);
  advance(100);
  assert.equal(control.submit(beforeStall), false);
  assert.equal(control.expire(), false);
  assert.equal(control.step(window), undefined);
  assert.equal(submit(ticket(1), frame), true);
  assert.equal(control.step(window), true);
  assert.deepEqual(offered, [offeredAt(ticket(1), 340)]);
});

test('both sides of host queueing share one deadline, with lease and native window still valid', () => {
  const { control, offered, advance } = setup();
  const beforeStall = control.sample(ticket(0), frame);
  advance(60);
  assert.equal(control.submit(beforeStall), true);
  advance(40);
  assert.equal(control.step(window), false);
  assert.equal(control.expire(), false);
  assert.equal(control.step(window), undefined);
  assert.deepEqual(offered, []);
});

test('the host rejects a native sample lifetime greater than the 100 ms cap', () => {
  const { control, offered, setSampleAge, submit } = setup();
  setSampleAge(101);
  assert.equal(submit(ticket(0), frame), false);
  assert.equal(control.step(window), undefined);
  assert.deepEqual(offered, []);
});
