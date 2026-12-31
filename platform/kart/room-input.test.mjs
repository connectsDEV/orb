import assert from 'node:assert/strict';
import { test } from 'node:test';
import { connectLocal, createRoomHost } from '@bagle/room/node';
import { bindKartRoom } from './room-input.mjs';

const project = { projectId: 'kart-fixture', buildId: 'source-only' };
const selection = { gameId: 'turbo-tots-kart', definitionVersion: 'kart-input/3' };
const seatId = 'rival';
const wing = 'wing';
const tacticalSeat = 'box-7';
const liveStandings = [
  { slot: 0, lap: 0, x: -7200, y: 200, z: 5301, place: 3, finishMs: null, dnf: false },
  { slot: 1, lap: 1, x: 150, y: -15, z: -97, place: 1, finishMs: null, dnf: false },
  { slot: 2, lap: 0, x: 186, y: 0, z: -588, place: 2, finishMs: null, dnf: false },
];
const drive = { steer: -0.75, throttle: 0.8, brake: 0, drift: true };
const countersteer = { ...drive, steer: 1, drift: false };

async function fixture(t, { assisted = false, exchangeTimeoutMs } = {}) {
  const itemSeat = assisted ? tacticalSeat : seatId;
  const state = {
    now: 1000, phase: 'racing', standings: liveStandings, motion: {}, effects: [], held: [], attempts: [],
    fences: [], charge: '1', decision: 'pickup-1', deadlineMs: assisted ? 1100 : null, holders: new Map(),
  };
  const results = new Map();
  const items = new Map();
  let motionForStep = {};
  function step() {
    if (state.paused) return;
    const now = state.now + (state.physicsMs ?? 0);
    state.motion = {};
    for (const [seat, frame] of Object.entries(motionForStep)) {
      if (state.holders.get(seat)?.generation === frame.generation && frame.issuedAtMs <= now && now < frame.expiresAtMs) {
        state.motion[seat] = frame;
      }
    }
    motionForStep = {};
    for (const [seat, order] of items) {
      items.delete(seat);
      state.beforeCommit?.();
      const holder = state.holders.get(seat);
      if (seat !== itemSeat || holder?.memberId !== order.memberId || holder.generation !== order.generation ||
          order.chargeId !== state.charge || order.chargeId === state.held.at(-1)?.chargeId ||
          order.deadlineMs !== state.deadlineMs || (order.deadlineMs !== null && now >= order.deadlineMs)) {
        results.set(order.submissionId, 'rejected');
        continue;
      }
      if (order.decision === 'hold') {
        state.held.push(order);
      } else {
        if (state.blockUse) {
          results.set(order.submissionId, 'rejected');
          continue;
        }
        state.charge = null;
        state.effects.push(order);
      }
      results.set(order.submissionId, 'applied');
    }
  }
  // Script game-owned observations and receipts only; Node does not run kart physics or item rules.
  const race = {
    binding(memberId, seat, generation, active) {
      if (seat !== seatId && seat !== wing && seat !== itemSeat) return !active;
      if (!active && state.holdFence) {
        const held = state.holdFence;
        state.holdFence = null;
        return held;
      }
      if (!active && state.failFence) {
        state.failFence = false;
        throw new Error('fence reply lost before native delivery');
      }
      if (active) state.holders.set(seat, { memberId, generation });
      else {
        state.holders.delete(seat);
        delete motionForStep[seat];
        const order = items.get(seat);
        if (order) {
          results.set(order.submissionId, 'rejected');
          items.delete(seat);
        }
      }
      return true;
    },
    read(seat) {
      const tactical = assisted && seat === tacticalSeat;
      const deadlineMs = tactical ? state.deadlineMs : null;
      const available = seat === itemSeat && state.charge !== state.held.at(-1)?.chargeId &&
        (deadlineMs === null || state.now < deadlineMs);
      return { phase: state.phase, standings: state.standings, chargeId: available ? state.charge : null,
        decisionId: seat === itemSeat ? state.decision : null, tactical, deadlineMs };
    },
    async advance(_tick, frames) {
      motionForStep = { ...frames };
      await state.beforeStep?.();
      step();
      motionForStep = {};
      return true;
    },
    enqueueItem(order) {
      state.attempts.push(order);
      items.set(order.seatId, order);
      results.set(order.submissionId, 'proposed');
      if (state.loseReply) throw new Error('native reply lost');
      return state.enqueueReply;
    },
    lookup(submissionId) {
      return state.hideReceipt ? 'unknown' : results.get(submissionId) ?? 'unknown';
    },
  };
  const game = bindKartRoom({ ...project, openRace: () => race });
  const exchange = game.exchange;
  game.exchange = async context => {
    const receive = await exchange({ ...context, clock: () => state.now + (state.transitMs ?? 0) });
    return (request, signal) => {
      if (request.op === 'advance') {
        state.lastFrames = request.data.frames;
        if (state.injectFrames) request.data.frames = state.injectFrames;
      }
      if (request.op === 'membership' && request.data.change === 'revoke') state.fences.push(request.messageId);
      return receive(request, signal);
    };
  };
  const host = createRoomHost({ clock: () => state.now, games: [game], exchangeTimeoutMs });
  t.after(() => host.shutdown());
  const creator = connectLocal(host, { ...project, role: 'host', principal: 'race-owner' });
  const { scope } = await creator.request('create', selection);
  const connect = principal => connectLocal(host, { ...project, role: 'participant', principal, scope });
  async function join(principal) {
    const client = connect(principal);
    await client.request('join', { ...selection, admission: host.admit(scope, principal, 2000) }, scope);
    return client;
  }
  const offer = (client, seat = seatId) => creator.request('offer', { seatId: seat, memberId: client.memberId, expiresAtMs: 2000 });
  async function claim(client, seat) {
    const { result } = await offer(client, seat);
    return (await client.request('claim', { offerId: result.offerId })).result;
  }
  return { host, scope, creator, connect, join, claim, offer, state, step, advance: () => host.advance(scope) };
}

