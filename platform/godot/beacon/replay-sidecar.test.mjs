import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { beacon } from '../../room/beacon/local.mjs';
import { createPlayerGateway } from '../player-gateway.mjs';
import { pairedAdmissions } from './paired-room.mjs';
import { ROOM_VERSION, id } from '../wire.mjs';
import { memoryWebSocket } from '../test-carriers.mjs';
import { openSidecarBeacon } from './replay-sidecar.mjs';
import { checkBeaconPair } from './paired-evidence.mjs';
import { replayOfflineBeaconEvidence } from './replay-evidence.mjs';

const transcript = new URL('../../../docs/beacon-v2.json', import.meta.url);

test('offline Beacon replay feeds real public replies and effects into the paired evidence checker', async t => {
  const bytes = await readFile(transcript);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), '66167819ac454f87768b5f7dc69027fb058b3e41d38606affb77d8608874ffc8');
  const pin = JSON.parse(bytes);
  const { expected, evidence } = await replayOfflineBeaconEvidence(pin);
  assert.deepEqual(checkBeaconPair(pin, expected, evidence), { kind: 'offline', target: null });

  const projectionAt = (capture, name, kind, at) => {
    const { result } = capture.clients[name].find(frame => frame.kind === kind && frame.at === at).envelope;
    return kind === 'resume' ? result.projection : result;
  };
  const adaSnapshot = evidence.clients.Ada.find(({ kind, at }) => kind === 'snapshot' && at === 3000);
  const cases = [
    ['wrong room', copy => { copy.run.scope.roomId = 'different-room'; }, /run identity/],
    ['wrong client', copy => { copy.clients.Ada.find(frame => frame.kind === 'snapshot').source = expected.sources.Cy; }, /client source/],
    ['foreign envelope', copy => { copy.clients.Ada.find(frame => frame.kind === 'snapshot').envelope.scope.roomId = 'different-room'; }, /envelope scope/],
    ['stale observation', copy => {
      const frames = copy.clients.Ada;
      frames[frames.findIndex(frame => frame.kind === 'snapshot' && frame.at === 6000)].envelope = adaSnapshot.envelope;
    }, /envelope time/],
    ['missing observation', copy => {
      copy.clients.Cy = copy.clients.Cy.filter(frame => frame.kind !== 'snapshot' || frame.at !== 6000);
    }, /missing snapshot/],
    ['stale seat result', copy => {
      copy.clients.Bo.find(frame => frame.kind === 'action' && frame.at === 3140).envelope.error = 'expired';
    }, /action result/],
    ['old carrier after resume', copy => {
      copy.clients.Cy.find(frame => frame.kind === 'resume' && frame.at === 6300).envelope.epoch =
        copy.clients.Cy.find(frame => frame.kind === 'resume' && frame.at === 3220).envelope.epoch;
    }, /stale Beacon cursor/],
    ['swapped effect', copy => { copy.committed[0][0] = copy.committed[1][0]; }, /committed effects/],
    ['missing receipt', copy => {
      copy.clients.Ada = copy.clients.Ada.filter(frame => frame.kind !== 'outcome');
    }, /applied receipts/],
    ['spectator inspection substituted for a seated inspection', copy => {
      copy.clients.Bo.find(frame => frame.kind === 'snapshot' && frame.at === 120).envelope.result =
        projectionAt(copy, 'Dee', 'snapshot', 120);
    }, /inspection seat/],
    ['incomplete draining board', copy => {
      delete projectionAt(copy, 'Bo', 'snapshot', 3120).public.R;
    }, /inspection board/],
    ['incomplete private inspection', copy => {
      delete projectionAt(copy, 'Bo', 'snapshot', 120).private.distanceToHome;
    }, /seat projection/],
    ['other seat intent on resume', copy => {
      projectionAt(copy, 'Ada', 'resume', 3230).private.intent = projectionAt(copy, 'Cy', 'snapshot', 3280).private.intent;
    }, /reconnect private intent/],
    ['earlier turn intent on resume', copy => {
      projectionAt(copy, 'Ada', 'resume', 3230).private.intent = projectionAt(copy, 'Ada', 'snapshot', 120).private.intent;
    }, /reconnect private intent/],
    ['missing own intent after resume', copy => {
      projectionAt(copy, 'Cy', 'resume', 6300).private.intent = null;
    }, /reconnect private intent/],
    ['reconnect offers a second move after commitment', copy => {
      projectionAt(copy, 'Cy', 'resume', 6300).choices = ['push', 'hold'];
    }, /reconnect choices/],
    ['inspection suppresses an available move', copy => {
      projectionAt(copy, 'Bo', 'snapshot', 120).choices = [];
    }, /inspection choices/],
    ['reconnect restores an old decision', copy => {
      projectionAt(copy, 'Cy', 'resume', 6300).revision = 1;
    }, /reconnect revision/],
    ['inspection extends a decision deadline', copy => {
      projectionAt(copy, 'Bo', 'snapshot', 120).deadlineMs++;
    }, /inspection deadline/],
    ['capture and report both omit the same applied delivery', copy => {
      copy.clients.Ada = copy.clients.Ada.filter(frame => frame.kind !== 'intentRecorded');
      copy.report.deliveries.main.Ada.rpc = 0;
    }, /directed delivery evidence/],
    ['missing delivery report', copy => { delete copy.report.deliveries; }, /delivery evidence/],
    ['spectator directed delivery', copy => { copy.report.deliveries.main.Dee.rpc = 1; }, /delivery evidence/],
    ['contradictory receipt count', copy => { copy.report.deliveries.main.Ada.outcomes = 0; }, /delivery evidence/],
    ['missing captured directed delivery', copy => {
      copy.clients.Ada = copy.clients.Ada.filter(frame => frame.kind !== 'intentRecorded');
    }, /delivery evidence/],
    ['reverse spectator delivery', copy => { copy.report.deliveries.reverse.Dee.rpc = 1; }, /delivery evidence/],
  ];
  for (const [name, alter, error] of cases) await t.test(name, () => {
    const copy = structuredClone(evidence);
    alter(copy);
    assert.throws(() => checkBeaconPair(pin, expected, copy), error);
  });

  await t.test('offline wire data cannot stand in for visible packaged clients', () => {
    const copy = structuredClone(evidence);
    const sha256 = 'a'.repeat(64);
    const proposedRun = {
      ...expected, kind: 'paired', revision: 'b'.repeat(40), target: 'windows-x64',
      godot: { principal: 'Cy', editorVersion: '4.8', editorSha256: sha256, addonSha256: sha256, exportSha256: sha256 },
      browser: { principal: 'Ada', runtimeSha256: sha256, artifactSha256: sha256 },
      authority: { engineSha256: sha256, artifactSha256: sha256 },
    };
    copy.run = proposedRun;
    assert.throws(() => checkBeaconPair(pin, proposedRun, copy), /visible sample is missing or hidden/);
    const first = copy.clients.Ada.find(frame => frame.kind === 'snapshot');
    first.surface = { visibility: 'hidden', board: pin.initial, authority: first.envelope.result.authority };
    assert.throws(() => checkBeaconPair(pin, proposedRun, copy), /visible sample is missing or hidden/);
    first.surface.visibility = 'foreground';
    first.surface.board = { ...pin.initial, position: 5 };
    assert.throws(() => checkBeaconPair(pin, proposedRun, copy), /visible sample differs/);
    copy.run = { ...proposedRun, target: 'web' };
    assert.throws(() => checkBeaconPair(pin, proposedRun, copy), /run identity/);
    copy.run = { ...proposedRun, godot: { ...proposedRun.godot, exportSha256: 'c'.repeat(64) } };
    assert.throws(() => checkBeaconPair(pin, proposedRun, copy), /run identity/);
  });
});

