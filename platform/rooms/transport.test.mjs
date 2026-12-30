import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { beacon, beaconBuild, beaconDefinition } from '../room/beacon/definition.mjs';
import { createBeaconGame } from '../room/beacon/game.mjs';
import { beaconJournal, gameSchema } from '../room/beacon/game-journal.mjs';
import { permitsRequest, roomName, roomScope, socketAddress } from './address.mjs';
import { carrier, DurableRoom } from './durable-room.mjs';
import { compareAlarmSample, compareBrowserReports } from './report.mjs';

const scope = { ...beaconBuild, roomId: 'test-room' };
const startMs = 1_700_000_000_000;
const grant = { role: 'participant', principal: 'Ada', expiresAtMs: Number.MAX_SAFE_INTEGER };
const host = { context: { ...grant, role: 'host', principal: 'operator' } };
const wire = (op, data = {}, scopeAt = scope) => ({ scope: scopeAt, op, data });
const link = (identity = grant) => carrier({ grant: identity, memberId: null, epoch: 0, authority: null, lastFrame: -1 }, scope);

// Exercise real SQLite state, with an adapter for the storage call shape. This is not workerd.
function localStorage(db, fault) {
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
      let result;
      try {
        result = work();
        fault('commit');
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      // The write is durable even when the storage layer loses its acknowledgment.
      fault('acknowledgment');
      return result;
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
  let failure;
  const storage = localStorage(db, phase => {
    if (phase !== failure) return;
    failure = undefined;
    throw new Error(`Injected SQLite ${phase} failure`);
  });
  let time = startMs;
  const clock = () => time;
  const dispatched = [];
  return {
    at: offset => { time = startMs + offset; },
    failNextTransactionAt: phase => { failure = phase; },
    submissionStatus: id => db.prepare('SELECT status FROM submissions WHERE submission_id=?').get(id).status,
    failDelivery() {
      const before = db.prepare('SELECT ordinal FROM room_delivery_outbox ORDER BY ordinal').all();
      db.exec(`CREATE TEMP TRIGGER reject_delivery BEFORE INSERT ON room_delivery_outbox
        WHEN EXISTS (SELECT 1 FROM submissions WHERE status = 'applied')
        BEGIN SELECT RAISE(ABORT, 'Rejected delivery'); END;`);
      return () => {
        db.exec('DROP TRIGGER reject_delivery');
        assert.deepEqual(db.prepare('SELECT ordinal FROM room_delivery_outbox ORDER BY ordinal').all(), before);
      };
    },
    dispatched,
    adapter: (sockets = new Map()) => new DurableRoom({
      scope, storage, sockets, graceMs: 15_000, idleMs: 60_000, exchangeTimeoutMs: 1000, maxQueue: 1,
      openGame() {
        const store = beaconJournal(db, work => storage.transactionSync(work), () => {});
        const game = createBeaconGame({ scope, clock, startMs, store, label: () => 'Ada' });
        return { definition: beaconDefinition(() => request => {
          if (request.op === 'submit') dispatched.push(request.data.submissionId);
          return game.exchange(request);
        }), clock, nextWake: () => null,
          control(data, room) {
            if (data === 'effects') return game.effects();
            return data.submissionId ? room.acknowledge(data.submissionId, game.report(data.submissionId)) : room.settleClock(true);
          } };
      },
    }),
  };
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

test('hibernation retains an unclaimed offer and only the current holder receives undelivered game events', async t => {
  const { adapter, at } = harness(t);
  const room = adapter();
  await room.create(beacon);
  const ada = link(), cy = link({ ...grant, principal: 'Cy' });
  const { lease } = await claim(room, ada, await room.admit({ principal: 'Ada', expiresAtMs: startMs + 2500 }));
  const admission = await room.admit({ principal: 'Cy', expiresAtMs: startMs + 2500 });
  const { result: { memberId } } = await command(room, cy, 'join', { ...beacon, admission });
  const { result: offer } = await command(room, host, 'offer', { memberId, seatId: 'R', expiresAtMs: startMs + 2500 });
  const { result: { revision } } = await command(room, ada, 'observe');
  const { result: { submissionId } } = await command(room, ada, 'action', { ...lease, revision, choice: 'hold', key: 'once' });
  await room.fixture({ submissionId });
  await room.fixture({});
  const sockets = new Map([ada, cy].map(peer => [peer.memberId, { link: carrier(room.attachment(peer), scope), expiresAtMs: grant.expiresAtMs }]));
  at(1);
  const awake = adapter(sockets);
  await awake.start();
  const [left, right] = [sockets.get(ada.memberId).link, sockets.get(cy.memberId).link];
  const targeted = replies => replies.map(reply => reply.result).filter(event => event.name !== 'projection');
  assert.deepEqual(targeted(await awake.poll(right)), [{ name: 'offer', value: offer }]);
  assert.deepEqual(targeted(await awake.poll(left)), [
    { name: 'outcome', value: { submissionId, status: 'applied' } },
    { name: 'intentRecorded', value: { submissionId, seatId: 'L', turn: 1 } },
  ]);
  at(2);
  const recovered = new Map([left, right].map(peer =>
    [peer.memberId, { link: carrier(awake.attachment(peer), scope), expiresAtMs: grant.expiresAtMs }]));
  const wokeAgain = adapter(recovered);
  await wokeAgain.start();
  assert.deepEqual(targeted(await wokeAgain.poll(recovered.get(left.memberId).link)), []);
  assert.deepEqual(targeted(await wokeAgain.poll(recovered.get(right.memberId).link)), []);
  assert.equal((await command(wokeAgain, recovered.get(right.memberId).link, 'claim', { offerId: offer.offerId })).result.seatId, 'R');
});

test('a regenerated projection does not displace a full outbox of undelivered offers', async t => {
  const { adapter, at } = harness(t);
  const room = adapter();
  await room.create(beacon);
  const spectator = link();
  const admission = await room.admit({ principal: 'Ada', expiresAtMs: startMs + 2500 });
  const { result: { memberId } } = await command(room, spectator, 'join', { ...beacon, admission });
  await command(room, spectator, 'observe');
  const offers = [];
  for (let n = 0; n < 128; n++) {
    const { result } = await command(room, host, 'offer', { memberId, seatId: 'L', expiresAtMs: startMs + 2500 });
    offers.push(result);
  }
  const attached = carrier(room.attachment(spectator), scope);
  at(1);
  const awake = adapter(new Map([[memberId, { link: attached, expiresAtMs: grant.expiresAtMs }]]));
  await awake.start();
  const deliveries = (await awake.poll(attached)).map(reply => reply.result);
  assert.deepEqual(deliveries.filter(event => event.name === 'offer').map(event => event.value), offers);
  assert.equal(deliveries.filter(event => event.name === 'projection').length, 1);
});

test('a rolled-back poll poisons the carrier and preserves its undelivered RPC for a fresh resume', async t => {
  const { adapter, failNextTransactionAt } = harness(t);
  const room = adapter();
  await room.create(beacon);
  const ada = link();
  const { lease, memberId } = await claim(room, ada, await room.admit({ principal: 'Ada', expiresAtMs: startMs + 2500 }));
  const { result: { revision } } = await command(room, ada, 'observe');
  const { result: { submissionId } } = await command(room, ada, 'action', { ...lease, revision, choice: 'hold', key: 'once' });
  await room.fixture({ submissionId });
  await room.fixture({});
  const cursor = await command(room, ada, 'snapshot');
  failNextTransactionAt('commit');
  await assert.rejects(() => room.order(() => room.poll(ada)), { code: 'unavailable' });
  await assert.rejects(() => room.order(() => room.poll(ada)), { code: 'unavailable' });
  await assert.rejects(() => room.command(ada, wire('snapshot')), { code: 'unavailable' });

  const awake = adapter();
  await awake.start();
  const replacement = link();
  const resumed = await awake.command(replacement, wire('resume', { ...beacon, memberId,
    after: { epoch: cursor.epoch, sequence: cursor.sequence } }));
  assert.deepEqual(resumed.map(reply => reply.result).slice(0, -1), [
    { name: 'outcome', value: { submissionId, status: 'applied' } },
    { name: 'intentRecorded', value: { submissionId, seatId: 'L', turn: 1 } },
  ]);
  assert.deepEqual(resumed.at(-1).result.projection.authority, lease);
  assert.deepEqual((await awake.poll(replacement)).filter(reply => reply.result.name !== 'projection'), []);
});

for (const failure of ['insert', 'commit', 'acknowledgment']) {
test(`terminal receipt and confirmation recover together after failed ${failure} without resubmission`, async t => {
  const { adapter, failNextTransactionAt, failDelivery, dispatched, submissionStatus } = harness(t);
  const room = adapter();
  await room.create(beacon);
  const ada = link();
  const { lease, memberId } = await claim(room, ada, await room.admit({ principal: 'Ada', expiresAtMs: startMs + 2500 }));
  const { result: { revision } } = await command(room, ada, 'observe');
  const action = { ...lease, revision, choice: 'hold', key: 'terminal-rollback' };
  const { epoch, sequence, result: { submissionId } } = await command(room, ada, 'action', action);

  const verifyRollback = failure === 'insert' ? failDelivery() : failNextTransactionAt(failure);
  await assert.rejects(() => room.order(() => room.fixture({ submissionId })), { code: 'unavailable' });
  await assert.rejects(() => room.order(() => room.fixture({ submissionId })), { code: 'unavailable' });

  verifyRollback?.();
  assert.equal(submissionStatus(submissionId), failure === 'acknowledgment' ? 'applied' : 'proposed');
  const recovered = adapter();
  await recovered.start();
  const replacement = link();
  const deliveries = await recovered.command(replacement, wire('resume', { ...beacon, memberId, after: { epoch, sequence } }));
  assert.deepEqual(deliveries.map(reply => reply.result).slice(0, -1), [
    { name: 'outcome', value: { submissionId, status: 'applied' } },
    { name: 'intentRecorded', value: { submissionId, seatId: 'L', turn: 1 } },
  ]);
  assert.deepEqual(deliveries.at(-1).result.projection.authority, lease);
  assert.deepEqual((await command(recovered, replacement, 'action', action)).result, { submissionId, status: 'applied' });
  await recovered.fixture({ submissionId });
  assert.deepEqual((await recovered.poll(replacement)).filter(reply => reply.result.name !== 'projection'), []);
  assert.deepEqual(dispatched, [submissionId]);
  assert.deepEqual(await recovered.fixture('effects'), [[submissionId, `Ada:${lease.generation}`]]);
});
}

test('expiry during hibernation starts reconnect grace at the expired grant, without extending it', async t => {
  const { adapter, at } = harness(t);
  const room = adapter();
  await room.create(beacon);
  const peer = link();
  const { memberId, lease } = await claim(room, peer, await room.admit({ principal: 'Ada', expiresAtMs: startMs + 2500 }));
  const saved = room.attachment(peer);
  const expired = carrier({ ...saved, grant: { ...grant, expiresAtMs: startMs + 20_000 } }, scope, startMs + 25_000);
  at(25_000);
  const awake = adapter();
  await awake.start([expired]);
  await assert.rejects(() => awake.command(expired, wire('snapshot')), { code: 'forbidden' });
  const replacement = link();
  const resumed = await command(awake, replacement, 'resume', { ...beacon, memberId, after: null });
  assert.deepEqual(resumed.result.projection.authority, lease);

  const nextExpiry = startMs + 26_000;
  const next = carrier({ ...awake.attachment(replacement), grant: { ...grant, expiresAtMs: nextExpiry } }, scope, nextExpiry + 15_000);
  at(41_000);
  const tooLate = adapter();
  await tooLate.start([next]);
  assert.equal((await tooLate.command(link(), wire('resume', { ...beacon, memberId, after: null }))).at(-1).error, 'forbidden');
});

test('parity rejects false positives from zeroed private deliveries and omitted browser cases', () => {
  const pin = JSON.parse(readFileSync(new URL('../../docs/beacon-v2.json', import.meta.url), 'utf8'));
  const count = n => ({ rpc: n, outcomes: n });
  const valid = { ...pin, deliveries: {
    main: { Ada: count(1), Bo: count(1), Cy: count(4), Dee: count(0) },
    reverse: { Ada: count(1), Bo: count(1), Cy: count(0), Dee: count(0) },
  }, browserCases: Object.fromEntries(['main', 'reverse-first-turn', 'committed-before-revoke', 'drain-across-deadline',
    'at-deadline', 'timeout (no push)', 'timeout (L)', 'timeout (R)'].map(name => [name,
    Object.fromEntries(['Ada', 'Bo', 'Cy', 'Dee'].map(peer => [peer, { snapshots: 2, pushes: 1 }]))])) };
  compareBrowserReports(pin, valid, valid);
  const missing = structuredClone(valid);
  delete missing.browserCases['drain-across-deadline'];
  assert.throws(() => compareBrowserReports(pin, valid, missing), /browser coverage is incomplete/);
  const deeOnly = structuredClone(valid);
  for (const observed of Object.values(deeOnly.browserCases)) {
    delete observed.Ada;
    delete observed.Bo;
    delete observed.Cy;
  }
  assert.throws(() => compareBrowserReports(pin, valid, deeOnly), /browser peer coverage is incomplete/);
  const noProjection = structuredClone(valid);
  noProjection.browserCases['timeout (L)'].Ada.pushes = 0;
  assert.throws(() => compareBrowserReports(pin, valid, noProjection), /timeout \(L\)\/Ada/);
  const zeroed = structuredClone(valid);
  zeroed.deliveries.main.Cy = count(0);
  assert.throws(() => compareBrowserReports(pin, valid, zeroed), /exact recipients/);
  const leaked = structuredClone(valid);
  leaked.deliveries.reverse.Dee = count(1);
  assert.throws(() => compareBrowserReports(pin, leaked, valid), /exact recipients/);
  assert.throws(() => compareAlarmSample([{ time: 3000, board: { turn: 1, resolvedTurn: 0, position: 4, winner: null } }],
    { serverTimeMs: 0 }), /did not resolve/);
  assert.deepEqual(compareAlarmSample([{ time: 3010, board: { turn: 2, resolvedTurn: 1, position: 4, winner: null } }],
    { serverTimeMs: 0 }), { alarms: 1, lagMs: 10 });
});