const snapshot = client => client.request('snapshot', {});
const sample = ({ epoch, tick }, lease, frame, value) => ({ ...lease, epoch, sampleTick: tick, frame, value });
const motion = (f, seat = seatId) => f.state.motion[seat]?.value;

async function item(client, lease) {
  const { result: { choices, revision } } = await snapshot(client);
  assert.equal(choices.length, 1);
  return { ...lease, revision, key: 'one-press', choice: choices[0] };
}

test('a participant steers a leased rival; motion is latest-wins, drops at transit expiry, and cannot carry an item', async t => {
  const f = await fixture(t);
  const driver = await f.join('driver');
  const spectator = await f.join('spectator');
  const lease = await f.claim(driver);
  const view = await snapshot(driver);
  assert.deepEqual(view.result.choices, ['use-now']);
  await assert.rejects(driver.request('action', { ...lease, revision: view.result.revision, key: 'hold',
    choice: 'hold' }), { code: 'illegal_choice' });
  assert.deepEqual((await snapshot(spectator)).result, {
    public: { phase: 'racing', standings: liveStandings }, private: null, choices: [], revision: 0, deadlineMs: null, authority: null,
  });
  await assert.rejects(spectator.request('input', sample(view, lease, 0, drive)), { code: 'revoked' });
  const badOffer = await f.offer(spectator, 'local-player');
  await assert.rejects(spectator.request('claim', { offerId: badOffer.result.offerId }), { code: 'unavailable' });
  await assert.rejects(driver.request('input', sample(view, lease, 2, { ...drive, item: true })), { code: 'illegal_choice' });
  await assert.rejects(driver.request('input', sample(view, lease, 2, { ...drive, throttle: 2 })), { code: 'illegal_choice' });
  assert.deepEqual((await driver.request('input', sample(view, lease, 0, drive))).result, {});
  await driver.request('input', sample(view, lease, 1, countersteer));
  await assert.rejects(driver.request('input', sample(view, lease, 0, drive)), { code: 'stale' });
  await f.advance();
  assert.deepEqual(motion(f), countersteer);
  assert.equal(f.state.motion[seatId].epoch, view.epoch);
  assert.deepEqual(f.state.effects, []);
  f.state.physicsMs = 99;
  await f.advance();
  assert.deepEqual(motion(f), countersteer);
  f.state.physicsMs = 100;
  await f.advance();
  assert.equal(f.state.holders.get(seatId).memberId, driver.memberId);
  assert.equal(motion(f), undefined);
  f.state.physicsMs = 0;
  f.state.transitMs = 100;
  await f.advance();
  assert.equal(motion(f), undefined);
});

