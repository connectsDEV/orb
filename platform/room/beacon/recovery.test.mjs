import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beacon } from '@bagle/room/beacon';
import { openLocalBeacon } from './local.mjs';

const startMs = 10_000;

async function fixture(t, { wrapExchange, withholdOutcomeResponses = true } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'beacon-recovery-'));
  let now = startMs;
  let local;
  t.after(async () => {
    try { await local?.stop(); }
    finally { await rm(directory, { recursive: true, force: true }); }
  });
  local = await openLocalBeacon({ directory, startMs, clock: () => now, wrapExchange, withholdOutcomeResponses });
  const { scope } = await local.create();
  const connect = () => local.connect('Left');
  const player = connect();
  const { result: { memberId } } = await player.request('join', {
    ...beacon, admission: local.admit(scope, 'Left', startMs + 1000),
  }, scope);
  local.label(memberId, 'Left');
  const { result: { offerId } } = await local.operator.request('offer', { seatId: 'L', memberId, expiresAtMs: startMs + 1000 }, scope);
  const { result: authority } = await player.request('claim', { offerId });
  const { result: { revision } } = await player.request('snapshot', {});
  return {
    local, scope, player, connect, memberId, setTime(elapsed) { now = startMs + elapsed; },
    action: { ...authority, revision, key: 'push-once', choice: 'push' },
  };
}

test('a lost checkpoint reply leaves the prior room cut restorable with a later durable effect', async t => {
  let drop = false, unpublished;
  const f = await fixture(t, { wrapExchange: exchange => async request => {
    const reply = await exchange(request);
    if (drop && request.op === 'checkpoint') {
      unpublished = reply.result;
      throw new Error('game persisted the cut but its reply was lost');
    }
    return reply;
  } });
  f.setTime(10);
  const prior = await f.local.checkpoint(f.scope);
  f.setTime(20);
  const { result: proposed } = await f.player.request('action', f.action);
  assert.equal(proposed.status, 'proposed');
  assert.equal(await f.local.commit(f.scope, proposed.submissionId), 'applied');
  const after = f.player.cursor;
  f.setTime(30);
  drop = true;
  await assert.rejects(f.local.checkpoint(f.scope), { code: 'unavailable' });
  assert(unpublished.tick > prior.tick);
  assert.notEqual(unpublished.checkpointId, prior.checkpointId);

  f.setTime(40);
  await f.local.restart(f.scope);
  const resumed = f.connect();
  const { result: { projection } } = await resumed.request('resume', { ...beacon, memberId: f.memberId, after }, f.scope);
  assert.equal(projection.private.intent.submissionId, proposed.submissionId);
  const { result: retry } = await resumed.request('action', f.action);
  assert.equal(retry.submissionId, proposed.submissionId);
  assert.equal(retry.status, 'proposed');
  assert.equal((await f.local.acknowledge(f.scope, retry.submissionId)).status, 'applied');
  assert.deepEqual(await f.local.effects(f.scope), [[retry.submissionId, 'Left:1']]);
  f.setTime(3000);
  await f.local.advance(f.scope);
  const { result: finishedTurn } = await resumed.request('snapshot', {});
  assert.equal(finishedTurn.public.position, 3);
});

test('an enqueued push cannot commit at the exact deadline without an intervening tick', async t => {
  const f = await fixture(t);
  f.setTime(2999);
  const { result: proposed } = await f.player.request('action', f.action);
  assert.equal(proposed.status, 'proposed');
  f.setTime(3000);
  assert.equal((await f.local.acknowledge(f.scope, proposed.submissionId)).status, 'rejected');
  assert.deepEqual(await f.local.effects(f.scope), []);
  await f.local.advance(f.scope);
  const { result: { public: board } } = await f.player.request('snapshot', {});
  assert.deepEqual([board.resolvedTurn, board.position], [1, 4]);
});