async function createdRoom(t, withholdOutcomeResponses, wrapExchange) {
  const directory = await mkdtemp(join(tmpdir(), 'orbit-godot-beacon-'));
  const startMs = 1_700_000_000_000;
  let now = startMs;
  const room = await openSidecarBeacon({ directory, startMs, clock: () => now, withholdOutcomeResponses, wrapExchange });
  t.after(async () => { await room.stop(); await rm(directory, { recursive: true, force: true }); });
  const { scope } = await room.create();
  return { room, scope, startMs, async nextTurn() { now += 3000; await room.advance(scope); } };
}

async function seatedRoom(t, { withholdOutcomeResponses, principal = 'Ada' } = {}) {
  const { room, scope, startMs, nextTurn } = await createdRoom(t, withholdOutcomeResponses);
  const events = [];
  const client = room.connect(principal, delivery => events.push(delivery.result));
  const admission = room.admit(scope, principal, startMs + 1000);
  const { result: { memberId } } = await client.request('join', { ...beacon, admission }, scope);
  room.label(memberId, principal);
  const { result: { offerId } } = await room.operator.request('offer', { seatId: 'R', memberId, expiresAtMs: startMs + 1000 });
  await client.request('claim', { offerId });
  await client.request('observe', {});
  return { room, client, events, scope, nextTurn };
}

