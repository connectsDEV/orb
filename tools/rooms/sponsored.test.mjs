import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGame } from '../../games/ship/game.mjs';
import { button } from '../../games/ship/public/deck.mjs';
import { CONFIG } from '../../games/ship/upstream/rules.mjs';
import { fixture, id, response } from '../sponsor/fixture.mjs';
import { createSponsorship } from './sponsored.mjs';

const submissionId = 'cac50113-0691-44c2-b971-de318add72fc';
const seatId = 'beacon';
const expiry = () => Date.now() + 20_000;
const intent = (fields = {}) => ({
  seatId,
  phase: 'vote',
  dead: false,
  revision: 1,
  ttlMs: 5_000,
  choices: [{ id: 'vote:tess', label: 'Accuse Tess' }, { id: 'vote:skip' }, { id: 'vote:moth' }],
  ...fields,
});

function reply(res, n, content = '1') {
  response(res, n, {
    choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }],
    usage: {
      prompt_tokens: 22,
      completion_tokens: 3,
      total_tokens: 25,
      cost_usd: '0.000012',
      tool_cost_usd: '0.000000',
      pricing_source: 'reported',
    },
  });
}

// The payment boundary is injected. No signing, key, RPC, ledger writes or real payments.
async function setup(t, { send = reply, authorize, ...overrides } = {}) {
  const expiresAt = expiry();
  const { meter, calls } = await fixture(t, (res, n) => send(res, n), {
    expiresAt,
    capStroops: '200',
    ...overrides,
    otari: { maximumPromptTokens: 120 },
  });
  const verified = Promise.withResolvers();
  const state = {
    phase: 'active',
    releaseId: meter.sessionId,
    capStroops: meter.snapshot().capStroops,
    authorizedStroops: '0',
    observations: {},
  };
  let request;
  const credential = {};
  const channel = {
    status: () => ({ ...state }),
    request(meter) {
      const pair = meter.beginAuthorization();
      if (!pair) return null;
      assert.equal(request, undefined, 'only one signing request is allowed');
      request = { pair, challenge: {} };
      return request;
    },
    accept(meter, presented) {
      if (!request || presented !== credential) throw new Error('Unverified test credential.');
      assert.equal(meter.acknowledgeAuthorization(request.pair), 'acknowledged');
      state.authorizedStroops = request.pair.cumulativeStroops;
      verified.resolve();
      return channel.status();
    },
  };
  function make(fields = {}) {
    return createSponsorship({
      name: 'Test allocation',
      meter,
      channel,
      expiresAt,
      seatId,
      runId: meter.sessionId,
      authorize: (challenge, signal) => {
        assert.equal(challenge, request);
        assert.ok(signal instanceof AbortSignal);
        return authorize ? authorize(credential, signal) : credential;
      },
      ...fields,
    });
  }
  return { meter, calls, state, channel, verified: verified.promise, make, expiresAt };
}

function meeting() {
  let now = 0;
  const roster = ['pilot', seatId, 'moth', 'tess'].map((id, i) => ({ id, name: id, ai: i !== 0, color: '#000' }));
  const game = createGame({ roster, clock: () => now, random: () => 0.99 });
  now += CONFIG.introMs;
  game.tick();
  assert.equal(game.move('pilot', button.x, button.y), true);
  now = CONFIG.buttonDelay;
  game.tick();
  assert.equal(game.act('pilot', 'button'), true);
  assert.equal(game.say(seatId, 'Private meeting text'), true);
  now += CONFIG.talkMs;
  game.tick();
  return game;
}