test('a resume clears old input and handback fences both the participant and delayed native-bound samples', async t => {
  const f = await fixture(t);
  const old = await f.join('driver');
  const next = await f.join('other');
  const lease = await f.claim(old);
  const oldFrame = sample(await snapshot(old), lease, 7, drive);
  await old.request('input', oldFrame);
  await f.advance();
  assert.deepEqual(motion(f), drive);
  const delayed = f.state.lastFrames;
  const resumed = f.connect('driver');
  const resume = await resumed.request('resume', { ...selection, memberId: old.memberId, after: old.cursor }, f.scope);
  assert(resume.epoch > oldFrame.epoch);
  assert.deepEqual(resume.result.projection.authority, lease);
  f.step(); // Native physics before any new Room advance must not reuse the previous epoch's sample.
  assert.equal(motion(f), undefined);
  await assert.rejects(old.request('input', { ...oldFrame, frame: 8 }), { code: 'forbidden' });
  await assert.rejects(resumed.request('input', { ...oldFrame, frame: 8 }), { code: 'stale' });
  await resumed.request('input', sample(await snapshot(resumed), lease, 0, countersteer));
  await f.advance();
  assert.deepEqual(motion(f), countersteer);
  f.state.injectFrames = delayed;
  await f.advance();
  assert.equal(motion(f), undefined);
  f.state.injectFrames = null;
  assert.deepEqual((await f.creator.request('revoke', lease)).result, { status: 'vacant' });
  f.step();
  assert.equal(f.state.holders.has(seatId), false);
  assert.equal(motion(f), undefined);
  await assert.rejects(resumed.request('input', sample(await snapshot(resumed), lease, 1, drive)), { code: 'revoked' });
  const renewed = await f.claim(next);
  assert.equal(renewed.generation, lease.generation + 1);
  f.state.injectFrames = delayed;
  await f.advance();
  assert.equal(motion(f), undefined);
  f.state.injectFrames = null;
  await next.request('input', sample(await snapshot(next), renewed, 0, drive));
  await f.advance();
  assert.deepEqual(motion(f), drive);
});

