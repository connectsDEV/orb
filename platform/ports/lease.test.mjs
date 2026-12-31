import assert from 'node:assert/strict';
import { test } from 'node:test';
import { controlPort } from './lease.mjs';

const lease = { memberId: 'first', generation: 3, epoch: 1 };
const next = { memberId: 'second', generation: 4, epoch: 1 };
function fixture() {
  const history = [];
  const state = { now: 50 };
  const port = controlPort({ seatId: 'operator', clock: () => state.now,
    apply(input, frame) { history.push([input, frame]); if (frame === 'lost') throw new Error('unknown'); },
    neutral() { history.push('neutral'); },
  });
  port.bind({ ...lease, expiresAtMs: 100 });
  return { port, history, state };
}

test('revocation, replacement and expiry each neutralize the old control without reviving pending work', () => {
  const { port, history, state } = fixture();
  const old = { ...lease, sequence: 0 };
  assert.equal(port.submit({ ...old, memberId: 'visitor' }, 'push'), false);
  assert.equal(port.submit(old, 'push'), true);
  assert.equal(port.revoke(next), false);
  assert.equal(port.bind({ ...next, expiresAtMs: 100 }), true);
  assert.equal(port.submit(old, 'push'), false);
  assert.equal(port.submit({ ...next, sequence: 0 }, 'pull'), true);
  state.now = 100;
  port.step(1);
  assert.equal(port.bind({ ...next, epoch: 2, expiresAtMs: 110 }), false);
  assert.equal(port.bind({ ...next, generation: 5, expiresAtMs: 110 }), true);
  assert.equal(port.revoke({ ...next, generation: 5 }), true);
  assert.equal(port.bind({ ...next, generation: 5, epoch: 3, expiresAtMs: 110 }), false);
  assert.deepEqual(history, ['neutral', 'neutral', 'neutral']);
});

test('resume cannot extend the deadline or switch members, and retires input from the prior carrier', () => {
  const { port, history } = fixture();
  const resumed = { ...lease, epoch: 2 };
  assert.equal(port.submit({ ...lease, sequence: 9 }, 'old'), true);
  assert.equal(port.bind({ ...resumed, expiresAtMs: 101 }), false);
  assert.equal(port.bind({ ...resumed, memberId: 'replacement', expiresAtMs: 100 }), false);
  assert.equal(port.bind({ ...resumed, expiresAtMs: 100 }), true);
  port.step(1);
  assert.equal(port.submit({ ...lease, sequence: 10 }, 'old'), false);
  assert.equal(port.submit({ ...resumed, sequence: 0 }, 'new'), true);
  assert.equal(port.submit({ ...resumed, sequence: 1 }, 'queued'), false);
  port.step(2);
  assert.deepEqual(history, ['neutral', ['new', 2]]);
});

test('a failed native step is never redelivered and a rewound clock clears pending input', () => {
  const { port, history, state } = fixture();
  const message = { ...lease, sequence: 1 };
  assert.equal(port.submit(message, 'fire'), true);
  assert.throws(() => port.step('lost'), /unknown/);
  assert.equal(port.submit(message, 'fire'), false);
  port.step('replay');
  assert.equal(port.submit({ ...message, sequence: 2 }, 'other'), true);
  state.now--;
  assert.throws(() => port.step(3), /clock/);
  state.now += 2;
  assert.equal(port.expire(), true);
  port.step(4);
  assert.deepEqual(history, [['fire', 'lost'], 'neutral']);
});
