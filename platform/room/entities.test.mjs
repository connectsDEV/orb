import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRoomClient, RoomError } from '@bagle/room';
import { createEntityBinding } from '@bagle/room/entities';
import { createRoomHost, listenLoopback } from '@bagle/room/node';
import { drawWagons } from './entities-consumer.mts';

const project = { projectId: 'yard-project', buildId: 'yard-build' };
const selection = { gameId: 'switchyard', definitionVersion: 'yard/1' };
const string = { type: 'string', maxLength: 64 };
const integer = { type: 'integer' };
const object = properties => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const collection = state => object({ entities: { type: 'array', items: object({ id: string, state }) } });
const choice = object({ entityId: string, track: integer });
const entry = (id, track) => ({ id, state: { track } });
const secret = (id, routingCode) => ({ id, state: { routingCode } });
const code = expected => error => error instanceof RoomError && error.code === expected;

// The switchyard owns its wagons and rules. A client can request a switch, not write a wagon.
function switchyard() {
  const wagons = new Map();
  const seats = new Map();
  const orders = new Map();
  const binding = createEntityBinding({
    controllerOf: wagon => wagon.controller,
    publicState: wagon => ({ track: wagon.track }),
    privateState: wagon => ({ routingCode: wagon.routingCode }),
  });
  const authorized = ({ seatId, generation }, memberId) =>
    seats.get(seatId)?.generation === generation && seats.get(seatId).memberId === memberId;
  const legalTrack = (wagon, track) => Math.abs(track - wagon.track) === 1 && track >= 0 && track <= 3;
  return {
    spawn(id, track, routingCode, controller) { wagons.set(id, { track, routingCode, controller }); },
    assign(id, controller) { wagons.get(id).controller = controller; },
    despawn(id) { wagons.delete(id); },
    game: {
      ...project, ...selection, maxInputAgeMs: 20,
      schemas: { public: collection(object({ track: integer })), private: collection(object({ routingCode: string })),
        choice, input: { type: 'null' }, events: {} },
      exchange: () => ({ op, data, version, scope, messageId }) => {
        let result;
        switch (op) {
          case 'membership': {
            const { change, memberId, authority } = data;
            if (change === 'claim') seats.set(authority.seatId, { ...authority, memberId });
            if (change === 'revoke') seats.delete(authority.seatId);
            result = { accepted: true };
            break;
          }
          case 'project': {
            const { authority, memberId, tick } = data;
            const viewer = authority && authorized(authority, memberId) ? authority : null;
            const choices = [];
            for (const id of wagons.keys()) {
              const wagon = binding.controlled(wagons, id, viewer);
              if (wagon) for (const track of [wagon.track - 1, wagon.track + 1]) {
                if (legalTrack(wagon, track)) choices.push({ entityId: id, track });
              }
            }
            result = { ...binding.project(wagons, viewer), choices, deadlineMs: null, decisionId: viewer ? `yard-${tick}` : null };
            break;
          }
          case 'submit': {
            orders.set(data.submissionId, { data, status: 'proposed' });
            result = { status: 'proposed' };
            break;
          }
          case 'advance': {
            for (const order of orders.values()) {
              if (order.status !== 'proposed') continue;
              const { data: { choice: { entityId, track }, memberId } } = order;
              const wagon = authorized(order.data, memberId) && binding.controlled(wagons, entityId, order.data);
              order.status = 'rejected';
              if (wagon && legalTrack(wagon, track)) {
                wagon.track = track;
                order.status = 'applied';
              }
            }
            result = { events: [] };
            break;
          }
          case 'lookup': result = { status: orders.get(data.submissionId)?.status ?? 'unknown' }; break;
          case 'checkpoint': result = { checkpointId: `yard-${data.tick}`, tick: data.tick }; break;
          default: assert.fail(`Unexpected game request: ${op}`);
        }
        return { version, scope, messageId, result };
      },
    },
  };
}

