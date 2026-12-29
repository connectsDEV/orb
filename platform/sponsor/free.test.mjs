import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

test('a wallet-free room applies an ordinary controller action with economics and native execution unavailable', async t => {
  const guard = registerHooks({ resolve(specifier, context, next) {
    assert.doesNotMatch(specifier, /(?:[\\/]tools[\\/](?:stellar|sponsor)|(?:^|[\\/])wallet|@bagle\/sponsor|node:child_process)/i);
    return next(specifier, context);
  } });
  t.after(() => guard.deregister());
  const { fixtureRoom } = await import('./room-fixture.mjs');
  const room = await fixtureRoom(t);
  const seat = await room.seat('local-player', 'L');
  const { memberId, ...binding } = await room.binding(seat);
  const { result } = await seat.player.request('action', { ...binding, key: 'free-play', choice: 'push' }, room.scope);
  assert.equal(result.status, 'proposed');
  await room.acknowledge(result.submissionId, 'applied');
  const { result: projection } = await seat.player.request('snapshot', {}, room.scope);
  assert.deepEqual(projection.public, { count: 1 });
  assert.equal(room.host.evidence(room.scope, result.submissionId).status, 'applied');
});
