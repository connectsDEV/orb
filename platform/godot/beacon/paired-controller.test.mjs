import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { beacon } from '../../room/beacon/definition.mjs';
import { ROOM_VERSION } from '../../room/protocol.mjs';
import { projectionOf, runPairedBeacon } from './paired-controller.mjs';
import { openPairedRoom } from './paired-room.mjs';

async function journal(t) {
  const directory = await mkdtemp(join(tmpdir(), 'beacon-paired-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

const transcript = new URL('../../../docs/beacon-v2.json', import.meta.url);
const names = ['Ada', 'Bo', 'Cy', 'Dee'];
const readPin = async () => JSON.parse(await readFile(transcript, 'utf8'));

function referencePort(room, name, sample, surfaceSample) {
  let client, after, joined, projection;
  const frames = [];
  const capture = (kind, envelope) => {
    frames.push({ kind, envelope });
    if (kind === 'join') joined = envelope.messageId;
    const view = projectionOf({ kind, envelope });
    if (view) projection = { messageId: envelope.messageId, view };
  };
  return {
    target: 'reference', source: `node-${name}`,
    async exchange(step) {
      const { op, access, scope, replay } = step;
      let { data } = step;
      await sample?.(step);
      if (op === 'interrupt' || op === 'disconnect') {
        after = client.cursor;
        if (op === 'disconnect') await client.disconnect();
        client = undefined;
        return {};
      }
      if (op === 'join' || op === 'resume') {
        client = room.connectReference(name, event => capture(event.result.name, event));
        data = { ...beacon, ...(op === 'join' ? { admission: access.admission } : { memberId: access.memberId, after }) };
      }
      if (op === 'poll' || op === 'sample') {
        await client.poll();
        if (op === 'poll') return { frames: frames.splice(0) };
        const { resolvedTurn, ...board } = projection.view.public;
        const surface = { messageId: projection.messageId, visibility: 'foreground', board, authority: projection.view.authority };
        surfaceSample?.(surface, step, joined);
        return { frames: frames.splice(0), surface };
      }
      // The two members' first actions may legally use the same opaque key.
      if (op === 'action' && !replay) data = { ...data, key: ['l1', 'r1'].includes(data.key) ? 'common-key' : `public-${data.key}` };
      const request = op === 'action' ? { version: ROOM_VERSION, op, scope, data } : undefined;
      let envelope;
      try { envelope = await client.request(op, data); }
      catch (error) { if (!error.reply) throw error; envelope = error.reply; }
      capture(op, envelope);
      return { request, replyId: envelope.messageId, frames: frames.splice(0) };
    },
  };
}

test('controlled public members reproduce pending rejection, fencing, recovery and the pinned finish', { timeout: 8000 }, async t => {
  const pin = await readPin();
  const room = await openPairedRoom({ directory: await journal(t), profile: 'controlled' });
  try {
    const checkpoints = [];
    const ports = Object.fromEntries(names.map(name => [name, referencePort(room, name, async ({ at, op }) => {
      if ((name === 'Bo' && at === 3140 && op === 'action') || (name === 'Cy' && at === 3250 && op === 'action')) {
        checkpoints.push([at, await room.committedCount()]);
      }
    })]));
    const observed = await runPairedBeacon(pin, room, ports);
    assert.deepEqual(observed.steps, pin.steps);
    assert.deepEqual(observed.effects, pin.effects);
    assert.deepEqual(checkpoints, [[3140, 2], [3250, 3]]);
    assert.deepEqual(observed.deliveries, {
      Ada: { rpc: 1, outcomes: 1 }, Bo: { rpc: 1, outcomes: 1 }, Cy: { rpc: 4, outcomes: 4 }, Dee: { rpc: 0, outcomes: 0 },
    });
    const { clients } = observed;
    const at = (name, time, kind) => clients[name].find(frame => frame.at === time && frame.kind === kind);
    const rejected = at('Bo', 3100, 'action').envelope.result.submissionId;
    assert(!observed.committed.some(([submissionId]) => submissionId === rejected));
    assert.equal(at('Bo', 3140, 'action').envelope.error, 'revoked');
    assert.equal(at('Bo', 3210, 'resume').envelope.result.projection.private, null);
    const before = at('Cy', 3180, 'action').envelope;
    const after = at('Cy', 3250, 'action').envelope;
    assert(after.epoch > before.epoch);
    assert.deepEqual(after.result, before.result);
    assert.equal(at('Cy', 3280, 'snapshot').envelope.result.private.intent.status, 'applied');
    assert.equal(at('Ada', 3280, 'snapshot').envelope.result.private.intent, null);
    assert.equal(at('Dee', 15000, 'snapshot').envelope.result.public.winner, 'R');
    assert.deepEqual(Object.values(observed.targets), names.map(() => 'reference'));
    assert.deepEqual(observed.wire.Cy.filter(({ kind }) => kind === 'offer').map(({ envelope }) =>
      envelope.result.value.expiresAtMs - room.startMs), [6000]);
    assert.deepEqual(observed.wire.Ada.filter(({ kind }) => kind === 'offer').map(({ envelope }) =>
      envelope.result.value.expiresAtMs - room.startMs), [3000]);
  } finally { await room.stop(); }
});

test('streamed observation handshake retains the original projection and refuses hidden or superseded samples', { timeout: 10000 }, async t => {
  const pin = await readPin();
  for (const [label, corrupt, refusal] of [
    ['static foreground', undefined, undefined],
    ['hidden', surface => { surface.visibility = 'hidden'; }, /missing foreground/],
    ['superseded', (surface, joined) => { surface.messageId = joined; }, /stale or superseded/],
  ]) {
    await t.test(label, async sub => {
      const room = await openPairedRoom({ directory: await journal(sub), profile: 'controlled' });
      try {
        // Real Room transport and projection events. This tests the adapter contract,
        // not rendering: only the UI sample itself is represented by the test adapter.
        const routed = { ...room, invite: name => room.invite(name, 'reference') };
        const ports = Object.fromEntries(names.map(name => [name, referencePort(room, name, undefined, (surface, { at }, joined) => {
          if (at === 120) corrupt?.(surface, joined);
        })]));
        ports.Dee.target = 'web';
        if (refusal) {
          await assert.rejects(runPairedBeacon(pin, routed, ports), refusal);
          return;
        }
        const observed = await runPairedBeacon(pin, routed, ports);
        const sample = observed.observations.Dee.find(({ at, kind }) => at === 120 && kind === 'inspect');
        const frame = observed.wire.Dee.find(({ envelope }) => envelope.messageId === sample.messageId);
        assert.equal(frame.kind, 'projection');
        assert.equal(frame.source, sample.source);
        assert(frame.at < sample.at);
        assert.equal(frame.envelope.serverTimeMs, room.startMs + frame.at);
        assert.equal(sample.surface.visibility, 'foreground');
        assert(!observed.clients.Dee.some(({ kind }) => kind === 'snapshot'), 'no snapshot was requested for the streamed view');
        assert(!observed.wire.Dee.some(({ kind }) => kind === 'snapshot'), 'no snapshot reply was synthesized for the streamed view');
      } finally { await room.stop(); }
    });
  }
});

test('a malformed public action capture cannot become trace evidence', { timeout: 5000 }, async t => {
  const pin = await readPin();
  const room = await openPairedRoom({ directory: await journal(t), profile: 'controlled' });
  try {
    const ports = Object.fromEntries(names.map(name => [name, referencePort(room, name)]));
    const { exchange } = ports.Ada;
    ports.Ada.exchange = async step => {
      const captured = await exchange(step);
      return step.op === 'action' ? { ...captured, request: { ...captured.request, version: 'bagle/room/v1' } } : captured;
    };
    await assert.rejects(runPairedBeacon(pin, room, ports), { code: 'unsupported_version' });
    assert.equal(await room.committedCount(), 0);
  } finally { await room.stop(); }
});

for (const [label, change, expected] of [
  ['private field in a terminal outcome', frame => { frame.result.value.private = true; }, /invalid captured outcome/],
  ['an outcome stamped before acknowledgement', frame => { frame.serverTimeMs -= 10; }, /event before an applied outcome|invalid participant clock sample/],
]) {
  test(`paired evidence refuses ${label}`, { timeout: 5000 }, async t => {
    const room = await openPairedRoom({ directory: await journal(t), profile: 'controlled' });
    try {
      const ports = Object.fromEntries(names.map(name => [name, referencePort(room, name)]));
      const { exchange } = ports.Ada;
      ports.Ada.exchange = async step => {
        const batch = await exchange(step);
        const receipt = batch.frames?.find(frame => frame.kind === 'outcome');
        if (receipt) change(receipt.envelope);
        return batch;
      };
      await assert.rejects(runPairedBeacon(await readPin(), room, ports), expected);
    } finally { await room.stop(); }
  });
}

test('a seated projection cannot replace an intermediate spectator observation', { timeout: 5000 }, async t => {
  const room = await openPairedRoom({ directory: await journal(t), profile: 'controlled' });
  try {
    const ports = Object.fromEntries(names.map(name => [name, referencePort(room, name)]));
    const { exchange } = ports.Dee;
    ports.Dee.exchange = async step => {
      const capture = await exchange(step);
      if (step.op === 'observe') {
        const observe = capture.frames.find(frame => frame.kind === 'observe');
        observe.envelope.result = {
          public: { turn: 1, resolvedTurn: 0, position: 4, L: 'Ada:1', R: 'Bo:1', winner: null },
          authority: { seatId: 'L', generation: 1 }, private: { distanceToHome: 4, intent: null },
          choices: ['push', 'hold'], revision: 1, deadlineMs: room.startMs + 3000,
        };
      }
      return capture;
    };
    await assert.rejects(runPairedBeacon(await readPin(), room, ports), /projection does not belong to this recipient/);
  } finally { await room.stop(); }
});

for (const leaked of [{ revision: 1 }, { deadlineMs: 1_700_000_003_000 }]) {
  test(`spectator wire rejects a seat-only ${Object.keys(leaked)[0]}`, { timeout: 5000 }, async t => {
    const room = await openPairedRoom({ directory: await journal(t), profile: 'controlled' });
    try {
      const ports = Object.fromEntries(names.map(name => [name, referencePort(room, name)]));
      const { exchange } = ports.Dee;
      ports.Dee.exchange = async step => {
        const capture = await exchange(step);
        if (step.op === 'join') {
          const join = capture.frames.find(frame => frame.kind === 'join');
          Object.assign(join.envelope.result.projection, leaked);
        }
        return capture;
      };
      await assert.rejects(runPairedBeacon(await readPin(), room, ports), /invalid participant projection/);
    } finally { await room.stop(); }
  });
}

test('the default profile commits without operator acknowledgement', { timeout: 5000 }, async t => {
  const room = await openPairedRoom({ directory: await journal(t) });
  try {
    const { admission } = await room.invite('Ada', 'reference');
    const client = room.connectReference('Ada');
    await client.request('join', { ...beacon, admission });
    const { result: { offerId } } = await room.offer('Ada', 'L');
    const { result: authority } = await client.request('claim', { offerId });
    const { result: { revision } } = await client.request('snapshot', {});
    await room.advanceTo(100);
    await client.request('action', { ...authority, revision, key: 'automatic-test', choice: 'push' });
    assert.equal(await room.committedCount(), 1);
    await room.advanceTo(3000);
    const { result: { public: board } } = await client.request('snapshot', {});
    assert.deepEqual([board.resolvedTurn, board.position], [1, 3]);
  } finally { await room.stop(); }
});

test('an externally paired room is refused before invoking a supplied authority factory', async t => {
  const directory = await journal(t);
  const gameFactory = () => assert.fail('unauthorized game factory invoked');
  const options = { directory, profile: 'controlled', gameFactory };
  await assert.rejects(openPairedRoom(options), { code: 'forbidden' });
  await assert.rejects(openPairedRoom({ ...options, authorizeOperation: () => false }), { code: 'forbidden' });
});
