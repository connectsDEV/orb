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
  const offered = [];
  const revoked = [];
  const control = createIonfallControl({ seatId: 'native-rival', clock: () => at, native: {
    bind: () => canBind,
    revoke(identity) { revoked.push(identity); return true; },
    submit(identity, input) { offered.push({ identity, input }); return canSubmit; },
  } });
  assert.equal(control.bind(binding), true);
  return { control, offered, revoked,
    advance: ms => { at += ms; },
    refuseBinding: () => { canBind = false; },
    refuseSubmit: () => { canSubmit = false; },
  };
}

test('offers the captured input and ticket once, on the exact native window only', () => {
  const { control, offered } = setup();
  const mutableFrame = { ...frame };
  const mutableTicket = ticket(0);
  assert.equal(control.submit(mutableTicket, mutableFrame), true);
  mutableFrame.pressMask = 0;
  mutableFrame.moveX = 127;
  mutableTicket.memberId = 'different-member';
  assert.equal(control.submit(ticket(1), frame), false);
  assert.equal(control.step(window), true);
  assert.equal(control.step(window), undefined);
  assert.equal(control.submit(ticket(0), frame), false);
  assert.deepEqual(offered, [{ identity: ticket(0), input: frame }]);
});

test('rejects malformed or out-of-range commands without consuming the next sequence', () => {
  const { control, offered } = setup();
  for (const patch of [{ moveX: -128 }, { moveY: 128 }, { viewYaw: 65536 }, { viewPitch: -32768 },
    { held: 32 }, { held: NaN }, { weaponSlot: 8 }, { weaponSlot: -2 }, { pressMask: 128 },
    { pressMask: 1.5 }, { viewTick: 52 }, { targetId: 1001 }, { presses: [0, 0, 0, 0, 0, 0, 0] }]) {
    assert.equal(control.submit(ticket(1), { ...frame, ...patch }), false);
  }
  assert.equal(control.submit(ticket(1), frame), true);
  assert.equal(control.step(window), true);
  assert.deepEqual(offered, [{ identity: ticket(1), input: frame }]);
});

test('retires a queued command when match, life, discontinuity, or exact server tick has changed', () => {
  const { control, offered } = setup();
  let seq = 1;
  for (const changed of [{ tick: 71 }, { lifeGen: 2 }, { discontinuityGen: 3 }, { matchId: 81 }]) {
    const input = ticket(seq++);
    assert.equal(control.submit(input, frame), true);
    assert.equal(control.step({ ...window, ...changed }), false);
    assert.equal(control.submit(input, frame), false);
    assert.equal(control.step(window), undefined);
  }
  assert.deepEqual(offered, []);
});

test('revocation and expiry retire queued edges and fence earlier generations', () => {
  const { control, offered, revoked, advance } = setup();
  assert.equal(control.submit(ticket(0), frame), true);
  assert.equal(control.revoke(authority), true);
  assert.deepEqual(revoked, [authority]);
  assert.equal(control.step(window), undefined);
  const replacement = { ...authority, memberId: 'replacement', generation: 4 };
  assert.equal(control.bind({ ...replacement, expiresAtMs: 300 }), true);
  assert.equal(control.submit(ticket(1), frame), false);
  assert.equal(control.submit(ticket(0, replacement), frame), true);
  advance(60);
  assert.equal(control.step(window), undefined);
  assert.equal(control.expire(), true);
  assert.equal(control.bind({ ...replacement, epoch: 2, expiresAtMs: 500 }), false);
  assert.equal(control.submit(ticket(1, replacement), frame), false);
  assert.deepEqual(offered, []);
});

test('an epoch replacement discards only the old carrier, and native refusal never replays', () => {
  const { control, offered, refuseSubmit } = setup();
  assert.equal(control.submit(ticket(0), frame), true);
  const resumed = { ...authority, epoch: 2 };
  assert.equal(control.bind({ ...resumed, expiresAtMs: binding.expiresAtMs }), true);
  assert.equal(control.step(window), undefined);
  assert.equal(control.submit(ticket(1), frame), false);
  refuseSubmit();
  assert.equal(control.submit(ticket(0, resumed), frame), true);
  assert.equal(control.step(window), false);
  assert.equal(control.step(window), undefined);
  assert.equal(control.submit(ticket(0, resumed), frame), false);
  assert.deepEqual(offered, [{ identity: ticket(0, resumed), input: frame }]);
});

test('a refused native reassignment leaves the already-bound host command alone', () => {
  const { control, offered, refuseBinding } = setup();
  assert.equal(control.submit(ticket(0), frame), true);
  refuseBinding();
  assert.equal(control.bind({ ...binding, generation: 4 }), false);
  assert.equal(control.step(window), true);
  assert.deepEqual(offered, [{ identity: ticket(0), input: frame }]);
});