test('recovery by terminal lookup releases the game drain without another acknowledgment', async t => {
  const f = await fixture(t, { withholdOutcomeResponses: false });
  f.setTime(10);
  await f.local.checkpoint(f.scope);
  const { result: proposed } = await f.player.request('action', f.action);
  assert.equal(proposed.status, 'proposed');
  assert.equal(await f.local.commit(f.scope, proposed.submissionId), 'applied');
  const after = f.player.cursor;

  f.setTime(20);
  await f.local.restart(f.scope);
  const resumed = f.connect();
  await resumed.request('resume', { ...beacon, memberId: f.memberId, after }, f.scope);
  const { result: retry } = await resumed.request('action', f.action);
  assert.deepEqual({ ...retry }, { submissionId: proposed.submissionId, status: 'applied' });

  const { result: revoke } = await f.local.operator.request('revoke', {
    seatId: f.action.seatId, generation: f.action.generation,
  }, f.scope);
  assert.equal(revoke.status, 'vacant');
  const replacement = f.local.connect('Reserve');
  const { result: { memberId } } = await replacement.request('join', {
    ...beacon, admission: f.local.admit(f.scope, 'Reserve', startMs + 1000),
  }, f.scope);
  f.local.label(memberId, 'Reserve');
  const { result: offer } = await f.local.operator.request('offer', {
    memberId, seatId: f.action.seatId, expiresAtMs: startMs + 1000,
  }, f.scope);
  const { result: authority } = await replacement.request('claim', { offerId: offer.offerId });
  assert.equal(authority.generation, f.action.generation + 1);
  const { result: view } = await replacement.request('snapshot', {});
  assert.equal(view.public.L, `Reserve:${authority.generation}`);
  assert.equal(view.private.intent, null);
  await assert.rejects(replacement.request('action', {
    ...authority, revision: view.revision, key: 'fresh-key', choice: 'push',
  }), { code: 'already_acted' });
  assert.deepEqual(await f.local.effects(f.scope), [[proposed.submissionId, 'Left:1']]);
});

test('trusted membership and directed advance replies survive exchange reconnect without reapplication', async t => {
  const original = new Map();
  let liveExchange;
  const f = await fixture(t, { wrapExchange: exchange => {
    liveExchange = exchange;
    return async request => {
      const reply = await exchange(request);
      if ((request.op === 'membership' && request.data.change === 'claim') ||
          (request.op === 'advance' && reply.result?.events.length)) {
        original.set(request.op, { request, reply });
      }
      return reply;
    };
  } });
  f.setTime(10);
  const { result: proposed } = await f.player.request('action', f.action);
  await f.local.acknowledge(f.scope, proposed.submissionId);
  f.setTime(11);
  await f.local.advance(f.scope);
  const events = await f.player.poll();
  assert.deepEqual(events.filter(event => event.result.name === 'intentRecorded')
    .map(event => event.result.value.submissionId), [proposed.submissionId]);
  const { seatId, generation } = f.action;
  await f.local.operator.request('revoke', { seatId, generation }, f.scope);
  await f.local.checkpoint(f.scope);
  const after = f.player.cursor;

  f.setTime(12);
  await f.local.restart(f.scope);
  const { request: claim } = original.get('membership');
  for (const [changed, code] of [
    [{ version: 'bagle/room/v999' }, 'unsupported_version'],
    [{ scope: { ...claim.scope, roomId: 'other-room' } }, 'forbidden'],
    [{ scope: { ...claim.scope, alias: 'other-room' } }, 'malformed'],
    [{ extra: true }, 'malformed'],
    [{ op: ['membership'] }, 'malformed'],
    [{ data: { ...claim.data, extra: true } }, 'malformed'],
    [{ data: { ...claim.data, authority: { ...claim.data.authority, extra: true } } }, 'malformed'],
  ]) {
    const invalid = { ...claim, ...changed };
    assert.deepEqual(await liveExchange(invalid), {
      version: invalid.version, scope: invalid.scope, messageId: invalid.messageId, error: code,
    });
  }
  for (const op of ['membership', 'advance']) {
    const { request, reply } = original.get(op);
    // Key ordering is not part of request identity.
    const reordered = { ...request, data: Object.fromEntries(Object.entries(request.data).reverse()) };
    assert.deepEqual(await liveExchange(reordered), reply);
    const altered = { ...request, data: { ...request.data, ...(op === 'membership'
      ? { change: 'revoke' } : { serverTimeMs: request.data.serverTimeMs + 1 }) } };
    const conflict = await liveExchange(altered);
    assert.deepEqual(conflict, { version: request.version, scope: request.scope, messageId: request.messageId, error: 'conflict' });
  }

  const resumed = f.connect();
  const { result: { projection } } = await resumed.request('resume', { ...beacon, memberId: f.memberId, after }, f.scope);
  assert.equal(projection.public.L, 'vacant');
  assert.equal(projection.private, null);
  assert(!(await resumed.poll()).some(event => event.result.name === 'intentRecorded'));
  assert.deepEqual(await f.local.effects(f.scope), [[proposed.submissionId, 'Left:1']]);
});

