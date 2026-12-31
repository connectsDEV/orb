import assert from 'node:assert/strict';
import { test } from 'node:test';
import { connectLocal, createRoomHost } from '@bagle/room/node';
import { bindKartRoom } from './room-input.mjs';

const project = { projectId: 'kart-handoff', buildId: 'fixture-only' };
const selection = { gameId: 'turbo-tots-kart', definitionVersion: 'kart-input/2' };
const standings = [
  { slot: 0, lap: 1, x: 300, y: -200, z: 900, place: 2, finishMs: null, dnf: false },
  { slot: 1, lap: 1, x: -140, y: 0, z: 360, place: 3, finishMs: null, dnf: false },
  { slot: 2, lap: 1, x: 81, y: 240, z: -320, place: 1, finishMs: null, dnf: false },
];
const left = { steer: -1, throttle: 0.75, brake: 0, drift: true };
const right = { steer: 1, throttle: 0.5, brake: 0, drift: false };
const trimLeft = { steer: -0.5, throttle: 0, brake: 0.25, drift: false };
const trimRight = { steer: 0.5, throttle: 1, brake: 0, drift: true };

function gamePort() {
  const holders = new Map();
  const charges = new Map([['rival', 'rival-pickup'], ['wing', 'wing-pickup']]);
  const decisions = new Map([['rival', 'rival-decision'], ['wing', 'wing-decision']]);
  const outcomes = new Map();
  const orders = [];
  const effects = [];
  const steeringTotals = { rival: 0, wing: 0 };
  let consumedOrders = 0;
  let observed;
  return {
    orders, effects, observed: () => observed,
    port: {
      binding(memberId, seatId, generation, active) {
        const holder = holders.get(seatId);
        if (active) {
          if (!charges.has(seatId) || holder) return false;
          holders.set(seatId, { memberId, generation });
        } else {
          if (holder?.memberId !== memberId || holder.generation !== generation) return false;
          holders.delete(seatId);
        }
        return true;
      },
      read(seatId) {
        return { phase: 'racing', standings, chargeId: charges.get(seatId) ?? null, decisionId: decisions.get(seatId) ?? null,
          tactical: false, deadlineMs: null };
      },
      advance(tick, frames) {
        // Test counters only, not kart positions or a model of physics. Keep the received frames
        // visible even if a frame could not contribute, so fixture fencing cannot hide a leak.
        for (const [seatId, frame] of Object.entries(frames)) {
          if (frame.generation === holders.get(seatId)?.generation) steeringTotals[seatId] += frame.value.steer;
        }
        observed = { tick, frames, steeringTotals: { ...steeringTotals } };
        while (consumedOrders < orders.length) {
          const order = orders[consumedOrders++];
          const { seatId, memberId, generation, chargeId, submissionId } = order;
          const holder = holders.get(seatId);
          if (holder?.memberId === memberId && holder.generation === generation && charges.get(seatId) === chargeId &&
              order.decision === 'use-now' && order.deadlineMs === null) {
            charges.set(seatId, null);
            effects.push({ tick, ...order });
            outcomes.set(submissionId, 'applied');
          } else {
            outcomes.set(submissionId, 'rejected');
          }
        }
        return true;
      },
      enqueueItem(order) { orders.push(order); },
      lookup(submissionId) { return outcomes.get(submissionId) ?? 'unknown'; },
    },
  };
}

const snapshot = client => client.request('snapshot', {});
const revoked = request => assert.rejects(request, { code: 'revoked' });

async function sendFrame(client, lease, frame, value) {
  const { epoch, tick } = await snapshot(client);
  const packet = { ...lease, epoch, sampleTick: tick, frame, value };
  await client.request('input', packet);
  return packet;
}

function projection(authority, revision = 0, choices = []) {
  return { public: { phase: 'racing', standings }, private: null, choices, revision, deadlineMs: null, authority };
}