test('normal authority play delivers an applied receipt and reopens choices without a scripted acknowledgment', { timeout: 5000 }, async t => {
  const { room, client, events, scope, nextTurn } = await seatedRoom(t);
  await assert.rejects(room.acknowledge(scope, 'unknown-submission'), { code: 'pending_effect' });
  assert.deepEqual(await room.effects(scope), []);
  const { result: view } = await client.request('snapshot', {});
  const input = { ...view.authority, revision: view.revision, key: 'first-choice', choice: 'push' };
  const { result: pending } = await client.request('action', input);
  assert.equal(pending.status, 'proposed');
  await nextTurn();
  const { result: next } = await client.request('snapshot', {});
  assert.equal(next.public.position, 5);
  assert.deepEqual(next.choices, ['push', 'hold']);
  await client.poll();
  assert.deepEqual(events.filter(event => event.name === 'outcome'), [
    { name: 'outcome', value: { status: 'applied', submissionId: pending.submissionId } },
  ]);
  assert.deepEqual((await client.request('action', input)).result, { ...pending, status: 'applied' });
  assert.deepEqual(await room.effects(scope), [[pending.submissionId, 'Ada:1']]);
});

test('an interruption after proposal cannot commit the explicitly withheld intent on acknowledgment', async t => {
  const { room, client, scope } = await seatedRoom(t, { withholdOutcomeResponses: true });
  const { result: view } = await client.request('snapshot', {});
  const { result: pending } = await client.request('action', { ...view.authority, revision: view.revision, key: 'withheld', choice: 'push' });
  assert.equal(pending.status, 'proposed');
  room.interruptAuthority();
  await assert.rejects(room.acknowledge(scope, pending.submissionId), { code: 'unavailable' });
  assert.deepEqual(await room.effects(scope), []);
});

async function authenticatedPlayer(t, gateway) {
  const Socket = memoryWebSocket(gateway.accept);
  const player = new Socket('wss://player.invalid/room');
  t.after(() => player.close());
  await once(player, 'open');
  const authentication = once(player, 'message');
  player.send(JSON.stringify({ op: 'authenticate', token: 'fixture-player' }));
  const [authenticated] = await authentication;
  assert.deepEqual(JSON.parse(authenticated.data), { op: 'authenticated' });
  return player;
}

test('the paired gateway keeps a single admission through refused and interrupted joins', { timeout: 5000 }, async t => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const registered = Promise.withResolvers();
  const { room, scope, startMs } = await createdRoom(t, false, exchange => async (request, signal) => {
    if (request.op === 'membership' && request.data.change === 'join') {
      entered.resolve();
      await release.promise;
    }
    return exchange(request, signal);
  });
  const participants = pairedAdmissions(name => room.admit(scope, name, startMs + 1000));
  const { admission } = participants.invitation('Dee');
  async function join(data, version = ROOM_VERSION) {
    const gateway = room.connect('Dee', undefined, ({ url, token }) => createPlayerGateway({
      url, scope, authorize: () => token,
      beginJoin(_connection, request) {
        return participants.beginJoin('Dee', request, registered.resolve);
      },
    }));
    const player = await authenticatedPlayer(t, gateway);
    const closed = once(player, 'close');
    const reply = once(player, 'message');
    player.send(JSON.stringify({ id: 'join', request: { version, scope, op: 'join', data } }));
    return { player, closed, reply };
  }
  try {
    for (const [version, definitionVersion, code] of [
      ['bagle/room/v1', beacon.definitionVersion, 'unsupported_version'],
      [ROOM_VERSION, 'wrong', 'unsupported_game'],
    ]) {
      const rejected = await join({ ...beacon, admission, definitionVersion }, version);
      const [event] = await rejected.reply;
      const response = JSON.parse(event.data);
      const { messageId } = response.messages[0];
      assert.ok(id(messageId));
      assert.deepEqual(response, {
        id: 'join', messages: [{
          version: ROOM_VERSION, messageId, tick: 0, serverTimeMs: startMs,
          ...(code === 'unsupported_game' ? { scope } : {}), error: code,
        }],
      });
      rejected.player.close();
      await rejected.closed;
      assert.equal(participants.invitation('Dee').admission, admission);
    }
    for (const data of [{ ...beacon, admission: 'wrong' }, { ...beacon, admission, extra: true }]) {
      await (await join(data)).closed;
      assert.equal(participants.invitation('Dee').admission, admission);
    }
    const { player, closed } = await join({ ...beacon, admission });
    await entered.promise;
    player.close();
    await closed;
    assert.throws(() => participants.invitation('Dee'), { code: 'unavailable' });
    release.resolve();
    const memberId = await registered.promise;
    assert.deepEqual(participants.invitation('Dee'), { memberId, admission: null });
    const replacement = room.connect('Dee');
    const resumed = await replacement.request('resume', { ...beacon, memberId, after: null }, scope);
    assert.equal(resumed.result.memberId, memberId);
    const offer = await room.operator.request('offer', { seatId: 'R', memberId, expiresAtMs: startMs + 1000 });
    const claim = await replacement.request('claim', { offerId: offer.result.offerId });
    assert.deepEqual(claim.result, { seatId: 'R', generation: 1 });
  } finally { release.resolve(); }
});
test('the player gateway resumes the same seated member without a delivery cursor', { timeout: 5000 }, async t => {
  const { room, client, scope } = await seatedRoom(t, { principal: 'Dee' });
  const { memberId } = client;
  const previous = await client.request('snapshot', {});
  assert.equal(previous.result.authority?.seatId, 'R');
  await client.disconnect();

  const replacement = room.connect('Dee');
  const resumed = await replacement.request('resume', { ...beacon, memberId, after: null }, scope);
  assert.equal(resumed.result.memberId, memberId);
  assert(resumed.epoch > previous.epoch);
  assert.deepEqual(resumed.result.projection.authority, previous.result.authority);
  assert.deepEqual((await replacement.request('snapshot', {})).result.authority, previous.result.authority);
});

