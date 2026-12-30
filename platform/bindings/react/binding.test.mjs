import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLobbyBinding } from '@bagle/react';

const roomView = (roomId, receipt = null) => ({
  roomId, phase: 'playing', spectatorDelayMs: 0, busy: false,
  game: { public: { lights: 7 }, revision: 4, choices: [{ take: 1 }] },
  you: { id: 'ada', seatId: 'Sun', generation: 2, connected: true, receipt },
});
const action = { choice: { take: 1 }, revision: 4 };

test('publishes the server refusal and reconciles only the matching proposed submission', async () => {
  const lifetime = new AbortController();
  const replies = [{ error: 'stale' }, { submissionId: 'next', status: 'proposed' }];
  const binding = createLobbyBinding({ signal: lifetime.signal, submit: async () => replies.shift() });
  binding.render(roomView('room'));
  const submit = binding.getSnapshot().submit;
  await submit(action);
  assert.deepEqual(binding.getSnapshot().outcome, { error: 'stale' });
  await submit(action);
  binding.render(roomView('room', { submissionId: 'earlier', revision: 3, status: 'applied' }));
  assert.deepEqual(binding.getSnapshot().outcome, { submissionId: 'next', status: 'proposed' });
  const receipt = { submissionId: 'next', revision: 4, status: 'applied' };
  binding.render(roomView('room', receipt));
  assert.deepEqual(binding.getSnapshot().outcome, receipt);
  lifetime.abort();
});

test('room replacement and abort fence retained commands and discard late outcomes', async () => {
  const lifetime = new AbortController();
  const sends = [];
  const binding = createLobbyBinding({ signal: lifetime.signal, submit: command =>
    new Promise(resolve => sends.push({ command, resolve })) });
  binding.render(roomView('old'));
  const previous = binding.getSnapshot().submit;
  const pending = previous(action);
  binding.render(roomView('new'));
  const stale = previous(action);
  assert.equal(sends.length, 1);
  assert.equal(await stale, undefined);
  sends[0].resolve({ submissionId: 'old', status: 'applied' });
  assert.equal(await pending, undefined);
  assert.equal(binding.getSnapshot().outcome, null);
  const current = binding.getSnapshot().submit;
  const inflight = current(action);
  lifetime.abort();
  sends[1].resolve({ submissionId: 'new', status: 'applied' });
  assert.equal(await inflight, undefined);
  binding.render(roomView('new'));
  const detached = current(action);
  assert.deepEqual(sends.map(entry => entry.command), [action, action]);
  assert.equal(await detached, undefined);
  assert.equal(binding.getSnapshot().view, null);
  assert.equal(binding.getSnapshot().outcome, null);
});

test('subscriptions never receive retained renders after unsubscribe or abort', () => {
  const lifetime = new AbortController();
  const seen = [];
  const binding = createLobbyBinding({ signal: lifetime.signal, submit: async () => undefined });
  const unsubscribe = binding.subscribe(() => seen.push(binding.getSnapshot().view?.roomId ?? null));
  binding.render(roomView('first'));
  unsubscribe();
  binding.render(roomView('second'));
  binding.subscribe(() => seen.push(binding.getSnapshot().view?.roomId ?? null));
  lifetime.abort();
  binding.render(roomView('third'));
  assert.deepEqual(seen, ['first', null]);
});