test('a lost native reply drains a revoked seat until the original item effect is reconciled', async t => {
  const f = await fixture(t);
  const driver = await f.join('driver');
  const next = await f.join('other');
  const lease = await f.claim(driver);
  const press = await item(driver, lease);
  f.state.loseReply = f.state.hideReceipt = true;
  const proposal = (await driver.request('action', press)).result;
  assert.equal(proposal.status, 'proposed');
  assert.deepEqual(f.state.effects, []);
  await f.advance();
  assert.deepEqual((await driver.request('action', press)).result, proposal);
  await assert.rejects(driver.request('action', { ...press, choice: 'hold' }), { code: 'conflict' });
  await assert.rejects(driver.request('action', { ...press, key: 'second' }), { code: 'pending_effect' });
  assert.deepEqual(await f.host.reconcile(f.scope, proposal.submissionId), proposal);
  assert.deepEqual((await f.creator.request('revoke', lease)).result, { status: 'draining' });
  await assert.rejects(f.offer(next), { code: 'pending_effect' });
  await assert.rejects(driver.request('action', press), { code: 'revoked' });
  await assert.rejects(f.host.acknowledge(f.scope, 'never dispatched', 'applied'), { code: 'forbidden' });
  f.state.hideReceipt = false;
  const applied = { ...proposal, status: 'applied' };
  assert.deepEqual(await f.host.reconcile(f.scope, proposal.submissionId), applied);
  assert.deepEqual(await f.host.acknowledge(f.scope, proposal.submissionId, 'applied'), applied);
  await assert.rejects(f.host.acknowledge(f.scope, proposal.submissionId, 'rejected'), { code: 'conflict' });
  const replacement = await f.claim(next);
  assert.deepEqual((await snapshot(next)).result.choices, []);
  await assert.rejects(next.request('action', { ...press, ...replacement, key: 'cannot reuse' }), { code: 'already_acted' });
  assert.deepEqual(f.state.effects, [{ ...lease, submissionId: proposal.submissionId, memberId: driver.memberId,
    chargeId: '1', decision: 'use-now', deadlineMs: null }]);
  assert.equal(f.state.attempts.length, 1);
});

test('a changed pickup is rejected by native at commit; a fresh pickup uses a fresh decision', async t => {
  const f = await fixture(t);
  const driver = await f.join('driver');
  const lease = await f.claim(driver);
  const press = await item(driver, lease);
  f.state.beforeCommit = () => { f.state.charge = '2'; f.state.decision = 'pickup-2'; };
  const original = (await driver.request('action', press)).result;
  assert.equal(original.status, 'proposed');
  await f.advance();
  assert.deepEqual(await f.host.reconcile(f.scope, original.submissionId), { ...original, status: 'rejected' });
  assert.deepEqual(f.state.effects, []);
  f.state.beforeCommit = null;
  await assert.rejects(driver.request('action', { ...press, key: 'stale pickup' }), { code: 'stale' });
  const freshPress = { ...await item(driver, lease), key: 'new pickup' };
  assert.equal(freshPress.choice, 'use-now');
  assert.notEqual(freshPress.revision, press.revision);
  const fresh = (await driver.request('action', freshPress)).result;
  await f.advance();
  assert.deepEqual(await f.host.reconcile(f.scope, fresh.submissionId), { ...fresh, status: 'applied' });
  assert.deepEqual(f.state.effects.map(({ chargeId }) => chargeId), ['2']);
});