test('two kart seats share one Room through an item commit, takeover and handback', async t => {
  const fixture = gamePort();
  const opened = [];
  const game = bindKartRoom({ ...project, openRace(scope) {
    opened.push(scope);
    return fixture.port;
  } });
  let now = 1000;
  const host = createRoomHost({ clock: () => now, games: [game] });
  t.after(() => host.shutdown());
  const creator = connectLocal(host, { ...project, role: 'host', principal: 'race-owner' });
  const { scope, tick: startTick } = await creator.request('create', selection);
  async function join(principal) {
    const client = connectLocal(host, { ...project, role: 'participant', principal, scope });
    await client.request('join', { ...selection, admission: host.admit(scope, principal, 2000) }, scope);
    return client;
  }
  const original = await join('original');
  const wing = await join('wing');
  const next = await join('replacement');
  const spectator = await join('spectator');
  async function claim(client, seatId) {
    const { result: offer } = await creator.request('offer', { seatId, memberId: client.memberId, expiresAtMs: 2000 });
    const batch = (await client.poll()).map(event => event.result);
    assert.deepEqual(batch, [{ name: 'offer', value: offer }]);
    return (await client.request('claim', { offerId: offer.offerId })).result;
  }
  const originalLease = await claim(original, 'rival');
  const wingLease = await claim(wing, 'wing');
  await original.request('observe', {});
  const { result: { revision, choices } } = await snapshot(original);
  assert.deepEqual(choices, [{ useItem: 'rival-pickup' }]);
  const { result: { revision: wingRevision } } = await snapshot(wing);
  const wingView = projection(wingLease, wingRevision, [{ useItem: 'wing-pickup' }]);
  const unrelated = new Map([[wing, wingView], [spectator, projection(null)], [next, projection(null)]]);
  for (const [client, expected] of unrelated) {
    assert.deepEqual((await client.request('observe', {})).result, expected);
  }
  async function unrelatedViews() {
    for (const [client, expected] of unrelated) {
      assert.deepEqual(await client.poll(), [], 'no private push to another participant');
      assert.deepEqual((await snapshot(client)).result, expected);
    }
  }
  async function advance(step, expectedFrames, steeringTotals) {
    now += 10;
    await host.advance(scope);
    const observed = fixture.observed();
    assert.equal(observed.tick, startTick + step);
    const frames = Object.fromEntries(Object.entries(observed.frames).map(([seatId, { generation, epoch, value }]) =>
      [seatId, { generation, epoch, value }]));
    assert.deepEqual(frames, Object.fromEntries(expectedFrames.map(({ seatId, generation, epoch, value }) =>
      [seatId, { generation, epoch, value }])));
    assert.deepEqual(observed.steeringTotals, steeringTotals);
    await unrelatedViews();
  }

  const firstFrame = await sendFrame(original, originalLease, 0, left);
  const wingFrame = await sendFrame(wing, wingLease, 0, right);
  const press = { ...originalLease, revision, key: 'one-press', choice: choices[0] };
  for (const client of [spectator, wing, next]) {
    await revoked(client.request('input', firstFrame));
    await revoked(client.request('action', press));
  }
  await advance(1, [firstFrame, wingFrame], { rival: -1, wing: 1 });

  const secondFrame = await sendFrame(original, originalLease, 1, trimRight);
  const wingSecond = await sendFrame(wing, wingLease, 1, trimLeft);
  await assert.rejects(original.request('input', firstFrame), { code: 'stale' });
  const { result: proposed } = await original.request('action', press);
  assert.equal(proposed.status, 'proposed');
  assert.deepEqual((await original.request('action', press)).result, proposed);
  assert.deepEqual(fixture.effects, [], 'enqueue is not a commit');
  await unrelatedViews();
  await advance(2, [secondFrame, wingSecond], { rival: -0.5, wing: 0.5 });
  const receipt = { submissionId: proposed.submissionId, status: 'applied' };
  assert.deepEqual(await host.reconcile(scope, receipt.submissionId), receipt);
  assert.deepEqual(await host.reconcile(scope, receipt.submissionId), receipt);
  assert.deepEqual((await original.request('action', press)).result, receipt);
  const received = [];
  async function pollOriginal() {
    received.push(...(await original.poll()).filter(event => event.result.name === 'outcome').map(event => event.result.value));
  }
  await pollOriginal();
  assert.deepEqual(received, [receipt]);
  assert.deepEqual((await snapshot(original)).result, projection(originalLease, revision));
  await unrelatedViews();

  async function expectProjection(client, view) {
    assert.deepEqual((await client.poll()).map(event => event.result), [{ name: 'projection', value: view }]);
    assert.deepEqual((await snapshot(client)).result, view);
  }
  const queued = await sendFrame(original, originalLease, 2, left);
  assert.deepEqual((await creator.request('revoke', originalLease)).result, { status: 'vacant' });
  await expectProjection(original, projection(null));
  unrelated.set(original, projection(null));
  await revoked(original.request('input', { ...queued, frame: 3 }));
  await revoked(original.request('action', press));
  await advance(3, [await sendFrame(wing, wingLease, 2, right)], { rival: -0.5, wing: 1.5 });

  async function checkTransfer(client, lease) {
    await revoked(client.request('input', queued));
    await revoked(client.request('action', press));
    await assert.rejects(client.request('action', { ...press, ...lease }), { code: 'already_acted' });
  }
  unrelated.delete(next);
  const takeover = await claim(next, 'rival');
  assert(takeover.generation > originalLease.generation);
  await expectProjection(next, projection(takeover, revision));
  await checkTransfer(next, takeover);
  const takeoverFrame = await sendFrame(next, takeover, 0, right);
  await advance(4, [takeoverFrame, await sendFrame(wing, wingLease, 3, trimLeft)], { rival: 0.5, wing: 1 });
  assert.deepEqual(await next.poll(), [], 'the replacement cannot receive the original holder’s receipt');

  assert.deepEqual((await creator.request('revoke', takeover)).result, { status: 'vacant' });
  await expectProjection(next, projection(null));
  unrelated.set(next, projection(null));
  await advance(5, [await sendFrame(wing, wingLease, 4, right)], { rival: 0.5, wing: 2 });
  unrelated.delete(original);
  const handback = await claim(original, 'rival');
  assert(handback.generation > takeover.generation);
  await expectProjection(original, projection(handback, revision));
  await checkTransfer(original, handback);
  await revoked(next.request('input', { ...takeoverFrame, frame: 1 }));
  assert.deepEqual((await snapshot(next)).result, projection(null));
  await advance(6, [await sendFrame(original, handback, 0, trimLeft), await sendFrame(wing, wingLease, 5, trimLeft)],
    { rival: 0, wing: 1.5 });
  const final = await snapshot(original);
  assert.deepEqual(final.scope, scope);
  assert.equal(final.tick, startTick + 6);
  assert.deepEqual(final.result, projection(handback, revision));
  const order = { ...originalLease, memberId: original.memberId, chargeId: 'rival-pickup', submissionId: receipt.submissionId,
    decision: 'use-now', deadlineMs: null };
  assert.deepEqual(fixture.orders, [order]);
  assert.deepEqual(fixture.effects, [{ tick: startTick + 2, ...order }]);
  await pollOriginal();
  assert.deepEqual(received, [receipt]);
  assert.deepEqual(opened, [scope]);
});