test('only the designated vote can join an externally accepted charge to a real game effect', async (t) => {
  const gate = Promise.withResolvers();
  const signer = Promise.withResolvers();
  const { make, calls, state, expiresAt } = await setup(t, {
    authorize(credential) {
      signer.resolve(credential);
      return gate.promise;
    },
  });
  const sponsorship = make();
  assert.deepEqual(sponsorship.offer(), { name: 'Test allocation', capStroops: '200', expiresAt });
  assert.equal(sponsorship.evidence(), null);
  assert.equal(sponsorship.claim({ consent: 'true', fallback: 'local' }), null);
  assert.equal(sponsorship.claim({ consent: true, fallback: 'automatic' }), null);
  const session = sponsorship.claim({ consent: true, fallback: 'local' });
  assert.equal(sponsorship.offer(), null);
  assert.equal(sponsorship.claim({ consent: true, fallback: 'idle' }), null);

  const game = meeting();
  const ballot = { ...game.intent(seatId), ttlMs: 5_000 };
  const voted = () => game.view('pilot').roster.find((seat) => seat.id === seatId).voted;
  assert.equal(session.select({ ...ballot, phase: 'discuss' }), false);
  assert.equal(session.select(game.intent('moth')), false);
  assert.equal(session.select({ ...ballot, dead: true }), false);
  assert.equal(session.select(ballot), true);
  assert.equal(session.select(ballot), false);
  const signal = new AbortController();
  const effect = session.decide(ballot, { signal: signal.signal }).then((answer) => {
    assert.equal(answer.choiceId, 'vote:moth');
    assert.equal(session.active(), true);
    assert.equal(game.act(seatId, answer.choiceId), true);
    return answer;
  });
  const credential = await signer.promise;
  assert.equal(voted(), false);
  assert.deepEqual(calls[0].body.messages, [
    { role: 'user', content: 'Vote: 1,2,3; 4=skip. Reply with a number; skip if evidence is insufficient.' },
  ]);
  assert.deepEqual(session.snapshot(), {
    name: 'Test allocation',
    capStroops: '200',
    heldStroops: '37',
    authorizedStroops: '0',
    availableStroops: '163',
    stopped: false,
    reason: null,
    fallback: 'local',
    phase: 'active',
    paidStroops: null,
    returnedStroops: null,
    providerUsd: null,
  });
  assert.deepEqual(session.evidence().operator.actions, []);

  gate.resolve(credential);
  const answer = await effect;
  assert.equal(voted(), true);
  assert.equal(session.snapshot().heldStroops, '0');
  assert.equal(session.snapshot().authorizedStroops, '37');
  assert.equal(session.snapshot().paidStroops, null);
  assert.deepEqual(session.evidence().operator.actions, [], 'game effect alone is not a native acknowledgement');
  assert.equal(answer.confirm(submissionId), true);
  signal.abort();
  assert.equal(session.snapshot().stopped, false, 'completed work ignores its old decision signal');
  const { gateway, operator } = sponsorship.evidence();
  const [action] = operator.actions;
  const [decision] = operator.decisions;
  const [receipt] = operator.receipts;
  const [authorization] = operator.authorizations;
  assert.match(decision.seatId, /^[0-9a-f]{32}$/);
  assert.deepEqual(action, {
    actionId: submissionId.replaceAll('-', ''),
    decisionId: decision.decisionId,
    receiptId: receipt.receiptId,
  });
  assert.equal(receipt.attemptId, gateway.measurements[0].attemptId);
  assert.equal(receipt.authorizationId, authorization.authorizationId);
  assert.equal(receipt.chargeStroops, '37');
  assert.equal(answer.confirm(submissionId), false);
  assert.deepEqual(session.evidence().operator.actions, [action]);
  assert.equal(calls.length, 1);

  state.phase = 'refund-pending';
  state.observations = { close: 'observed' };
  assert.equal(session.snapshot().paidStroops, '37');
  assert.equal(session.snapshot().returnedStroops, null);
  state.phase = 'reconciled';
  assert.equal(session.snapshot().returnedStroops, '163');
  assert.equal(session.snapshot(true).providerUsd, '0.000012');
});

test('interruption while measuring releases the reservation and ignores a late completion', async (t) => {
  const entered = Promise.withResolvers();
  const { make, calls } = await setup(t, {
    send(res, n) {
      entered.resolve({ res, n });
    },
    authorize() {
      assert.fail('interrupted usage cannot be signed');
    },
  });
  const session = make().claim({ fallback: 'local', consent: true });
  const ballot = intent();
  assert.equal(session.select(ballot), true);
  const abort = new AbortController();
  const pending = session.decide(ballot, { signal: abort.signal });
  const { res, n } = await entered.promise;
  assert.equal(session.snapshot().heldStroops, '195');
  abort.abort();
  assert.equal(session.snapshot().heldStroops, '0');
  assert.equal(session.active(), false);
  assert.equal(await pending, null);
  if (!res.destroyed) reply(res, n);
  session.stop();
  assert.equal(session.snapshot().reason, 'interrupted');
  assert.equal(session.snapshot().authorizedStroops, '0');
  assert.equal(session.idle(seatId), false);
  assert.deepEqual(session.evidence().operator.actions, []);
  assert.equal(calls.length, 1);
});

test('a measured response after the vote deadline cannot reach the signer', async (t) => {
  const entered = Promise.withResolvers();
  const { make, calls } = await setup(t, {
    send(res, n) {
      entered.resolve({ res, n });
    },
    authorize() {
      assert.fail('a stale ballot cannot be signed');
    },
  });
  const session = make().claim({ fallback: 'idle', consent: true });
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const ballot = intent({ round: 1 });
  assert.equal(session.select(ballot), true);
  const pending = session.decide(ballot);
  const { res, n } = await entered.promise;
  t.mock.timers.tick(ballot.ttlMs);
  reply(res, n);
  assert.equal(await pending, null);
  assert.equal(session.snapshot().reason, 'late');
  assert.equal(session.snapshot().heldStroops, '0');
  assert.equal(session.snapshot().authorizedStroops, '0');
  assert.equal(session.idle(seatId, 1), true);
  assert.equal(calls.length, 1);
});

