import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { beacon, beaconBuild, beaconDefinition } from '../room/beacon/definition.mjs';
import { createBeaconGame } from '../room/beacon/game.mjs';
import { beaconJournal, gameSchema } from '../room/beacon/game-journal.mjs';
import { permitsRequest, roomName, roomScope, socketAddress } from './address.mjs';
import { carrier, DurableRoom } from './durable-room.mjs';

const scope = { ...beaconBuild, roomId: 'test-room' };
const startMs = 1_700_000_000_000;
const grant = { role: 'participant', principal: 'Ada', expiresAtMs: Number.MAX_SAFE_INTEGER };
const host = { context: { ...grant, role: 'host', principal: 'operator' } };
const wire = (op, data = {}, scopeAt = scope) => ({ scope: scopeAt, op, data });
const link = (identity = grant) => carrier({ grant: identity, memberId: null, epoch: 0, authority: null, lastFrame: -1 }, scope);

// Exercise real SQLite state, with an adapter for the storage call shape. This is not workerd.
function localStorage(db) {
  return {
    sql: { exec: (statement, ...params) => {
      if (!params.length && /CREATE TABLE IF NOT EXISTS/.test(statement)) {
        db.exec(statement);
        return;
      }
      const query = db.prepare(statement);
      if (query.columns().length === 0) {
        query.run(...params);
        return;
      }
      const rows = query.iterate(...params);
      rows.toArray = () => [...rows];
      return rows;
    } },
    transactionSync(work) {
      db.exec('BEGIN IMMEDIATE');
      try { const result = work(); db.exec('COMMIT'); return result; }
      catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    async getAlarm() { return db.prepare('SELECT deadline FROM local_alarm').get()?.deadline ?? null; },
    async setAlarm(deadline) { db.prepare('INSERT INTO local_alarm VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET deadline = excluded.deadline').run(deadline); },
    async deleteAlarm() { db.exec('DELETE FROM local_alarm'); },
  };
}

function harness(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`${gameSchema} CREATE TABLE local_alarm (id INTEGER PRIMARY KEY, deadline INTEGER NOT NULL) STRICT;`);
  const storage = localStorage(db);
  let time = startMs;
  const clock = () => time;
  return { at: offset => { time = startMs + offset; }, adapter: (sockets = new Map()) => new DurableRoom({
    scope, storage, sockets, graceMs: 15_000, idleMs: 60_000, exchangeTimeoutMs: 1000, maxQueue: 1,
    openGame() {
      const store = beaconJournal(db, work => storage.transactionSync(work), () => {});
      const game = createBeaconGame({ scope, clock, startMs, store, label: () => 'Ada' });
      return { definition: beaconDefinition(() => request => game.exchange(request)), clock, nextWake: () => null,
        control: ({ submissionId }, room) => room.acknowledge(submissionId, game.report(submissionId)) };
    },
  }) };
}

async function command(room, connection, op, data) {
  const response = (await room.command(connection, wire(op, data))).at(-1);
  assert.ifError(response.error);
  return response;
}

async function claim(room, participant, admission) {
  const { result: { memberId } } = await command(room, participant, 'join', { ...beacon, admission });
  const { result: { offerId } } = await command(room, host, 'offer', { memberId, seatId: 'L', expiresAtMs: startMs + 3000 });
  const { result } = await command(room, participant, 'claim', { offerId });
  return { memberId, lease: result };
}

test('room paths do not alias and remote peers require an explicitly bound HTTPS origin', () => {
  const a = { projectId: 'a-b', buildId: 'c', roomId: 'd' };
  const b = { projectId: 'a', buildId: 'b-c', roomId: 'd' };
  assert.notEqual(roomName(a), roomName(b));
  assert.deepEqual(roomScope(roomName(a)), a);
  const unicode = { ...a, projectId: '游戏:/a' };
  assert.deepEqual(roomScope(roomName(unicode)), unicode);
  assert.equal(roomScope(`${roomName(a)}=`), null);
  const request = (url, origin) => new Request(url, { headers: origin === undefined ? {} : { Origin: origin } });
  const policy = { mode: 'bound', serverOrigin: 'https://rooms.example', browserOrigins: ['https://play.example'] };
  assert(permitsRequest(request('https://rooms.example/', 'https://play.example'), policy));
  assert(!permitsRequest(request('https://rooms.example/', 'https://play.example.evil'), policy));
  assert(!permitsRequest(request('https://other.example/', 'https://play.example'), policy));
  assert(!permitsRequest(request('http://rooms.example/', 'https://play.example'), policy));
  assert(!permitsRequest(request('http://127.0.0.1:8000/', 'null'), { mode: 'loopback' }));
  assert(!permitsRequest(request('http://0.0.0.0:8000/'), { mode: 'loopback' }));
  assert(permitsRequest(request('http://127.0.0.1:8000/'), { mode: 'loopback' }));
  assert.equal(socketAddress(`http://127.0.0.1:8000/parties/room/${roomName(a)}`, 'loopback').protocol, 'ws');
  assert.equal(socketAddress(`https://rooms.example/parties/room/${roomName(a)}`, 'bound').protocol, 'wss');
  assert.throws(() => socketAddress(`http://127.0.0.1:8000/parties/room/${roomName(a)}`, 'bound'));
});

