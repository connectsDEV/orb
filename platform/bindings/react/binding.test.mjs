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
  assert.deepEqual(await submit({ ...action, choice: { take: 2 } }), { error: 'pending_effect' });
  assert.deepEqual(binding.getSnapshot().outcome, { submissionId: 'next', status: 'proposed' });
  binding.render(roomView('room', { submissionId: 'earlier', revision: 3, status: 'applied' }));
  assert.deepEqual(binding.getSnapshot().outcome, { submissionId: 'next', status: 'proposed' });
  binding.render(roomView('room', { submissionId: 'next', revision: 3, status: 'applied' }));
  assert.deepEqual(binding.getSnapshot().outcome, { submissionId: 'next', status: 'proposed' });
  const receipt = { submissionId: 'next', revision: 4, status: 'applied' };
  binding.render(roomView('room', receipt));
  assert.deepEqual(binding.getSnapshot().outcome, receipt);
  lifetime.abort();
});

test('overlapping and unknown actions block another choice until an exact receipt arrives', async () => {
  const lifetime = new AbortController();
  const sends = [];
  const binding = createLobbyBinding({ signal: lifetime.signal, submit: command =>
    new Promise(resolve => sends.push({ command, resolve })) });
  binding.render(roomView('room'));
  const submit = binding.getSnapshot().submit;
  const other = { ...action, choice: { take: 2 } };
  const sent = submit(action);
  const overlapping = submit(other);
  assert.equal(sends.length, 1);
  assert.deepEqual(await overlapping, { error: 'pending_effect' });
  const { attemptId, ...envelope } = sends[0].command;
  assert.match(attemptId, /^[\da-f-]{36}$/);
  assert.deepEqual(envelope, action);
  sends[0].resolve({ error: 'unavailable' });
  await sent;

  const blocked = submit(other);
  assert.equal(sends.length, 1);
  assert.deepEqual(await blocked, { error: 'pending_effect' });
  const unrelated = { submissionId: 'earlier', revision: 4, status: 'applied' };
  for (const receipt of [
    unrelated, { ...unrelated, attemptId: 'another-attempt' }, { ...unrelated, revision: 3, attemptId },
  ]) {
    binding.render(roomView('room', receipt));
    assert.deepEqual(binding.getSnapshot().outcome, { status: 'unknown', revision: 4 });
  }

  const receipt = { submissionId: 'current', revision: 4, attemptId, status: 'applied' };
  const next = roomView('room', receipt);
  next.game.revision = 5;
  binding.render(next);
  assert.deepEqual(binding.getSnapshot().outcome, receipt);
  binding.render(roomView('room'));
  assert.deepEqual(binding.getSnapshot().outcome, receipt);

  const nextAction = submit({ ...other, revision: 5 });
  assert.equal(sends.length, 2);
  assert.notEqual(sends[1].command.attemptId, attemptId);
  sends[1].resolve({ submissionId: 'next', status: 'applied' });
  await nextAction;
  lifetime.abort();
});

test('a server pending_effect refuses a new action rather than claiming the earlier proposal', async () => {
  const lifetime = new AbortController();
  const binding = createLobbyBinding({ signal: lifetime.signal, submit: async () => ({ error: 'pending_effect' }) });
  binding.render(roomView('room'));
  const refusal = { error: 'pending_effect' };
  assert.deepEqual(await binding.getSnapshot().submit(action), refusal);
  binding.render(roomView('room', { submissionId: 'earlier', revision: 4, status: 'applied' }));
  assert.deepEqual(binding.getSnapshot().outcome, refusal);
  lifetime.abort();
});

test('a polled receipt can arrive before its matching unavailable reply', async () => {
  const lifetime = new AbortController();
  const binding = createLobbyBinding({ signal: lifetime.signal, submit: async ({ attemptId }) => {
    binding.render(roomView('room', { submissionId: 'current', revision: 4, status: 'rejected', attemptId }));
    return { error: 'unavailable' };
  } });
  binding.render(roomView('room'));
  await binding.getSnapshot().submit(action);
  assert.equal(binding.getSnapshot().outcome.submissionId, 'current');
  assert.equal(binding.getSnapshot().outcome.status, 'rejected');
  lifetime.abort();
});

test('a lost reply to a stale replay cannot claim the original action receipt', async () => {
  const lifetime = new AbortController();
  const binding = createLobbyBinding({ signal: lifetime.signal, submit: async () => ({ error: 'unavailable' }) });
  const view = roomView('room');
  view.game.revision = 5;
  binding.render(view);
  await binding.getSnapshot().submit(action);
  binding.render({ ...view, you: { ...view.you, receipt: { submissionId: 'original', revision: 4, status: 'applied' } } });
  assert.deepEqual(binding.getSnapshot().outcome, { status: 'unknown', revision: 4 });
  lifetime.abort();
});

test('a lost response cannot carry an attempt into a different room, player or generation', async () => {
  for (const replacement of [
    view => ({ ...view, roomId: 'new' }),
    view => ({ ...view, you: { ...view.you, id: 'bo' } }),
    view => ({ ...view, you: { ...view.you, generation: 3 } }),
  ]) {
    const lifetime = new AbortController();
    const binding = createLobbyBinding({ signal: lifetime.signal, submit: async () => ({ error: 'unavailable' }) });
    binding.render(roomView('room'));
    await binding.getSnapshot().submit(action);
    assert.deepEqual(binding.getSnapshot().outcome, { status: 'unknown', revision: 4 });
    binding.render(replacement(roomView('room')));
    assert.equal(binding.getSnapshot().outcome, null);
    lifetime.abort();
  }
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
  assert.deepEqual(sends.map(({ command: { choice, revision } }) => ({ choice, revision })), [action, action]);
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
