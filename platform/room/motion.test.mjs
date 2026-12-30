import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRoomClient, RoomError } from '@bagle/room';
import { createMotionTrack } from '@bagle/room/motion';
import { createRoomHost, listenLoopback } from '@bagle/room/node';

const project = { projectId: 'depot-project', buildId: 'depot-build' };
const selection = { gameId: 'courier-depot', definitionVersion: 'depot/1' };
const integer = { type: 'integer' };
const object = properties => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const axes = object({ x: integer, z: integer });
const pickup = { itemId: 'crate' };
const code = expected => error => error instanceof RoomError && error.code === expected;

function depot() {
  let controller = null;
  let position = { x: 0, z: 0 };
  let segment = 0;
  let crates = 0;
  const orders = new Map();
  const owns = ({ seatId, generation, memberId }) => controller && controller.seatId === seatId &&
    controller.generation === generation && (memberId === undefined || controller.memberId === memberId);
  const inReach = () => position.x === 7 && position.z === 0 && crates === 0;
  return {
    teleport(next) { position = next; segment++; },
    game: {
      ...project, ...selection, maxInputAgeMs: 100,
      schemas: {
        public: object({ drone: object({ segment: integer, state: axes }), crates: integer }),
        private: { type: 'null' },
        choice: object({ itemId: { type: 'string', maxLength: 16 } }),
        input: axes, events: {},
      },
      exchange: () => ({ op, data, version, scope, messageId }) => {
        let result;
        switch (op) {
          case 'membership': {
            const { change, authority, memberId } = data;
            if (change === 'claim') { controller = { ...authority, memberId }; segment++; }
            if (change === 'revoke') { controller = null; segment++; }
            result = { accepted: true };
            break;
          }
          case 'project': {
            const permitted = data.authority && owns({ ...data.authority, memberId: data.memberId });
            result = { public: { drone: { segment, state: position }, crates }, private: null, deadlineMs: null,
              choices: permitted && inReach() ? [pickup] : [], decisionId: permitted ? 'depot-crate' : null };
            break;
          }
          case 'submit':
            orders.set(data.submissionId, { data, status: 'proposed' });
            result = { status: 'proposed' };
            break;
          case 'advance': {
            for (const frame of data.frames) {
              if (owns(frame) && frame.expiresAtMs > data.serverTimeMs) {
                const { x, z } = frame.value;
                position = { x: position.x + x, z: position.z + z };
              }
            }
            for (const order of orders.values()) {
              if (order.status !== 'proposed') continue;
              const allowed = owns(order.data) && inReach() && order.data.choice.itemId === pickup.itemId;
              if (allowed) crates++;
              order.status = allowed ? 'applied' : 'rejected';
            }
            result = { events: [] };
            break;
          }
          case 'lookup': result = { status: orders.get(data.submissionId)?.status ?? 'unknown' }; break;
          case 'checkpoint': result = { checkpointId: `depot-${data.tick}`, tick: data.tick }; break;
          case 'restore': result = { restored: false }; break;
          default: assert.fail(`Unexpected game request: ${op}`);
        }
        return { version, scope, messageId, result };
      },
    },
  };
}