test('winning attribution remains public after one holder is revoked and the other expires', async t => {
  const f = await fixture(t);
  const right = f.local.connect('Right');
  const { result: { memberId } } = await right.request('join', {
    ...beacon, admission: f.local.admit(f.scope, 'Right', startMs + 1000),
  }, f.scope);
  f.local.label(memberId, 'Right');
  const { result: { offerId } } = await f.local.operator.request('offer', {
    seatId: 'R', memberId, expiresAtMs: startMs + 1000,
  }, f.scope);
  await right.request('claim', { offerId });
  f.setTime(100);
  const { result: proposed } = await f.player.request('action', f.action);
  assert.equal((await f.local.acknowledge(f.scope, proposed.submissionId)).status, 'applied');

  f.setTime(45_000);
  await f.local.advance(f.scope);
  const board = (await f.player.request('snapshot', {})).result.public;
  assert.deepEqual({ ...board }, { turn: 15, resolvedTurn: 15, position: 3, winner: 'L', L: 'Left:1', R: 'Right:1' });
  const { seatId, generation } = f.action;
  await f.local.operator.request('revoke', { seatId, generation }, f.scope);
  const after = right.cursor;
  await right.disconnect();
  f.setTime(60_001);
  await f.local.advance(f.scope);
  const returnee = f.local.connect('Right');
  await assert.rejects(returnee.request('resume', { ...beacon, memberId, after }, f.scope), { code: 'forbidden' });
  const { result: projection } = await f.player.request('snapshot', {});
  assert.deepEqual(projection.public, board);
  assert.deepEqual([projection.authority, projection.private, projection.choices], [null, null, []]);
});

test('a cutoff refusal whose reply was lost settles on restore without dispatching again', async t => {
  let atCutoff, lost, submissions = 0;
  const f = await fixture(t, { wrapExchange: exchange => async request => {
    if (request.op !== 'submit') return exchange(request);
    submissions++;
    if (submissions !== 1) return exchange(request);
    atCutoff();
    const reply = await exchange(request);
    lost = { id: request.data.submissionId, status: reply.result.status };
    throw new Error('refusal persisted but the trusted reply was lost');
  } });
  atCutoff = () => f.setTime(3000);
  f.setTime(2999);
  const { result: proposed } = await f.player.request('action', f.action);
  assert.deepEqual(lost, { id: proposed.submissionId, status: 'rejected' });
  assert.equal(proposed.status, 'proposed');
  const after = f.player.cursor;

  f.setTime(3001);
  await f.local.restart(f.scope);
  const resumed = f.connect();
  const { result: { projection } } = await resumed.request('resume', { ...beacon, memberId: f.memberId, after }, f.scope);
  const { result: retry } = await resumed.request('action', f.action);
  assert.deepEqual({ ...retry }, { submissionId: proposed.submissionId, status: 'rejected' });
  assert.equal(submissions, 1);
  assert.equal(projection.public.position, 4);
  assert.equal(projection.public.turn, 2);
  assert.deepEqual(await f.local.effects(f.scope), []);

  const { result: next } = await resumed.request('action', { ...f.action, key: 'next-turn', revision: projection.revision });
  assert.equal(next.status, 'proposed');
  assert.notEqual(next.submissionId, retry.submissionId);
  assert.equal((await f.local.acknowledge(f.scope, next.submissionId)).status, 'applied');
  assert.equal(submissions, 2);
  assert.deepEqual(await f.local.effects(f.scope), [[next.submissionId, 'Left:1']]);
});