test('Stop fences an unresolved signer without losing an issued authorization or applying its late effect', async (t) => {
  const gate = Promise.withResolvers();
  const signer = Promise.withResolvers();
  const { make, verified, calls } = await setup(t, {
    authorize(credential, signal) {
      signer.resolve({ credential, signal });
      return gate.promise;
    },
  });
  const session = make().claim({ fallback: 'idle', consent: true });
  const ballot = intent();
  assert.equal(session.select(ballot), true);
  const pending = session.decide(ballot);
  const { credential, signal } = await signer.promise;
  session.stop();
  session.stop();
  assert.equal(signal.aborted, true);
  assert.equal(await pending, null, 'Stop does not wait for the signer');
  const held = session.snapshot();
  assert.equal(held.phase, 'authorization-uncertain');
  assert.equal(held.heldStroops, '37');
  assert.equal(held.authorizedStroops, '0');
  assert.equal(held.paidStroops, null);
  assert.equal(session.idle(seatId), true);
  assert.equal(session.idle('moth'), false);
  assert.equal(session.select(intent()), false);

  gate.resolve(credential);
  await verified;
  assert.equal(session.snapshot().phase, 'stopped');
  assert.equal(session.snapshot().heldStroops, '0');
  assert.equal(session.snapshot().authorizedStroops, '37');
  assert.equal(session.snapshot().paidStroops, null);
  assert.equal(session.active(), false);
  assert.deepEqual(session.evidence().operator.actions, []);
  assert.equal(calls.length, 1);
});

test('Stop before the ballot honors idle only for the next designated vote window', async (t) => {
  const { make, calls } = await setup(t);
  const session = make().claim({ fallback: 'idle', consent: true });
  session.stop();
  assert.equal(session.select(intent({ phase: 'discuss' })), false);
  assert.equal(session.idle(seatId), false);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  assert.equal(session.select(intent({ ttlMs: 50, round: 1 })), false);
  assert.equal(session.idle(seatId, 1), true);
  t.mock.timers.tick(50);
  assert.equal(
    session.idle(seatId, 1),
    true,
    'local work cannot take over the stopped ballot after its request TTL',
  );
  assert.equal(session.select(intent({ revision: 2, round: 2 })), false);
  assert.equal(session.idle(seatId, 2), false);
  assert.equal(calls.length, 0);
});

for (const [reason, options, count] of [
  ['insufficient', { capStroops: '194' }, 0],
  ['invalid-choice', { send: (res, n) => reply(res, n, 'vote:moth') }, 1],
  ['wrong-scope', {}, 0],
  ['authorization-uncertain', { authorize: () => ({ wrong: 'credential' }) }, 1],
]) {
  test(`${reason} fences the sponsorship without retry or a game effect`, async (t) => {
    const { make, calls } = await setup(t, options);
    const session = make().claim({ fallback: 'local', consent: true });
    const ballot = intent();
    assert.equal(session.select(ballot), true);
    assert.equal(await session.decide(reason === 'wrong-scope' ? { ...ballot } : ballot), null);
    assert.equal(session.active(), false);
    const snapshot = session.snapshot();
    assert.equal(snapshot.reason, reason);
    assert.equal(snapshot.heldStroops, reason === 'authorization-uncertain' ? '37' : '0');
    assert.equal(snapshot.authorizedStroops, '0');
    assert.equal(snapshot.paidStroops, null);
    assert.equal(await session.decide(ballot), null);
    assert.deepEqual(session.evidence().operator.actions, []);
    assert.equal(calls.length, count);
  });
}

test('a stale, unfunded, stopped, or wrong-run offer cannot grant sponsorship', async (t) => {
  const { make, meter, state } = await setup(t);
  assert.throws(() => make({ runId: id(42) }), /configuration/);
  assert.equal(make({ expiresAt: Date.now() - 1 }).offer(), null);
  state.phase = 'opening';
  const sponsorship = make();
  assert.equal(sponsorship.offer(), null);
  assert.equal(sponsorship.claim({ consent: true, fallback: 'local' }), null);
  state.phase = 'active';
  state.releaseId = id(42);
  assert.equal(sponsorship.offer(), null);
  state.releaseId = meter.sessionId;
  state.capStroops = '201';
  assert.equal(sponsorship.claim({ consent: true, fallback: 'idle' }), null);
  state.capStroops = '200';
  meter.stop();
  assert.equal(sponsorship.offer(), null);
});