test('an assisted kart separates steering, tactical hold and confirmed use across a handoff', async t => {
  const f = await fixture(t, { assisted: true });
  const driver = await f.join('first');
  const tactician = await f.join('second');
  const successor = await f.join('third');
  const spectator = await f.join('spectator');
  const steering = await f.claim(driver);

  // A vacant tactical seat does not return item control to the steering lease.
  const driverView = await snapshot(driver);
  assert.deepEqual(driverView.result, {
    public: { phase: 'racing', standings: liveStandings }, private: null, choices: [],
    revision: 0, deadlineMs: null, authority: steering,
  });
  const tactical = await f.claim(tactician, tacticalSeat);
  const view = await snapshot(tactician);
  const { revision, deadlineMs } = view.result;
  assert.notEqual(revision, 0);
  assert.equal(deadlineMs, 1100);
  assert.deepEqual(view.result, { ...driverView.result, private: { tactical: true },
    choices: ['use-now', 'hold'], revision, deadlineMs, authority: tactical });
  assert.deepEqual((await snapshot(driver)).result, driverView.result);
  assert.deepEqual((await snapshot(spectator)).result, { ...driverView.result, authority: null });

  const hold = { ...tactical, revision, key: 'hold', choice: 'hold' };
  await assert.rejects(driver.request('action', hold), { code: 'revoked' });
  await assert.rejects(driver.request('action', { ...hold, ...steering, choice: 'use-now' }), { code: 'stale' });
  await assert.rejects(tactician.request('action', { ...hold, choice: { useItem: '1' } }), { code: 'illegal_choice' });
  await assert.rejects(tactician.request('action', { ...hold, choice: { useItem: '1', holdItem: '1' } }), { code: 'illegal_choice' });
  await tactician.request('input', sample(view, tactical, 0, countersteer));
  await driver.request('input', sample(driverView, steering, 0, drive));
  const { result: proposed } = await tactician.request('action', hold);
  assert.equal(proposed.status, 'proposed');
  assert.deepEqual(await f.host.reconcile(f.scope, proposed.submissionId), proposed);
  await f.advance();
  assert.deepEqual(Object.keys(f.state.motion), [seatId]);
  assert.deepEqual(motion(f), drive);
  const receipt = { ...proposed, status: 'applied' };
  assert.deepEqual(await f.host.reconcile(f.scope, proposed.submissionId), receipt);
  const outcomes = async client => (await client.poll()).filter(event => event.result.name === 'outcome').map(event => event.result.value);
  assert.deepEqual(await outcomes(tactician), [receipt]);
  for (const client of [driver, successor, spectator]) assert.deepEqual(await outcomes(client), []);
  const heldOrder = { ...tactical, submissionId: proposed.submissionId, memberId: tactician.memberId,
    chargeId: '1', deadlineMs, decision: 'hold' };
  assert.deepEqual(f.state.held, [heldOrder]);
  assert.equal(f.state.charge, '1', 'an applied hold did not consume the item');
  assert.deepEqual(f.state.effects, []);

  assert.deepEqual((await f.creator.request('revoke', tactical)).result, { status: 'vacant' });
  const handoff = await f.claim(successor, tacticalSeat);
  assert.equal(handoff.generation, tactical.generation + 1);
  const handedView = (await snapshot(successor)).result;
  assert.deepEqual(handedView, { ...view.result, authority: handoff, choices: [] });
  await assert.rejects(tactician.request('action', hold), { code: 'revoked' });
  await assert.rejects(successor.request('action', hold), { code: 'revoked' });
  await assert.rejects(successor.request('action', { ...hold, ...handoff, choice: 'use-now' }), { code: 'already_acted' });

  f.state.charge = '2';
  f.state.decision = 'pickup-2';
  f.state.deadlineMs = 1200;
  const fresh = (await snapshot(successor)).result;
  assert.deepEqual(fresh.choices, ['use-now', 'hold']);
  assert.notEqual(fresh.revision, revision);
  await assert.rejects(successor.request('action', { ...hold, ...handoff }), { code: 'stale' });
  const use = { ...handoff, revision: fresh.revision, key: 'use', choice: 'use-now' };
  const { result: using } = await successor.request('action', use);
  assert.equal(using.status, 'proposed');
  assert.deepEqual(f.state.effects, []);
  await f.advance();
  assert.deepEqual(await f.host.reconcile(f.scope, using.submissionId), { ...using, status: 'applied' });
  const usedOrder = { ...handoff, submissionId: using.submissionId, memberId: successor.memberId,
    chargeId: '2', deadlineMs: 1200, decision: 'use-now' };
  assert.deepEqual(f.state.effects, [usedOrder]);
  assert.deepEqual(f.state.attempts, [heldOrder, usedOrder]);
  assert.deepEqual((await snapshot(successor)).result.choices, []);
});

