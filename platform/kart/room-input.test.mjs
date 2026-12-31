import assert from 'node:assert/strict';
import { test } from 'node:test';
import { connectLocal, createRoomHost } from '@bagle/room/node';
import { bindKartRoom } from './room-input.mjs';

const project = { projectId: 'kart-fixture', buildId: 'source-only' };
const selection = { gameId: 'turbo-tots-kart', definitionVersion: 'kart-input/1' };
const seatId = 'rival';
const drive = { steer: -0.75, throttle: 0.8, brake: 0, drift: true };
const countersteer = { ...drive, steer: 1, drift: false };

async function fixture(t) {
  const time = 1000;
  const state = { staging: {}, effects: [], attempts: [], charge: '1', decision: '1', holder: null };
  const results = new Map();
  // Only the game-owned ports are substituted. No Kart movement/item rules are run in Node.
  const race = {
    binding(memberId, seat, generation, active) {
      if (seat !== seatId) return !active;
      state.holder = active ? { memberId, seat, generation } : null;
      delete state.staging[seat];
      return true;
    },
    read(seat) {
      return { phase: 'racing', chargeId: seat === seatId ? state.charge : null, decisionId: seat === seatId ? state.decision : null };
    },
    stage(_tick, frames) {
      state.staging = { ...frames };
      return true;
    },
    useItem(order) {
      state.attempts.push(order);
      state.beforeCommit?.();
      if (order.chargeId !== state.charge) {
        results.set(order.submissionId, 'rejected');
        return;
      }
      state.charge = null;
      state.effects.push(order);
      results.set(order.submissionId, 'applied');
      if (state.loseReply) throw new Error('native reply lost');
    },
    lookup(submissionId) {
      return state.hideReceipt ? 'unknown' : results.get(submissionId) ?? 'unknown';
    },
  };
  const game = bindKartRoom({ ...project, openRace: () => race });
  const exchange = game.exchange;
  game.exchange = async context => {
    const receive = await exchange({ ...context, clock: () => time + (state.transitMs ?? 0) });
    return (request, signal) => {
      if (request.op === 'advance') {
        state.lastFrames = request.data.frames;
        if (state.injectFrames) request.data.frames = state.injectFrames;
      }
      return receive(request, signal);
    };
  };
  const host = createRoomHost({ clock: () => time, games: [game] });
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
  return { host, scope, creator, connect, join, claim, offer, state, advance: () => host.advance(scope) };
}

const snapshot = client => client.request('snapshot', {});
const sample = ({ epoch, tick }, lease, frame, value) => ({ ...lease, epoch, sampleTick: tick, frame, value });
const motion = f => f.state.staging[seatId]?.value;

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
  assert.deepEqual(view.result.choices, [{ useItem: '1' }]);
  assert.deepEqual((await snapshot(spectator)).result, {
    public: { phase: 'racing' }, private: null, choices: [], revision: 0, deadlineMs: null, authority: null,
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
  assert.deepEqual(f.state.effects, []);
  f.state.transitMs = 99;
  await f.advance();
  assert.deepEqual(motion(f), countersteer);
  f.state.transitMs = 100;
  await f.advance();
  assert.equal(f.state.holder.memberId, driver.memberId);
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
  await assert.rejects(old.request('input', { ...oldFrame, frame: 8 }), { code: 'forbidden' });
  await assert.rejects(resumed.request('input', { ...oldFrame, frame: 8 }), { code: 'stale' });
  await f.advance();
  assert.equal(motion(f), undefined);
  await resumed.request('input', sample(await snapshot(resumed), lease, 0, countersteer));
  await f.advance();
  assert.deepEqual(motion(f), countersteer);
  f.state.injectFrames = delayed;
  await f.advance();
  assert.equal(motion(f), undefined);
  f.state.injectFrames = null;
  assert.deepEqual((await f.creator.request('revoke', lease)).result, { status: 'vacant' });
  assert.equal(f.state.holder, null);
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
  assert.deepEqual((await driver.request('action', press)).result, proposal);
  await assert.rejects(driver.request('action', { ...press, choice: { useItem: 'changed' } }), { code: 'conflict' });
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
  assert.deepEqual(f.state.effects.map(({ submissionId, memberId, generation, chargeId }) =>
    [submissionId, memberId, generation, chargeId]), [[proposal.submissionId, driver.memberId, lease.generation, '1']]);
  assert.equal(f.state.attempts.length, 1);
});

test('a changed pickup is rejected by native at commit; a fresh pickup uses a fresh decision', async t => {
  const f = await fixture(t);
  const driver = await f.join('driver');
  const lease = await f.claim(driver);
  const press = await item(driver, lease);
  f.state.beforeCommit = () => { f.state.charge = f.state.decision = '2'; };
  const original = (await driver.request('action', press)).result;
  assert.equal(original.status, 'proposed');
  assert.deepEqual(await f.host.reconcile(f.scope, original.submissionId), { ...original, status: 'rejected' });
  assert.deepEqual(f.state.effects, []);
  f.state.beforeCommit = null;
  await assert.rejects(driver.request('action', { ...press, key: 'stale pickup' }), { code: 'stale' });
  const freshPress = { ...await item(driver, lease), key: 'new pickup' };
  assert.deepEqual(freshPress.choice, { useItem: '2' });
  const fresh = (await driver.request('action', freshPress)).result;
  assert.deepEqual(await f.host.reconcile(f.scope, fresh.submissionId), { ...fresh, status: 'applied' });
  assert.deepEqual(f.state.effects.map(({ chargeId }) => chargeId), ['2']);
});