test('the game controls wagon moves and private projections across transfer, join, and reconnect', async t => {
  const yard = switchyard();
  const host = createRoomHost({ games: [yard.game], clock: () => 1000 });
  let transport;
  t.after(async () => { await transport?.close(); await host.shutdown(); });
  transport = await listenLoopback(host);
  const client = (role, principal, scope) => createRoomClient({ url: transport.url,
    token: transport.credential({ role, principal, ...project, ...(scope && { scope }) }) });
  const creator = client('host', 'creator');
  const { scope, result: created } = await creator.request('create', selection);
  assert.deepEqual(created.public.entities, []);
  const join = async principal => {
    const peer = client('participant', principal, scope);
    const { result } = await peer.request('join', { ...selection, admission: host.admit(scope, principal, 1040) }, scope);
    return { peer, projection: result.projection };
  };
  const claim = async (seatId, peer) => {
    const { result: { offerId } } = await creator.request('offer', { seatId, memberId: peer.memberId, expiresAtMs: 1040 });
    return (await peer.request('claim', { offerId })).result;
  };
  const snapshot = async peer => (await peer.request('snapshot', {})).result;
  const move = async (peer, lease, entityId, track, key) => {
    const { revision } = await snapshot(peer);
    return (await peer.request('action', { ...lease, revision, key, choice: { entityId, track } })).result;
  };
  const resolve = async order => {
    assert.equal(order.status, 'proposed');
    await host.advance(scope);
    return (await host.reconcile(scope, order.submissionId)).status;
  };

  const { peer: alice } = await join('alice');
  const { peer: bob } = await join('bob');
  const alpha = await claim('alpha-dispatch', alice);
  const beta = await claim('beta-dispatch', bob);
  await alice.request('observe', {});
  yard.spawn('wagon-a', 0, 'red-switch', alpha);
  yard.spawn('wagon-b', 1, 'green-switch', beta);
  await host.advance(scope);
  assert.deepEqual((await snapshot(alice)).private.entities, [secret('wagon-a', 'red-switch')]);
  assert.deepEqual((await snapshot(bob)).private.entities, [secret('wagon-b', 'green-switch')]);
  await assert.rejects(move(alice, alpha, 'wagon-a', 3, 'skip-track'), code('illegal_choice'));
  assert.equal(await resolve(await move(alice, alpha, 'wagon-a', 1, 'first-move')), 'applied');
  assert.equal(await resolve(await move(bob, beta, 'wagon-b', 2, 'second-move')), 'applied');
  const queued = await move(alice, alpha, 'wagon-a', 2, 'queued-before-transfer');

  yard.assign('wagon-a', beta);
  assert.equal(await resolve(queued), 'rejected');
  const transferred = (await alice.poll()).filter(({ result }) => result.name === 'projection');
  assert.equal(transferred.length, 1);
  const afterTransfer = transferred[0].result.value;
  assert.deepEqual(afterTransfer.authority, alpha, 'object transfer did not revoke the Room seat');
  assert.equal(afterTransfer.private, null);
  assert.deepEqual(afterTransfer.public.entities, [entry('wagon-a', 1), entry('wagon-b', 2)]);
  await assert.rejects(move(alice, alpha, 'wagon-a', 2, 'old-controller'), code('already_acted'));
  assert.deepEqual((await snapshot(bob)).private.entities, [secret('wagon-a', 'red-switch'), secret('wagon-b', 'green-switch')]);
  assert.equal(await resolve(await move(bob, beta, 'wagon-a', 2, 'new-controller')), 'applied');

  const { peer: watcher, projection: late } = await join('watcher');
  assert.deepEqual(late.public.entities, [entry('wagon-a', 2), entry('wagon-b', 2)]);
  assert.equal(late.private, null);
  assert.deepEqual(late.choices, []);
  await watcher.request('observe', {});
  const oldCursor = watcher.cursor;
  await watcher.disconnect();
  yard.despawn('wagon-a');
  await host.advance(scope);
  const reconnected = client('participant', 'watcher', scope);
  const { result: { projection: fresh } } = await reconnected.request('resume', {
    ...selection, memberId: watcher.memberId, after: oldCursor,
  }, scope);
  assert.deepEqual(fresh.public.entities, [entry('wagon-b', 2)]);
  assert.equal(fresh.private, null);
  assert.deepEqual(await reconnected.poll(), []);
  assert.deepEqual(await drawWagons(reconnected), new Map([['wagon-b', 2]]));
  assert.deepEqual((await snapshot(bob)).private.entities, [secret('wagon-b', 'green-switch')]);
  await assert.rejects(move(bob, beta, 'wagon-a', 3, 'despawned-target'), code('illegal_choice'));

  await creator.request('revoke', beta);
  await creator.request('revoke', alpha);
  const replacement = await claim('beta-dispatch', alice);
  assert.notEqual(replacement.generation, beta.generation);
  assert.equal((await snapshot(alice)).private, null, 'the new generation does not inherit object control');
  await assert.rejects(move(alice, replacement, 'wagon-b', 3, 'unassigned-generation'), code('already_acted'));
  yard.assign('wagon-b', replacement);
  assert.equal(await resolve(await move(alice, replacement, 'wagon-b', 3, 'game-reassigns')), 'applied');
  yard.despawn('wagon-b');
  await host.advance(scope);
  assert.deepEqual((await snapshot(reconnected)).public.entities, []);
  assert.equal((await snapshot(alice)).private, null);
});