test('tactical handoff does not renew the pickup cutoff, and enqueue cannot prove consumption', async t => {
  const f = await fixture(t, { assisted: true });
  const original = await f.join('first');
  const next = await f.join('next');
  const lease = await f.claim(original, tacticalSeat);
  const before = (await snapshot(original)).result;
  const stale = { ...lease, revision: before.revision, key: 'stale-lease', choice: 'use-now' };
  assert.deepEqual((await f.creator.request('revoke', lease)).result, { status: 'vacant' });
  f.state.now = before.deadlineMs - 1;
  const renewed = await f.claim(next, tacticalSeat);
  const after = (await snapshot(next)).result;
  assert.deepEqual(after, { ...before, authority: renewed });
  await assert.rejects(next.request('action', stale), { code: 'revoked' });
  const press = { ...stale, ...renewed, key: 'accepted-before-cutoff' };
  f.state.enqueueReply = 'applied'; // An enqueue return value is not a game outcome.
  const { result: proposed } = await next.request('action', press);
  assert.equal(proposed.status, 'proposed');
  assert.deepEqual(await f.host.reconcile(f.scope, proposed.submissionId), proposed);
  f.state.physicsMs = 1; // Native reaches the cutoff before Room's clock does.
  await f.advance();
  assert.deepEqual(await f.host.reconcile(f.scope, proposed.submissionId), { ...proposed, status: 'rejected' });
  assert.deepEqual(f.state.effects, []);
  assert.equal(f.state.charge, '1');

  f.state.now = after.deadlineMs;
  const expired = (await snapshot(next)).result;
  assert.deepEqual(expired, { ...after, choices: [] });
  await assert.rejects(next.request('action', { ...press, key: 'at-cutoff' }), { code: 'expired' });
  assert.equal(f.state.attempts.length, 1);

  f.state.charge = '2';
  f.state.decision = 'pickup-2';
  f.state.deadlineMs = 1200;
  f.state.blockUse = true;
  const fresh = (await snapshot(next)).result;
  const { result: attempted } = await next.request('action', { ...renewed, revision: fresh.revision,
    key: 'native-refused-use', choice: 'use-now' });
  assert.equal(attempted.status, 'proposed');
  await f.advance();
  assert.deepEqual(await f.host.reconcile(f.scope, attempted.submissionId), { ...attempted, status: 'rejected' });
  assert.equal(f.state.charge, '2');
  assert.deepEqual(f.state.effects, []);
});

test('public standings preserve grid order and native finishes, and reject a projected DNF time', async t => {
  const f = await fixture(t);
  const spectator = await f.join('spectator');
  const leading = { ...liveStandings[1], lap: 3, finishMs: 65003 };
  f.state.standings = [liveStandings[0], leading, liveStandings[2]];
  assert.deepEqual((await snapshot(spectator)).result.public, { phase: 'racing', standings: f.state.standings });
  const trailing = { ...liveStandings[2], lap: 2, place: null, dnf: true };
  const otherFinisher = { ...liveStandings[0], lap: 3, place: 2, finishMs: 93822 };
  f.state.phase = 'done';
  f.state.standings = [otherFinisher, leading, trailing];
  assert.deepEqual((await snapshot(spectator)).result, {
    public: { phase: 'done', standings: [otherFinisher, leading, trailing] },
    private: null, choices: [], revision: 0, deadlineMs: null, authority: null,
  });

  f.state.standings = [otherFinisher, leading, { ...trailing, finishMs: 96500 }];
  await assert.rejects(snapshot(spectator), { code: 'unavailable' });
  f.state.standings = [leading, otherFinisher, trailing];
  await assert.rejects(snapshot(spectator), { code: 'unavailable' });
  f.state.standings = [otherFinisher, leading, { ...trailing, x: 0.25 }];
  await assert.rejects(snapshot(spectator), { code: 'unavailable' });
});

test('resume waits for the in-flight motion cut, then new physics cannot read its old sample', async t => {
  const f = await fixture(t);
  const old = await f.join('driver');
  const lease = await f.claim(old);
  await old.request('input', sample(await snapshot(old), lease, 0, drive));
  const entered = Promise.withResolvers();
  const retire = Promise.withResolvers();
  f.state.beforeStep = () => { entered.resolve(); return retire.promise; };
  const advancing = f.advance();
  await entered.promise;
  const resumed = f.connect('driver');
  let completed = false;
  const resume = resumed.request('resume', { ...selection, memberId: old.memberId, after: old.cursor }, f.scope)
    .then(reply => { completed = true; return reply; });
  await new Promise(resolve => setImmediate(resolve));
  const crossedCut = completed;
  retire.resolve();
  await advancing;
  await resume;
  assert.equal(crossedCut, false);
  f.step();
  assert.equal(motion(f), undefined);
});

