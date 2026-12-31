import assert from 'node:assert/strict';
import test from 'node:test';
import { createCraneLock } from './adapter.mjs';

const offer = { phase: 7, action: 'unlock', ready: true };

function fixture() {
  let now = 0;
  let live = { ...offer };
  const effects = [];
  const port = createCraneLock({
    clock: () => now,
    read: () => live && { ...live },
    space() {
      effects.push(live.action);
      const action = live.action;
      live = { phase: live.phase + 1, action: action === 'unlock' ? 'lock' : 'unlock', ready: true };
      return action;
    },
  });
  const member = { memberId: 'teammate', generation: 1, epoch: 1 };
  const binding = { ...member, expiresAtMs: 100 };
  const ticket = { ...member, sequence: 0 };
  const input = { phase: offer.phase, action: offer.action };
  return {
    ...port, binding, ticket, input, effects,
    advanceTo(at) { now = at; },
    change(next) { live = next; },
  };
}

test('one delegated release reaches native space on step and returns local control', () => {
  const crane = fixture();
  assert.equal(crane.host.bind(crane.binding, 7), true);
  assert.equal(crane.localSpace(), undefined);
  assert.equal(crane.host.submit(crane.ticket, crane.input), true);
  assert.equal(crane.host.submit(crane.ticket, crane.input), false);
  assert.deepEqual(crane.effects, []);
  crane.input.action = 'lock';
  assert.deepEqual(crane.step(), { phase: 7, action: 'unlock' });
  assert.equal(crane.step(), undefined);
  assert.equal(crane.host.submit({ ...crane.ticket, sequence: 1 }, { phase: 8, action: 'lock' }), false);
  assert.equal(crane.host.bind(crane.binding, 8), false);
  assert.equal(crane.localSpace(), 'lock');
  assert.deepEqual(crane.effects, ['unlock', 'lock']);
});

test('a stale phase, wrong action, drive keys, and an unseated load cannot place cargo', () => {
  const crane = fixture();
  assert.equal(crane.host.bind(crane.binding, 6), false);
  assert.equal(crane.host.bind(crane.binding, 7), true);
  assert.equal(crane.host.submit(crane.ticket, { phase: 6, action: 'unlock' }), false);
  assert.equal(crane.host.submit(crane.ticket, { phase: 7, action: 'lock' }), false);
  assert.equal(crane.host.submit(crane.ticket, { ...crane.input, ArrowDown: true }), false);
  assert.equal(crane.host.submit({ ...crane.ticket, memberId: 'driver' }, crane.input), false);
  crane.change({ ...offer, ready: false });
  assert.equal(crane.host.submit(crane.ticket, crane.input), false);
  assert.equal(crane.step(), undefined);
  crane.change(offer);
  assert.equal(crane.host.submit(crane.ticket, crane.input), true);
  crane.change({ ...offer, ready: false });
  assert.equal(crane.step(), undefined);
  crane.change(offer);
  assert.equal(crane.host.submit(crane.ticket, crane.input), false);
  assert.equal(crane.step(), undefined);
  assert.deepEqual(crane.effects, []);
});

test('expiry or handback after queueing drops the action without replay', () => {
  for (const discard of [crane => crane.advanceTo(100), crane => crane.interrupt()]) {
    const crane = fixture();
    assert.equal(crane.host.bind(crane.binding, 7), true);
    assert.equal(crane.host.submit(crane.ticket, crane.input), true);
    discard(crane);
    assert.equal(crane.step(), undefined);
    assert.deepEqual(crane.effects, []);
    assert.equal(crane.localSpace(), 'unlock');
    assert.equal(crane.host.bind({ ...crane.binding, epoch: 2, expiresAtMs: 200 }, 8), false);
  }
});

test('reconnect drops the old carrier input without giving another member the action', () => {
  const crane = fixture();
  const resumed = { ...crane.binding, epoch: 2 };
  assert.equal(crane.host.bind(crane.binding, 7), true);
  assert.equal(crane.host.submit(crane.ticket, crane.input), true);
  assert.equal(crane.host.bind({ ...resumed, memberId: 'driver' }, 7), false);
  assert.equal(crane.host.bind(resumed, 7), true);
  assert.equal(crane.step(), undefined);
  assert.equal(crane.host.submit({ ...crane.ticket, sequence: 1 }, crane.input), false);
  assert.equal(crane.host.submit({ ...crane.ticket, epoch: 2 }, crane.input), true);
  assert.deepEqual(crane.step(), { phase: 7, action: 'unlock' });
  assert.deepEqual(crane.effects, ['unlock']);
});

test('a queued release for a replaced move does not run on the new load', () => {
  const crane = fixture();
  assert.equal(crane.host.bind(crane.binding, 7), true);
  assert.equal(crane.host.submit(crane.ticket, crane.input), true);
  crane.change({ ...offer, phase: 8 });
  assert.equal(crane.step(), undefined);
  assert.deepEqual(crane.effects, []);
});
