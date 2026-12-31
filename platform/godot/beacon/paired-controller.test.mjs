import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { beacon } from '../../room/beacon/definition.mjs';
import { ROOM_VERSION } from '../../room/protocol.mjs';
import { runPairedBeacon } from './paired-controller.mjs';
import { openPairedRoom } from './paired-room.mjs';

async function journal(t) {
  const directory = await mkdtemp(join(tmpdir(), 'beacon-paired-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

function referencePort(room, name, sample) {
  let client, after;
  const events = [];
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
        client = room.connectReference(name, event => events.push(event));
        data = { ...beacon, ...(op === 'join' ? { admission: access.admission } : { memberId: access.memberId, after }) };
      }
      if (op === 'poll') {
        await client.poll();
        return { events: events.splice(0) };
      }
      // Exercise opaque wire keys distinct from the fixture aliases.
      if (op === 'action' && !replay) data = { ...data, key: `public-${name}-${data.key}` };
      const request = op === 'action' ? { version: ROOM_VERSION, op, scope, data } : undefined;
      let envelope;
      try { envelope = await client.request(op, data); }
      catch (error) { if (!error.reply) throw error; envelope = error.reply; }
      return { request, envelope, events: events.splice(0) };
    },
  };
}

test('controlled public members reproduce pending rejection, fencing, recovery and the pinned finish', { timeout: 8000 }, async t => {
  const pin = JSON.parse(await readFile(new URL('../../../docs/beacon-v2.json', import.meta.url), 'utf8'));
  const room = await openPairedRoom({ directory: await journal(t), profile: 'controlled' });
  try {
    const checkpoints = [];
    const names = ['Ada', 'Bo', 'Cy', 'Dee'];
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
  } finally { await room.stop(); }
});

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