test('paired observations omit admission material and cannot rewrite the peer reply', { timeout: 5000 }, async t => {
  const { room, scope, startMs } = await createdRoom(t);
  const seen = [];
  const gateway = room.connect('Ada', undefined, ({ url, token }) => createPlayerGateway({
    url, scope, authorize: () => token,
    capture(_lifetime, request, messages) {
      seen.push({ request, messages });
      messages.length = 0;
    },
  }));
  const player = await authenticatedPlayer(t, gateway);
  const admission = room.admit(scope, 'Ada', startMs + 1000);
  const joined = once(player, 'message');
  player.send(JSON.stringify({ id: 'admit', request: {
    op: 'join', version: ROOM_VERSION, scope, data: { ...beacon, admission },
  } }));
  const reply = JSON.parse((await joined)[0].data);
  assert.ok(id(reply.messages[0].result.memberId));
  assert.deepEqual(seen, [{ request: { version: ROOM_VERSION, op: 'join', scope, data: beacon }, messages: [] }]);
});
test('gateway interruption closes an authenticated player socket with code 4000', { timeout: 5000 }, async t => {
  const { room, scope } = await createdRoom(t);
  const gateway = room.connect('Dee', undefined, ({ url, token }) => createPlayerGateway({
    url, scope, authorize: handle => handle === 'fixture-player' ? token : null,
  }));
  const player = await authenticatedPlayer(t, gateway);
  const closed = once(player, 'close');
  gateway.interrupt();
  const [close] = await closed;
  assert.equal(close.code, 4000);
});

test('a released carrier cannot acknowledge fresh input after resume, and interruption closes the player route', async t => {
  const { room, scope, startMs } = await createdRoom(t);
  const first = room.connect('Dee');
  const admission = room.admit(scope, 'Dee', startMs + 1000);
  const { result: { memberId } } = await first.request('join', { ...beacon, admission }, scope);
  room.label(memberId, 'Dee');
  const { result: { offerId } } = await room.operator.request('offer', { seatId: 'R', memberId, expiresAtMs: startMs + 1000 });
  const { result: authority } = await first.request('claim', { offerId });
  const view = await first.request('observe', {});
  const input = { ...authority, epoch: view.epoch, sampleTick: view.tick, frame: 0, value: null };
  assert.deepEqual((await first.request('input', input)).result, {});
  const cursor = first.cursor;
  await first.disconnect();

  const second = room.connect('Dee');
  const resumed = await second.request('resume', { ...beacon, memberId, after: cursor }, scope);
  assert.deepEqual(resumed.result.projection.authority, authority);
  assert(resumed.epoch > view.epoch);
  await assert.rejects(second.request('input', { ...input, frame: 1 }), { code: 'stale' });
  assert.deepEqual((await second.request('input', { ...input, sampleTick: resumed.tick, epoch: resumed.epoch })).result, {});
  assert.deepEqual(await room.effects(scope), []);
  room.interruptAuthority();
  await assert.rejects(second.request('snapshot', {}), { code: 'unavailable' });
  const third = room.connect('Dee');
  await assert.rejects(third.request('resume', { ...beacon, memberId, after: null }, scope), { code: 'unavailable' });
});