test('SQLite recovery retains the live seat and receipt, not old input authority', async t => {
  const { adapter, at } = harness(t);
  const first = adapter();
  await first.create(beacon);
  const admission = await first.admit({ principal: grant.principal, expiresAtMs: startMs + 2500 });
  const room = adapter();
  await room.start();
  const ada = link();
  const { lease, memberId } = await claim(room, ada, admission);
  const joinedAgain = await room.command(link(), wire('join', { ...beacon, admission }));
  assert.equal(joinedAgain.at(-1).error, 'forbidden');
  const snapshot = await command(room, ada, 'snapshot');
  const choice = { ...lease, revision: snapshot.result.revision, choice: 'push', key: 'first' };
  const { result: { submissionId } } = await command(room, ada, 'action', choice);
  await room.fixture({ submissionId });
  const input = { ...lease, epoch: snapshot.epoch, sampleTick: snapshot.tick, frame: 9, value: null };
  await command(room, ada, 'input', input);
  const saved = room.attachment(ada);
  const original = carrier(saved, scope);
  const wrongScope = carrier(saved, { ...scope, roomId: 'other-room' });
  const wrongPrincipal = carrier({ ...saved, grant: { ...grant, principal: 'Bo' } }, scope);
  at(1);
  const awake = adapter(new Map([['ada', original], ['wrong-scope', wrongScope], ['wrong-principal', wrongPrincipal]]
    .map(([id, link]) => [id, { link, expiresAtMs: link.context.expiresAtMs }])));
  await awake.start();
  await assert.rejects(() => awake.command(wrongScope, wire('snapshot')), { code: 'forbidden' });
  await assert.rejects(() => awake.command(wrongPrincipal, wire('snapshot')), { code: 'forbidden' });
  const restored = await command(awake, original, 'snapshot');
  assert.equal(restored.epoch, snapshot.epoch);
  assert.equal(restored.result.private.intent.submissionId, submissionId);
  assert.deepEqual((await command(awake, original, 'action', choice)).result, { submissionId, status: 'applied' });
  assert.equal((await awake.command(original, wire('input', { ...input, sampleTick: restored.tick }))).at(-1).error, 'stale');
  const successor = link();
  await command(awake, successor, 'resume', { ...beacon, memberId, after: { epoch: restored.epoch, sequence: restored.sequence } });
  await assert.rejects(() => awake.command(original, wire('snapshot')), { code: 'forbidden' });
  assert.equal((await awake.command(successor, wire('input', { ...input, frame: 100 }))).at(-1).error, 'stale');
});

test('an overloaded carrier does not dispatch its queued request', async t => {
  const { adapter } = harness(t);
  const room = adapter();
  await room.create(beacon);
  const admission = await room.admit({ principal: grant.principal, expiresAtMs: startMs + 2500 });
  const ada = link();
  const { lease } = await claim(room, ada, admission);
  const snapshot = await command(room, ada, 'snapshot');
  const choice = { ...lease, revision: snapshot.result.revision, choice: 'hold', key: 'one' };
  const first = room.order(() => command(room, ada, 'action', choice));
  await assert.rejects(() => room.order(() => command(room, ada, 'action', { ...choice, key: 'excess' })), { code: 'unavailable' });
  const { result: { submissionId } } = await first;
  await room.fixture({ submissionId });
  assert.deepEqual((await command(room, ada, 'action', choice)).result, { submissionId, status: 'applied' });
  assert.equal((await room.command(ada, wire('action', { ...choice, key: 'excess' }))).at(-1).error, 'already_acted');
});