test('an ambiguous motion delivery cannot authorize a resumed connection', async t => {
  const f = await fixture(t);
  const old = await f.join('driver');
  const lease = await f.claim(old);
  await old.request('input', sample(await snapshot(old), lease, 0, drive));
  f.state.beforeStep = () => { throw new Error('motion completion lost'); };
  await assert.rejects(f.advance(), { code: 'unavailable' });
  const resumed = f.connect('driver');
  await assert.rejects(resumed.request('resume', { ...selection, memberId: old.memberId, after: old.cursor }, f.scope),
    { code: 'unavailable' });
  assert.deepEqual((await f.creator.request('revoke', lease)).result, { status: 'vacant' });
  f.step();
  assert.equal(motion(f), undefined);
});

test('an unavailable native fence retries the same Room message and clears the old seat', async t => {
  const f = await fixture(t);
  const old = await f.join('driver');
  const next = await f.join('other');
  const lease = await f.claim(old);
  await old.request('input', sample(await snapshot(old), lease, 0, drive));
  await f.advance();
  f.state.failFence = true;
  assert.deepEqual((await f.creator.request('revoke', lease)).result, { status: 'draining' });
  assert.equal(f.state.holders.get(seatId).generation, lease.generation);
  await f.advance();
  assert.equal(f.state.fences.length, 2);
  assert.equal(f.state.fences[0], f.state.fences[1]);
  assert.equal(f.state.holders.has(seatId), false);
  assert.equal(motion(f), undefined);
  assert.equal((await f.claim(next)).generation, lease.generation + 1);
});

test('a timed-out revoke retries its fence and a late reply cannot remove the new driver', async t => {
  const f = await fixture(t, { exchangeTimeoutMs: 100 });
  const old = await f.join('driver');
  const next = await f.join('replacement');
  const lease = await f.claim(old);
  const lost = Promise.withResolvers();
  f.state.holdFence = lost.promise;
  try {
    assert.deepEqual((await f.creator.request('revoke', lease)).result, { status: 'draining' });
    await f.advance();
    assert.equal(f.state.fences.length, 2);
    assert.equal(f.state.fences[1], f.state.fences[0]);
    const replacement = await f.claim(next);
    assert.equal(replacement.generation, lease.generation + 1);
    lost.resolve(true);
    await next.request('input', sample(await snapshot(next), replacement, 0, drive));
    await f.advance();
    assert.deepEqual(motion(f), drive);
  } finally {
    lost.resolve(true);
  }
});

test('a hung item reply neither commits while paused nor stalls motion, lookup or a native fence', async t => {
  const f = await fixture(t);
  const driver = await f.join('driver');
  const other = await f.join('other');
  const lease = await f.claim(driver);
  const otherLease = await f.claim(other, wing);
  const press = await item(driver, lease);
  f.state.paused = true;
  const delivery = Promise.withResolvers();
  f.state.enqueueReply = delivery.promise;
  try {
    const proposed = (await driver.request('action', press)).result;
    assert.equal(proposed.status, 'proposed');
    await f.advance();
    assert.deepEqual(f.state.effects, []);
    assert.deepEqual(await f.host.reconcile(f.scope, proposed.submissionId), proposed);

    f.state.paused = false;
    await other.request('input', sample(await snapshot(other), otherLease, 0, countersteer));
    await f.advance();
    assert.deepEqual(motion(f, wing), countersteer);
    assert.deepEqual(await f.host.reconcile(f.scope, proposed.submissionId), { ...proposed, status: 'applied' });
    assert.deepEqual((await f.creator.request('revoke', lease)).result, { status: 'vacant' });
    assert.equal(f.state.holders.has(seatId), false);
    assert.equal(f.state.attempts.length, 1);
  } finally {
    delivery.resolve();
  }
});