test('latest room input moves a drone, remote motion converges across discontinuities, and pickup happens once', async t => {
  const depotGame = depot();
  let now = 1000;
  const host = createRoomHost({ games: [depotGame.game], clock: () => now });
  let transport;
  t.after(async () => { await transport?.close(); await host.shutdown(); });
  transport = await listenLoopback(host);
  const client = (role, principal, scope) => createRoomClient({ url: transport.url,
    token: transport.credential({ role, principal, ...project, ...(scope && { scope }) }) });
  const creator = client('host', 'creator');
  const { scope } = await creator.request('create', selection);
  const join = async principal => {
    const peer = client('participant', principal, scope);
    await peer.request('join', { ...selection, admission: host.admit(scope, principal, 1200) }, scope);
    return peer;
  };
  const claim = async peer => {
    const { result: { offerId } } = await creator.request('offer', {
      seatId: 'courier', memberId: peer.memberId, expiresAtMs: 1200,
    });
    return (await peer.request('claim', { offerId })).result;
  };
  const resume = async (principal, previous) => {
    const peer = client('participant', principal, scope);
    const reply = await peer.request('resume', { ...selection, memberId: previous.memberId, after: previous.cursor }, scope);
    return { peer, reply };
  };
  const step = async time => { now = time; await host.advance(scope); };
  const snapshot = peer => peer.request('snapshot', {});
  const input = ({ epoch, tick }, lease, frame, x, z = 0) => ({ ...lease, epoch, sampleTick: tick, frame, value: { x, z } });
  const remote = createMotionTrack((from, to, alpha) => ({ x: from.x + (to.x - from.x) * alpha, z: from.z + (to.z - from.z) * alpha }));
  const push = (reply, projection) => remote.push(reply, projection.public.drone);
  const poll = async peer => {
    const delivery = (await peer.poll()).find(({ result }) => result.name === 'projection');
    assert.ok(delivery, 'the observer received a public projection');
    return delivery;
  };
  const receive = delivery => push(delivery, delivery.result.value);
  const first = await join('first');
  const second = await join('second');
  const observer = await join('observer');
  const lease = await claim(first);
  const baseline = await observer.request('observe', {});
  assert.equal(push(baseline, baseline.result), true);
  assert.deepEqual(remote.sample(1000), { x: 0, z: 0 });

  const anchor = await snapshot(first);
  await first.request('input', input(anchor, lease, 0, 2));
  const newest = input(anchor, lease, 2, 7);
  await first.request('input', newest);
  await assert.rejects(first.request('input', input(anchor, lease, 1, 20)), code('stale'));
  await assert.rejects(first.request('input', newest), code('stale'));
  const stop = input(anchor, lease, 3, 0);
  await assert.rejects(first.request('input', { ...stop, value: { ...stop.value, pickup: true } }), code('illegal_choice'));
  await step(1010);
  const arrived = await poll(observer);
  assert.equal(arrived.result.value.public.crates, 0, 'arriving at the pickup did not collect it');
  assert.equal(receive(arrived), true);
  assert.deepEqual(remote.sample(1005), { x: 3.5, z: 0 });
  assert.deepEqual(remote.sample(2000), { x: 7, z: 0 });

  await first.request('input', stop);
  const { result: { revision } } = await snapshot(first);
  const order = { ...lease, revision, choice: pickup, key: 'collect-crate' };
  const { result: proposed } = await first.request('action', order);
  assert.equal(proposed.status, 'proposed');
  assert.deepEqual((await first.request('action', order)).result, proposed);
  await step(1020);
  const applied = { submissionId: proposed.submissionId, status: 'applied' };
  assert.deepEqual(await host.reconcile(scope, proposed.submissionId), applied);
  assert.deepEqual((await first.request('action', order)).result, applied);
  await assert.rejects(first.request('action', { ...order, choice: { itemId: 'another' } }), code('conflict'));
  await assert.rejects(first.request('action', { ...order, key: 'collect-again' }), code('already_acted'));
  const collected = await poll(observer);
  assert.equal(collected.result.value.public.crates, 1);
  receive(collected);

  const nextAnchor = await snapshot(first);
  await first.request('input', input(nextAnchor, lease, 4, 3));
  await step(1030);
  const delayed = await poll(observer);
  await step(1040); // No poll: this projection is superseded before it reaches the observer.
  await first.request('input', input(nextAnchor, lease, 5, -2));
  await step(1050);
  const latest = await poll(observer);
  assert.equal(receive(latest), true);
  assert.equal(receive(delayed), false);
  assert.deepEqual(remote.sample(1035), { x: 9, z: 0 });
  assert.deepEqual(remote.sample(2000), { x: 11, z: 0 });

  await first.request('input', input(nextAnchor, lease, 6, 0));
  depotGame.teleport({ x: 100, z: 20 });
  await step(1060); // The observer also misses the first frame at the teleport destination.
  await first.request('input', input(nextAnchor, lease, 7, 4));
  await step(1070);
  assert.equal(receive(await poll(observer)), true);
  assert.equal(receive(latest), false);
  assert.deepEqual(remote.sample(1035), { x: 104, z: 20 });

  await creator.request('revoke', lease);
  const handoff = await claim(second);
  await assert.rejects(first.request('input', input(nextAnchor, lease, 8, 40)), code('revoked'));
  const secondAnchor = await snapshot(second);
  const secondFrame = input(secondAnchor, handoff, 0, -5, 2);
  await second.request('input', secondFrame);
  await step(1080);
  const transferred = await poll(observer);
  assert.equal(receive(transferred), true);
  assert.deepEqual(remote.sample(1075), { x: 99, z: 22 });

  await observer.disconnect();
  await step(1090);
  await second.disconnect();
  await step(1100);
  const { peer: reconnected, reply: resumed } = await resume('observer', observer);
  assert.equal(push(resumed, resumed.result.projection), true);
  assert.equal(receive(transferred), false);
  assert.deepEqual(remote.sample(1080), { x: 94, z: 24 });
  assert.equal(resumed.result.projection.public.crates, 1);

  const { peer: driver, reply: resumedDriver } = await resume('second', second);
  await assert.rejects(driver.request('input', { ...secondFrame, frame: 1, sampleTick: resumedDriver.tick }), code('stale'));
  await driver.request('input', input(resumedDriver, handoff, 0, 2));
  await step(1110);
  assert.equal(receive(await poll(reconnected)), true);
  assert.deepEqual(remote.sample(1105), { x: 95, z: 24 });
  assert.deepEqual(remote.sample(2000), { x: 96, z: 24 });
  const truth = (await snapshot(reconnected)).result.public;
  assert.deepEqual(truth.drone.state, { x: 96, z: 24 });
  assert.equal(truth.crates, 1);
});
