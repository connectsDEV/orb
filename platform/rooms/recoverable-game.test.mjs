import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gameDefinition } from '../room/definition.mjs';
import { ROOM_VERSION } from '../room/protocol.mjs';
import { carrier, DurableRoom } from './durable-room.mjs';
import { openConditionalGame, openConditionalRoom, openRecoverableGame } from './recoverable-game.mjs';

// Raw git show bytes at a14caed0036ccab4b1c30dba3a113e847153fd9d:.agents/context/bellwake/build-b/.
const hashes = {
  'server.mjs': 'b6c7fa9906821fe6945a12e5327072b4828983c766a6320ee8555ec84dabc497',
  'rules.mjs': '1471cb13ddd9a37ce45072b6acc8c1da4134be23ef3e51ff0154424fc5f1c79e',
};
const archive = process.env.BAGLE_BELLWAKE_B_DIR;
const optIn = { skip: !archive && 'Set BAGLE_BELLWAKE_B_DIR to the approved byte-identical Build B archive directory' };
const scope = { projectId: 'bellwake', buildId: 'bellwake-2', roomId: 'recovery' };
const selection = { gameId: 'bellwake', definitionVersion: '2' };
const startMs = 1_700_000_000_000;
const grant = principal => ({ role: 'participant', principal, expiresAtMs: Number.MAX_SAFE_INTEGER });
const host = { context: { ...grant('operator'), role: 'host' } };
const peer = principal => carrier({ grant: grant(principal), memberId: null, epoch: 0, authority: null, lastFrame: -1 }, scope);
const wire = (op, data = {}) => ({ scope, op, data });
const request = (op, messageId, data, at = scope) => ({ version: ROOM_VERSION, scope: at, op, messageId, data });

async function archivedDefinition() {
  // Only copy verified buffers into a fresh, private temporary directory. Neither
  // module can be replaced between verification and import using the supplied path.
  assert.ok(archive, 'BAGLE_BELLWAKE_B_DIR is required');
  const verified = Object.entries(hashes).map(([file, digest]) => {
    const bytes = readFileSync(join(archive, file));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), digest, `${file} is not the pinned git blob`);
    return [file, bytes];
  });
  const directory = mkdtempSync(join(tmpdir(), 'orbit-verified-bellwake-'));
  try {
    for (const [file, bytes] of verified) writeFileSync(join(directory, file), bytes, { flag: 'wx' });
    const { definition } = await import(pathToFileURL(join(directory, 'server.mjs')).href);
    return definition;
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

// The transport-test storage shape, on a real SQLite file. This is not workerd.
function localStorage(db, fault = () => {}) {
  let stage;
  return {
    sql: { exec(statement, ...parameters) {
      if (!parameters.length && /CREATE TABLE IF NOT EXISTS/.test(statement)) return db.exec(statement);
      if (statement.startsWith('INSERT INTO recoverable_game_log')) stage = 'game-append';
      if (statement.startsWith('UPDATE recoverable_game_log SET reply')) stage = 'game-reply';
      const query = db.prepare(statement);
      if (!query.columns().length) return query.run(...parameters);
      const rows = query.iterate(...parameters);
      rows.toArray = () => [...rows];
      return rows;
    } },
    transactionSync(work) {
      stage = undefined;
      db.exec('BEGIN IMMEDIATE');
      let result;
      try {
        result = work();
        fault(stage, 'commit');
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      fault(stage, 'acknowledgment');
      return result;
    },
    async getAlarm() { return db.prepare('SELECT deadline FROM local_alarm').get()?.deadline ?? null; },
    writeAlarmSync(deadline) {
      stage = 'alarm-write';
      if (deadline === null) db.exec('DELETE FROM local_alarm');
      else db.prepare('INSERT OR REPLACE INTO local_alarm VALUES (1, ?)').run(deadline);
    },
  };
}

function instrument(definition, calls) {
  return { ...definition, exchange(context) {
    const dispatch = definition.exchange(context);
    return request => {
      calls.push(request);
      return dispatch(request);
    };
  } };
}

const artifactStamp = definition => JSON.stringify([gameDefinition(definition).stamp, ...Object.values(hashes)]);
const submits = calls => calls.filter(({ op }) => op === 'submit').map(({ data }) => data.submissionId);

function harness(db, definition, calls, fault) {
  db.exec('CREATE TABLE IF NOT EXISTS local_alarm (id INTEGER PRIMARY KEY, deadline INTEGER NOT NULL) STRICT;');
  const storage = localStorage(db, fault);
  return new DurableRoom({ scope, storage, sockets: new Map(), graceMs: 15_000, idleMs: 60_000,
    exchangeTimeoutMs: 1000, maxQueue: 1,
    openGame() {
      return { ...openRecoverableGame({ definition: instrument(definition, calls), scope,
        stamp: artifactStamp(definition), storage }), clock: () => startMs,
        control: (_, room) => room.checkpoint() };
    },
  });
}

async function command(room, link, op, data) {
  const response = (await room.command(link, wire(op, data))).at(-1);
  assert.ifError(response.error);
  return response;
}

async function claim(room, principal, seatId) {
  const link = peer(principal);
  const admission = await room.admit({ principal, expiresAtMs: startMs + 2500 });
  const { result: { memberId } } = await command(room, link, 'join', { ...selection, admission });
  const { result: { offerId } } = await command(room, host, 'offer', { memberId, seatId, expiresAtMs: startMs + 2500 });
  const { result: lease } = await command(room, link, 'claim', { offerId });
  return { link, lease };
}

async function nextAction(room, { link, lease }, key) {
  const { result: projection } = await command(room, link, 'observe');
  assert.ok(projection.choices.length);
  return { ...lease, revision: projection.revision, choice: projection.choices[0], key };
}

async function resume(room, saved) {
  const link = peer(saved.grant.principal);
  const deliveries = await room.command(link, wire('resume', { ...selection, memberId: saved.memberId, after: null }));
  const response = deliveries.at(-1);
  assert.ifError(response.error);
  assert.ok(response.epoch > saved.epoch);
  assert.deepEqual(response.result.projection.authority, saved.authority);
  const outcomes = deliveries.map(({ result }) => result).filter(result => result.name === 'outcome').map(({ value }) => value);
  return { link, outcomes, board: response.result.projection.public };
}

async function recover({ path, peers, actions, submissionIds, before, acknowledgedBoard, checkpoint, committed }) {
  const definition = await archivedDefinition();
  const db = new DatabaseSync(path);
  try {
    const calls = [];
    const room = harness(db, definition, calls);
    await room.start();
    assert.deepEqual(calls.find(({ op }) => op === 'restore').data, checkpoint);
    // Only committed local commands are materialized by replay, in journal order.
    const replayed = committed ? submissionIds : submissionIds.slice(0, 1);
    assert.deepEqual(submits(calls), replayed);
    let recoveredBoard;
    for (const [index, saved] of peers.entries()) {
      const old = carrier(saved, scope);
      assert.equal((await room.command(old, wire('snapshot'))).at(-1).error, 'forbidden');
      const { link, outcomes, board } = await resume(room, saved);
      const outcome = { submissionId: submissionIds[index], status: replayed.includes(submissionIds[index]) ? 'applied' : 'proposed' };
      if (recoveredBoard) assert.deepEqual(board, recoveredBoard);
      if (!committed) assert.deepEqual(board, before);
      else {
        const destination = actions[1].choice.destination;
        assert.equal(board.turns, before.turns + 1);
        assert.deepEqual(board.ships, [before.ships[0], destination]);
        assert.equal(board.chart[destination], before.chart[before.ships[1]]);
        if (acknowledgedBoard) assert.deepEqual(board, acknowledgedBoard);
      }
      recoveredBoard = board;
      assert.deepEqual(outcomes, outcome.status === 'applied' ? [outcome] : []);
      for (let repetition = 0; repetition < 2; repetition++) {
        assert.deepEqual((await command(room, link, 'action', actions[index])).result, outcome);
        assert.deepEqual((await command(room, link, 'snapshot')).result.public, board);
      }
      assert.ok((await room.poll(link)).every(({ result }) => result.name !== 'outcome'));
      if (outcome.status === 'proposed') {
        assert.equal((await room.command(link, wire('action', { ...actions[index], key: 'different-key' }))).at(-1).error,
          'pending_effect');
      }
      await command(room, host, 'revoke', saved.authority);
      assert.equal((await room.command(link, wire('action', actions[index]))).at(-1).error, 'revoked');
    }
    assert.deepEqual(submits(calls), replayed);
    assert.equal(db.prepare('SELECT count(*) AS total FROM submissions').get().total, 2);
  } finally { db.close(); }
}

// One shared object with linearizable CAS and independently injectable failed or
// lost acknowledgments. It is neither a bucket implementation nor a lease service.
function conditionalObject() {
  let object = null;
  let version = 0;
  return {
    get writes() { return version; },
    handle(fault = () => {}) {
      return {
        async read() { await fault('read'); return object; },
        async readVersion() { await fault('read'); return object?.version ?? null; },
        async compareAndSwap(expected, value) {
          await fault('before');
          if (expected !== (object?.version ?? null)) return null;
          const committed = object = Object.freeze({ version: String(++version), value });
          await fault('after');
          return committed.version;
        },
      };
    },
  };
}

function conditionalGames(definition) {
  const object = conditionalObject();
  return {
    object,
    open: (fault, calls = [], overrides = {}) => openConditionalGame({
      definition: instrument(definition, calls), scope, stamp: artifactStamp(definition), storage: object.handle(fault),
      ...overrides,
    }),
  };
}

const amber = { seatId: 'amber', generation: 1 };
const amberMember = 'amber-member';
const projection = request('project', 'projection', { memberId: amberMember, authority: amber, tick: 0, serverTimeMs: startMs });
const statusOf = submissionId => request('lookup', 'lookup', { submissionId });

function pauseWrite(phase) {
  const entered = Promise.withResolvers();
  const blocked = Promise.withResolvers();
  let armed = false;
  return {
    arm() { armed = true; },
    entered: entered.promise,
    release: blocked.resolve,
    async onWrite(point) {
      if (armed && point === phase) {
        entered.resolve();
        await blocked.promise;
      }
    },
  };
}

function failWrite(phase) {
  let armed = false;
  return {
    arm() { armed = true; },
    clear() { armed = false; },
    onWrite(point) { if (armed && point === phase) throw new Error(`storage failure ${phase} commit`); },
  };
}

async function conditionalMove(game) {
  const dispatch = game.definition.exchange({ scope });
  assert.deepEqual((await dispatch(request('membership', 'join', { memberId: amberMember, change: 'join', authority: null }))).result,
    { accepted: true });
  assert.deepEqual((await dispatch(request('membership', 'claim', { memberId: amberMember, change: 'claim', authority: amber }))).result,
    { accepted: true });
  const { result: { choices, decisionId } } = await dispatch(projection);
  assert.equal(choices[0].kind, 'sail');
  return request('submit', 'submit', { ...amber, memberId: amberMember, submissionId: 'first-sail',
    revision: 1, decisionId, deadlineMs: null, choice: choices[0] });
}

async function conditionalRooms(t) {
  const definition = await archivedDefinition();
  const directory = mkdtempSync(join(tmpdir(), 'orbit-conditional-room-'));
  const path = join(directory, 'object.sqlite');
  const databases = [];
  t.after(() => {
    for (const db of databases) db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const database = () => {
    const db = new DatabaseSync(path);
    databases.push(db);
    return db;
  };
  const observer = database();
  observer.exec('CREATE TABLE object (id INTEGER PRIMARY KEY, version INTEGER NOT NULL, value TEXT NOT NULL) STRICT');
  let time = startMs;
  return {
    advance(ms) { time += ms; },
    writes: () => observer.prepare('SELECT version FROM object').get()?.version ?? 0,
    async open(fault = () => {}) {
      const db = database();
      const room = await openConditionalRoom({ definition, scope, stamp: artifactStamp(definition), clock: () => time,
        storage: {
          async read() {
            await fault('read');
            const row = db.prepare('SELECT version, value FROM object WHERE id = 1').get();
            return row ? { ...row, version: String(row.version) } : null;
          },
          async readVersion() {
            await fault('read');
            const row = db.prepare('SELECT version FROM object WHERE id = 1').get();
            return row ? String(row.version) : null;
          },
          async compareAndSwap(expected, value) {
            await fault('before');
            const row = expected === null
              ? db.prepare('INSERT INTO object VALUES (1, 1, ?) ON CONFLICT DO NOTHING RETURNING version').get(value)
              : db.prepare('UPDATE object SET version = version + 1, value = ? WHERE id = 1 AND version = ? RETURNING version')
                .get(value, Number(expected));
            if (!row) return null;
            await fault('after');
            return String(row.version);
          },
        },
      });
      t.after(() => room.dispose());
      return room;
    },
  };
}

const roomRequest = (op, data = {}) => ({ version: ROOM_VERSION, ...wire(op, data) });

async function offerSeat(room, principal, seatId, expiresAtMs = Number.MAX_SAFE_INTEGER) {
  const connection = await room.connect({ ...grant(principal), expiresAtMs });
  const admission = await room.admit({ principal, expiresAtMs: startMs + 2500 });
  const joined = await participantCommand(connection, 'join', { ...selection, admission });
  const { result: { memberId } } = joined;
  const [offer] = await room.hostCommand(host.context, roomRequest('offer', { memberId, seatId, expiresAtMs: startMs + 2500 }));
  assert.ifError(offer.error);
  return { connection, memberId, offerId: offer.result.offerId, joined };
}

async function seatParticipant(room, principal, seatId, expiresAtMs) {
  const seat = await offerSeat(room, principal, seatId, expiresAtMs);
  const lease = await participantCommand(seat.connection, 'claim', { offerId: seat.offerId });
  return { ...seat, lease };
}

async function participantCommand(connection, op, data) {
  const response = (await connection.command(roomRequest(op, data))).at(-1);
  assert.ifError(response.error);
  return response;
}

const cursorOf = ({ epoch, sequence }) => ({ epoch, sequence });

async function resumeParticipant(room, principal, memberId, prior) {
  const connection = await room.connect(grant(principal));
  const messages = await connection.command(roomRequest('resume', { ...selection, memberId, after: cursorOf(prior) }));
  const reply = messages.at(-1);
  assert.ifError(reply.error);
  assert.ok(reply.epoch > prior.epoch);
  assert.ok(reply.sequence > prior.sequence);
  return { connection, reply, deliveries: messages.slice(0, -1).map(({ result }) => result) };
}

async function conditionalRoomAction(connection, authority) {
  const { result } = await participantCommand(connection, 'observe');
  assert.equal(result.choices[0].kind, 'sail');
  return { ...authority, revision: result.revision, key: 'first-move', choice: result.choices[0] };
}

if (process.argv[2] === '--recover-bellwake') {
  await recover(JSON.parse(process.argv[3]));
} else {
  test('a delayed acquisition does not spend the live predecessor’s resume grace', optIn, async t => {
    const local = await conditionalRooms(t);
    const first = await local.open();
    await first.create(selection);
    const { memberId, lease } = await seatParticipant(first, 'Amber', 'amber');
    const gate = pauseWrite('before');
    gate.arm();
    const acquiring = local.open(gate.onWrite);
    try {
      await gate.entered;
      local.advance(16_000);
      await first.pulse();
    } finally { gate.release(); }
    const successor = await acquiring;
    assert.equal(await successor.nextWake(), startMs + 31_000);
    const { reply } = await resumeParticipant(successor, 'Amber', memberId, lease);
    assert.deepEqual(reply.result.projection.authority, lease.result);
    await assert.rejects(first.pulse(), { code: 'unavailable' });
  });

  test('conditional room gives a still-live seat grace after a clock-only takeover', optIn, async t => {
    const local = await conditionalRooms(t);
    const first = await local.open();
    await first.create(selection);
    const { memberId, lease } = await seatParticipant(first, 'Amber', 'amber', startMs + 18_000);
    const before = local.writes();
    local.advance(16_000);
    await first.pulse();
    assert.equal(local.writes(), before);
    const successor = await local.open();
    assert.equal(await successor.nextWake(), startMs + 31_000);
    const { reply } = await resumeParticipant(successor, 'Amber', memberId, lease);
    assert.deepEqual(reply.result.projection.authority, lease.result);
    // The successful resume has a new grant; its later recovery must not use
    // the first grant's expiry or the first takeover's disconnect timestamp.
    local.advance(17_000);
    const replacement = await local.open();
    const resumed = await resumeParticipant(replacement, 'Amber', memberId, reply);
    assert.deepEqual(resumed.reply.result.projection.authority, lease.result);
  });

  for (const [reason, deadline] of [['idle', 60_000], ['original grant', 2_000], ['disconnect', 1_000]]) {
    test(`conditional room preserves the ${reason} grace deadline through repeated takeover`, optIn, async t => {
      const local = await conditionalRooms(t);
      const first = await local.open();
      await first.create(selection);
      const expiresAtMs = reason === 'original grant' ? startMs + deadline : undefined;
      const { connection, memberId, lease } = await seatParticipant(first, 'Amber', 'amber', expiresAtMs);
      if (reason === 'disconnect') {
        local.advance(deadline);
        await connection.disconnect();
      }
      const end = deadline + 15_000;
      local.advance(end - 1 - (reason === 'disconnect' ? deadline : 0));
      const successor = await local.open();
      await successor.alarm();
      assert.equal(await successor.nextWake(), startMs + end);
      local.advance(1);
      const replacement = await local.open();
      const resumed = await replacement.connect(grant('Amber'));
      const reply = (await resumed.command(roomRequest('resume', { ...selection, memberId, after: cursorOf(lease) }))).at(-1);
      assert.equal(reply.error, 'forbidden');
    });
  }

  test('conditional room pulses neither postpone expired grant cleanup nor consume writes', optIn, async t => {
    const local = await conditionalRooms(t);
    const room = await local.open();
    await room.create(selection);
    const expiresAtMs = startMs + 10;
    const { connection, memberId, lease } = await seatParticipant(room, 'Amber', 'amber', expiresAtMs);
    for (let i = 0; i < 31; i++) await room.connect({ ...grant(`Guest${i}`), expiresAtMs });
    assert.equal(await room.nextWake(), expiresAtMs);
    const before = local.writes();
    for (let i = 0; i < 5; i++) {
      local.advance(10);
      await room.pulse();
      assert.equal(await room.nextWake(), expiresAtMs);
    }
    assert.equal(local.writes(), before);
    await assert.rejects(room.connect(grant('Unexpired')), { code: 'forbidden' });
    await room.alarm();
    await assert.rejects(connection.poll(), { code: 'forbidden' });
    assert.equal(await room.nextWake(), expiresAtMs + 15_000);
    const { reply } = await resumeParticipant(room, 'Amber', memberId, lease);
    assert.deepEqual(reply.result.projection.authority, lease.result);
  });

  test('conditional room takeover resumes the public seat and settles one durable move and wake', optIn, async t => {
    const local = await conditionalRooms(t);
    const first = await local.open();
    const initial = local.writes();
    const created = await first.create(selection);
    assert.equal(local.writes(), initial + 1);
    const { connection, memberId, lease, offerId } = await seatParticipant(first, 'Amber', 'amber');
    const action = await conditionalRoomAction(connection, lease.result);
    const beforeAction = local.writes();
    const proposed = await participantCommand(connection, 'action', action);
    assert.equal(proposed.result.status, 'proposed');
    assert.equal(local.writes(), beforeAction + 1, 'room reservation, game move and wake use one commit');
    assert.equal(await first.nextWake(), startMs + 1);
    const successor = await local.open();
    const afterTakeover = local.writes();
    await assert.rejects(first.alarm(), { code: 'unavailable' });
    await assert.rejects(first.hostCommand(host.context, roomRequest('close')), { code: 'unavailable' });
    await assert.rejects(connection.command(roomRequest('action', action)), { code: 'unavailable' });
    assert.equal(local.writes(), afterTakeover);
    assert.equal(await successor.nextWake(), startMs + 1);
    local.advance(1);
    await successor.pulse();
    const wrong = await successor.connect(grant('Other'));
    assert.equal(await successor.nextWake(), startMs + 1, 'physics and carrier setup cannot postpone a due reconciliation');
    const beforeAlarm = local.writes();
    await successor.alarm();
    assert.equal(local.writes(), beforeAlarm + 1, 'terminal receipt, queued delivery and alarm share the cut');
    assert.ok(await successor.nextWake() > startMs + 1, 'terminal wake is gone; member cleanup is still scheduled');
    assert.equal((await wrong.command(roomRequest('resume', { ...selection, memberId, after: cursorOf(proposed) }))).at(-1).error,
      'forbidden');
    const { connection: resumed, reply, deliveries } = await resumeParticipant(successor, 'Amber', memberId, proposed);
    const outcome = { submissionId: proposed.result.submissionId, status: 'applied' };
    assert.deepEqual(reply.result.projection.authority, lease.result);
    assert.deepEqual(deliveries, [{ name: 'outcome', value: outcome }]);
    assert.equal(reply.result.projection.public.turns, created.result.public.turns + 1);
    assert.equal(reply.result.projection.public.ships[0], action.choice.destination);
    assert.deepEqual((await participantCommand(resumed, 'action', action)).result, outcome);
    assert.equal((await resumed.command(roomRequest('claim', { offerId }))).at(-1).error, 'unavailable');
    assert.deepEqual((await participantCommand(resumed, 'snapshot')).result.authority, lease.result);
    assert.ok((await resumed.poll()).every(({ result }) => result.name !== 'outcome'));
    const prior = await participantCommand(resumed, 'snapshot');
    const beforeIdle = local.writes();
    for (let tick = 0; tick < 5; tick++) {
      local.advance(1);
      await successor.pulse();
    }
    assert.equal(local.writes(), beforeIdle, 'physics advances do not write the conditional object');
    assert.equal((await participantCommand(resumed, 'snapshot')).tick, prior.tick + 5);
  });

  for (const point of ['before', 'after']) {
    test(`conditional room move failure ${point} commit resumes coherently`, optIn, async t => {
      const local = await conditionalRooms(t);
      const fault = failWrite(point);
      const first = await local.open(fault.onWrite);
      const created = await first.create(selection);
      const { connection, memberId, lease } = await seatParticipant(first, 'Amber', 'amber');
      const action = await conditionalRoomAction(connection, lease.result);
      const before = local.writes();
      fault.arm();
      await assert.rejects(connection.command(roomRequest('action', action)), { code: 'unavailable' });
      assert.equal(local.writes(), before + Number(point === 'after'));
      fault.clear();
      await assert.rejects(first.nextWake(), { code: 'unavailable' });
      const successor = await local.open();
      const { connection: resumed, reply, deliveries } = await resumeParticipant(successor, 'Amber', memberId, lease);
      assert.deepEqual(reply.result.projection.authority, lease.result);
      assert.equal(reply.result.projection.public.turns, created.result.public.turns + Number(point === 'after'));
      if (point === 'before') {
        assert.deepEqual(deliveries, []);
        const proposed = await participantCommand(resumed, 'action', action);
        assert.equal(proposed.result.status, 'proposed');
        local.advance(1);
        await successor.alarm();
      } else {
        assert.equal(deliveries.length, 1);
        assert.deepEqual((await participantCommand(resumed, 'action', action)).result, deliveries[0].value);
      }
      assert.equal((await participantCommand(resumed, 'snapshot')).result.public.turns, created.result.public.turns + 1);
      assert.equal((await participantCommand(resumed, 'action', action)).result.status, 'applied');
    });

    test(`conditional room alarm failure ${point} commit preserves the wake and receipt cut`, optIn, async t => {
      const local = await conditionalRooms(t);
      const fault = failWrite(point);
      const first = await local.open(fault.onWrite);
      await first.create(selection);
      const { connection, memberId, lease } = await seatParticipant(first, 'Amber', 'amber');
      const action = await conditionalRoomAction(connection, lease.result);
      const proposed = await participantCommand(connection, 'action', action);
      const before = local.writes();
      local.advance(1);
      fault.arm();
      await assert.rejects(first.alarm(), { code: 'unavailable' });
      assert.equal(local.writes(), before + Number(point === 'after'));
      fault.clear();
      await assert.rejects(first.alarm(), { code: 'unavailable' });
      const successor = await local.open();
      const wake = await successor.nextWake();
      if (point === 'before') {
        assert.equal(wake, startMs + 1);
        await successor.alarm();
      } else assert.ok(wake > startMs + 1);
      const { connection: resumed, deliveries } = await resumeParticipant(successor, 'Amber', memberId, proposed);
      const outcome = { submissionId: proposed.result.submissionId, status: 'applied' };
      assert.deepEqual(deliveries, [{ name: 'outcome', value: outcome }]);
      assert.deepEqual((await participantCommand(resumed, 'action', action)).result, outcome);
    });
  }

  for (const point of ['before', 'after']) {
    test(`conditional room refuses the losing claim carrier during takeover ${point} commit`, optIn, async t => {
      const local = await conditionalRooms(t);
      const gate = pauseWrite(point);
      const first = await local.open(gate.onWrite);
      await first.create(selection);
      const { connection, memberId, offerId, joined } = await offerSeat(first, 'Amber', 'amber');
      gate.arm();
      const refused = assert.rejects(connection.command(roomRequest('claim', { offerId })), { code: 'unavailable' });
      const reached = await Promise.race([gate.entered.then(() => true), refused.then(() => false)]);
      assert.equal(reached, true);
      let successor;
      try { successor = await local.open(); }
      finally { gate.release(); }
      await refused;
      const { connection: resumed, reply } = await resumeParticipant(successor, 'Amber', memberId, joined);
      if (point === 'before') {
        assert.equal(reply.result.projection.authority, null);
        assert.deepEqual((await participantCommand(resumed, 'claim', { offerId })).result, { seatId: 'amber', generation: 1 });
      } else {
        assert.deepEqual(reply.result.projection.authority, { seatId: 'amber', generation: 1 });
        assert.equal((await resumed.command(roomRequest('claim', { offerId }))).at(-1).error, 'unavailable');
      }
    });
  }

  test('conditional room restores a committed claim when its object acknowledgment is lost', optIn, async t => {
    const local = await conditionalRooms(t);
    const fault = failWrite('after');
    const first = await local.open(fault.onWrite);
    await first.create(selection);
    const { connection, memberId, offerId, joined } = await offerSeat(first, 'Amber', 'amber');
    fault.arm();
    await assert.rejects(connection.command(roomRequest('claim', { offerId })), { code: 'unavailable' });
    const successor = await local.open();
    const { connection: resumed, reply } = await resumeParticipant(successor, 'Amber', memberId, joined);
    assert.deepEqual(reply.result.projection.authority, { seatId: 'amber', generation: 1 });
    assert.equal((await resumed.command(roomRequest('claim', { offerId }))).at(-1).error, 'unavailable');
  });

  test('conditional takeover restores one game sequence without adding tick writes or replaying a move', optIn, async () => {
    const { object, open } = conditionalGames(await archivedDefinition());
    const firstCalls = [];
    const first = await open(undefined, firstCalls);
    const dispatch = first.definition.exchange({ scope });
    const move = await conditionalMove(first);
    const cut = (await dispatch(request('checkpoint', 'cut', { tick: 4 }))).result;
    const receipt = await dispatch(move);
    assert.deepEqual(receipt.result, { status: 'proposed' });
    assert.deepEqual(submits(firstCalls), ['first-sail']);
    assert.equal((await first.head()).sequence, 4);
    assert.equal(await first.nextWake(), 0);

    const writes = object.writes;
    for (let tick = 5; tick < 15; tick++) {
      const advance = request('advance', `advance-${tick}`, { tick, serverTimeMs: startMs + tick, frames: [] });
      assert.deepEqual((await dispatch(advance)).result, { events: [] });
      assert.equal((await dispatch({ ...projection, data: { ...projection.data, tick } })).result.public.turns, 1);
    }
    assert.equal(object.writes, writes);
    await assert.rejects(dispatch({ ...move, op: 'advance', data: { tick: 1, serverTimeMs: startMs, frames: [] } }),
      { code: 'conflict' });
    const firstHead = await first.head();
    const calls = [];
    const next = await open(undefined, calls);
    const replay = next.definition.exchange({ scope });
    await assert.rejects(dispatch(move), { code: 'unavailable' });
    await assert.rejects(first.nextWake(), { code: 'unavailable' });
    assert.deepEqual(await next.head(), { owner: firstHead.owner + 1, sequence: 4 });
    assert.deepEqual((await replay(request('restore', 'restore', cut))).result, { restored: true });
    const claim = request('membership', 'claim', { memberId: amberMember, change: 'claim', authority: amber });
    assert.deepEqual((await replay(claim)).result, { accepted: true });
    assert.deepEqual((await replay({ ...claim, messageId: 'repeat-grant' })).result, { accepted: false });
    assert.deepEqual(await replay(move), receipt);
    assert.deepEqual((await replay({ ...move, messageId: 'alias' })).result, receipt.result);
    await assert.rejects(replay({ ...move, messageId: 'changed', data: { ...move.data, generation: 2 } }), { code: 'conflict' });
    assert.deepEqual((await replay(statusOf('first-sail'))).result, { status: 'applied' });
    const { result: { public: board } } = await replay(projection);
    assert.equal(board.turns, 1);
    assert.equal(board.ships[0], move.data.choice.destination);
    assert.deepEqual(submits(calls), ['first-sail']);
    assert.deepEqual(await next.alarm(), [{ submissionId: 'first-sail', status: 'applied' }]);
    await next.acknowledgeAlarm('first-sail');
    const completed = object.writes;
    await next.acknowledgeAlarm('first-sail');
    assert.equal(object.writes, completed);
    assert.equal(await next.nextWake(), null);
    assert.deepEqual(await next.alarm(), []);
    assert.deepEqual((await replay(statusOf('first-sail'))).result, { status: 'applied' });
  });

  for (const phase of ['before', 'after']) {
    test(`conditional append failure ${phase} commit fences the old handle and restores only committed moves`, optIn, async () => {
      const { open } = conditionalGames(await archivedDefinition());
      let armed = false;
      const calls = [];
      const first = await open(point => {
        if (armed && point === phase) {
          armed = false;
          throw new Error('storage disconnected');
        }
      }, calls);
      const dispatch = first.definition.exchange({ scope });
      const move = await conditionalMove(first);
      armed = true;
      await assert.rejects(dispatch(move), { code: 'unavailable' });
      assert.deepEqual(submits(calls), []);
      await assert.rejects(dispatch(projection), { code: 'unavailable' });
      await assert.rejects(first.alarm(), { code: 'unavailable' });

      const restoredCalls = [];
      const restored = await open(undefined, restoredCalls);
      const replay = restored.definition.exchange({ scope });
      const committed = phase === 'after';
      assert.equal((await restored.head()).sequence, committed ? 3 : 2);
      assert.equal((await replay(projection)).result.public.turns, committed ? 1 : 0);
      assert.deepEqual((await replay(statusOf('first-sail'))).result, { status: committed ? 'applied' : 'unknown' });
      assert.equal(await restored.nextWake(), committed ? 0 : null);
      if (committed) assert.deepEqual((await replay(move)).result, { status: 'proposed' });
      assert.deepEqual(submits(restoredCalls), committed ? ['first-sail'] : []);
    });

    test(`conditional alarm completion failure ${phase} commit does not erase the durable game receipt`, optIn, async () => {
      const { open } = conditionalGames(await archivedDefinition());
      let armed = false;
      const first = await open(point => {
        if (armed && point === phase) {
          armed = false;
          throw new Error('alarm storage disconnected');
        }
      });
      const move = await conditionalMove(first);
      await first.definition.exchange({ scope })(move);
      const outcome = { submissionId: 'first-sail', status: 'applied' };
      assert.deepEqual(await first.alarm(), [outcome]);
      armed = true;
      await assert.rejects(first.acknowledgeAlarm('first-sail'), { code: 'unavailable' });
      await assert.rejects(first.head(), { code: 'unavailable' });
      const restored = await open();
      assert.deepEqual(await restored.alarm(), phase === 'after' ? [] : [outcome]);
      await restored.acknowledgeAlarm('first-sail');
      assert.equal(await restored.nextWake(), null);
      assert.deepEqual((await restored.definition.exchange({ scope })(statusOf('first-sail'))).result, { status: 'applied' });
    });
  }

  test('a stale conditional alarm cannot clear the successor wake, and concurrent acquisition has one winner', optIn, async () => {
    const { open } = conditionalGames(await archivedDefinition());
    const barrier = pauseWrite('before');
    const prior = await open(barrier.onWrite);
    const dispatch = prior.definition.exchange({ scope });
    await dispatch(await conditionalMove(prior));
    barrier.arm();
    const stale = prior.acknowledgeAlarm('first-sail');
    const refused = assert.rejects(stale, { code: 'unavailable' });
    await barrier.entered;
    let winner;
    try {
      const results = await Promise.allSettled([open(), open()]);
      assert.deepEqual(results.filter(result => result.status === 'rejected').map(result => result.reason.code), ['unavailable']);
      winner = results.find(result => result.status === 'fulfilled').value;
    } finally { barrier.release(); }
    await refused;
    assert.deepEqual(await winner.alarm(), [{ submissionId: 'first-sail', status: 'applied' }]);
    await assert.rejects(dispatch(projection), { code: 'unavailable' });
  });

  test('takeover while an append acknowledgment is in flight reconstructs the move only on the successor', optIn, async () => {
    const { open } = conditionalGames(await archivedDefinition());
    const barrier = pauseWrite('after');
    const calls = [];
    const first = await open(barrier.onWrite, calls);
    const dispatch = first.definition.exchange({ scope });
    const move = await conditionalMove(first);
    barrier.arm();
    const refused = assert.rejects(dispatch(move), { code: 'unavailable' });
    await barrier.entered;
    try {
      const recovered = await open();
      const replay = recovered.definition.exchange({ scope });
      assert.equal((await recovered.head()).sequence, 3);
      assert.equal((await replay(projection)).result.public.turns, 1);
      assert.deepEqual((await replay(move)).result, { status: 'proposed' });
    } finally { barrier.release(); }
    await refused;
    assert.deepEqual(submits(calls), []);
  });

  test('conditional game refuses an incompatible binding, malformed frame and unreadable object', optIn, async () => {
    const { object, open } = conditionalGames(await archivedDefinition());
    let failRead = false;
    const game = await open(point => {
      if (failRead && point === 'read') throw new Error('unavailable storage');
    });
    await assert.rejects(open(undefined, [], { stamp: 'changed-artifact' }), { code: 'unsupported_game' });
    await assert.rejects(open(undefined, [], { scope: { ...scope, roomId: 'different' } }), { code: 'unsupported_game' });
    const dispatch = game.definition.exchange({ scope });
    await assert.rejects(dispatch(request('advance', 'bad-frame', { tick: 1, serverTimeMs: 1, frames: [null] })),
      { code: 'forbidden' });
    assert.equal((await game.head()).sequence, 0);
    failRead = true;
    await assert.rejects(game.alarm(), { code: 'unavailable' });
    failRead = false;
    await assert.rejects(game.head(), { code: 'unavailable' });
    const storage = object.handle();
    await storage.compareAndSwap((await storage.read()).version, '{"format":1}');
    await assert.rejects(open(), { code: 'unavailable' });
  });

  test('a stale or mismatched handle cannot extend or reinterpret a Bellwake log', optIn, async () => {
    const definition = await archivedDefinition();
    const db = new DatabaseSync(':memory:');
    try {
      const options = { definition, scope, stamp: artifactStamp(definition), storage: localStorage(db) };
      const calls = [];
      const open = (overrides = {}) => openRecoverableGame({ ...options, ...overrides });
      const game = open({ definition: instrument(definition, calls) }).definition.exchange({ scope });
      const memberId = 'amber-member';
      const join = request('membership', 'join', { memberId, change: 'join', authority: null });
      const claim = request('membership', 'early-claim', { memberId, change: 'claim', authority: { seatId: 'amber', generation: 1 } });
      assert.deepEqual(game(claim).result, { accepted: false });
      assert.deepEqual(game(join).result, { accepted: true });
      assert.deepEqual(game(claim).result, { accepted: false });
      assert.throws(() => game({ ...join, data: { ...join.data, memberId: 'other-member' } }), { code: 'conflict' });
      assert.throws(() => game({ ...join, scope: { ...scope, roomId: 'different-room' } }), { code: 'forbidden' });
      assert.throws(() => open({ scope: { ...scope, roomId: 'different-room' } }), { code: 'unsupported_game' });
      assert.throws(() => open({ stamp: 'different-artifact' }), { code: 'unsupported_game' });
      assert.equal(calls.length, 2);

      const secondCalls = [];
      const second = open({ definition: instrument(definition, secondCalls) }).definition.exchange({ scope });
      assert.throws(() => game(join), { code: 'unavailable' });
      const cut = second(request('checkpoint', 'cut', { tick: 7 })).result;
      const fresh = open().definition.exchange({ scope });
      assert.throws(() => second({ ...claim, messageId: 'late-claim' }), { code: 'unavailable' });
      assert.throws(() => second(claim), { code: 'unavailable' });
      assert.deepEqual(secondCalls.map(({ messageId }) => messageId), [claim.messageId, join.messageId, 'cut']);
      assert.deepEqual(fresh(claim).result, { accepted: false });
      assert.deepEqual(fresh(request('restore', 'restore', cut)).result, { restored: true });
      assert.deepEqual(fresh(request('restore', 'wrong-cut', { ...cut, tick: 8 })).result, { restored: false });
      const denied = request('submit', 'denied', { memberId, seatId: 'amber', generation: 1, submissionId: 'attempt',
        revision: 1, decisionId: 'turn:0', deadlineMs: null, choice: { kind: 'pass' } });
      assert.deepEqual(fresh(denied).result, { status: 'rejected' });
      assert.deepEqual(fresh({ ...denied, messageId: 'same-attempt' }).result, { status: 'rejected' });
      assert.throws(() => fresh({ ...denied, messageId: 'different-attempt', data: { ...denied.data, generation: 2 } }),
        { code: 'conflict' });
      const reopened = open().definition.exchange({ scope });
      assert.deepEqual(reopened(request('lookup', 'lookup', { submissionId: 'attempt' })).result, { status: 'rejected' });
      db.prepare("UPDATE recoverable_game_log SET reply = replace(reply, 'false', 'true') WHERE message_id = ?").run(claim.messageId);
      assert.throws(() => open(), { code: 'unavailable' });
    } finally { db.close(); }
  });

  test('recorded reads survive intervening mutations and restart; invalid frames never enter the game', optIn, async () => {
    const definition = await archivedDefinition();
    const db = new DatabaseSync(':memory:');
    try {
      const options = { definition, scope, stamp: artifactStamp(definition), storage: localStorage(db) };
      const open = () => openRecoverableGame(options).definition.exchange({ scope });
      const game = open();
      const read = request('restore', 'read', { checkpointId: `${scope.roomId}:1`, tick: 1 });
      assert.equal(game(read).result.restored, false);
      assert.throws(() => game(request('checkpoint', 'read', { tick: 1 })), { code: 'conflict' });
      game(request('checkpoint', 'new', { tick: 1 }));
      const reopened = open();
      assert.equal(reopened(read).result.restored, false);
      assert.equal(reopened({ ...read, messageId: 'again' }).result.restored, true);
      const frame = { seatId: 'amber', generation: 1, epoch: 1, frame: 0, sampleTick: 0, expiresAtMs: 1, value: null };
      for (const bad of [null, { ...frame, value: 5 }, { ...frame, unexpected: 1 }]) {
        assert.throws(() => reopened(request('advance', 'advance', { tick: 1, serverTimeMs: 1, frames: [bad] })), { code: 'forbidden' });
      }
      assert.deepEqual(reopened(request('advance', 'advance', { tick: 1, serverTimeMs: 1, frames: [frame] })).result.events, []);
    } finally { db.close(); }
  });

  test('live alarms reconcile three consecutive sails and a successor fences the original owner before close', optIn, async () => {
    const definition = await archivedDefinition();
    const db = new DatabaseSync(':memory:');
    try {
      const room = harness(db, definition, []);
      await room.create(selection);
      const a = await claim(room, 'Ada', 'amber');
      const b = await claim(room, 'Bert', 'teal');
      for (const [i, player] of [a, b, a].entries()) {
        const move = await nextAction(room, player, `sail-${i}`);
        const { result } = await command(room, player.link, 'action', move);
        assert.equal(result.status, 'proposed');
        assert.ok(await room.storage.getAlarm());
        await room.alarm();
        assert.equal((await command(room, player.link, 'action', move)).result.status, 'applied');
        assert.equal((await command(room, player.link, 'snapshot')).result.public.turns, i + 1);
      }
      const successor = harness(db, definition, []);
      await successor.start();
      await assert.rejects(() => room.command(host, wire('close')), { code: 'unavailable' });
      assert.equal((await successor.open()).state.closed, false);
    } finally { db.close(); }
  });

  for (const phase of ['commit', 'acknowledgment']) {
    test(`alarm ${phase} failure fences the old room and preserves one move across recovery`, optIn, async () => {
      const definition = await archivedDefinition();
      const db = new DatabaseSync(':memory:');
      try {
        let armed = false;
        const room = harness(db, definition, [], (stage, point) => {
          if (armed && stage === 'alarm-write' && phase === point) {
            armed = false;
            throw new Error('alarm interruption');
          }
        });
        await room.create(selection);
        const amber = await claim(room, 'Ada', 'amber');
        const saved = room.attachment(amber.link);
        const move = await nextAction(room, amber, 'interrupted-wake');
        armed = true;
        await assert.rejects(() => room.command(amber.link, wire('action', move)), { code: 'unavailable' });
        assert.equal(armed, false);
        assert.equal((await room.storage.getAlarm()) !== null, phase === 'acknowledgment');
        await assert.rejects(() => room.command(host, wire('close')), { code: 'unavailable' });
        const calls = [];
        const recovered = harness(db, definition, calls);
        await recovered.start();
        const { board, outcomes, link } = await resume(recovered, saved);
        assert.equal(board.turns, 1);
        assert.equal(outcomes.length, 1);
        assert.equal(outcomes[0].status, 'applied');
        assert.deepEqual((await command(recovered, link, 'action', move)).result, outcomes[0]);
        assert.deepEqual(submits(calls), [outcomes[0].submissionId]);
      } finally { db.close(); }
    });
  }

  test('a stale scheduler cannot erase the final lookup after immediate close', optIn, async () => {
    const definition = await archivedDefinition();
    const db = new DatabaseSync(':memory:');
    try {
      const prior = harness(db, definition, []);
      await prior.create(selection);
      const calls = [];
      const successor = harness(db, definition, calls);
      let lookupDeadline;
      prior.storage.getAlarm = async () => {
        await successor.start();
        const player = await claim(successor, 'Ada', 'amber');
        const move = await nextAction(successor, player, 'last');
        assert.equal((await command(successor, player.link, 'action', move)).result.status, 'proposed');
        await command(successor, host, 'close');
        lookupDeadline = await successor.storage.getAlarm();
        assert.ok(lookupDeadline);
        return lookupDeadline;
      };
      await assert.rejects(() => prior.schedule(), { code: 'unavailable' });
      assert.equal(await successor.storage.getAlarm(), lookupDeadline);
      const advances = calls.filter(call => call.op === 'advance').length;
      await successor.alarm();
      assert.equal(db.prepare('SELECT status FROM submissions').get().status, 'applied');
      assert.equal(await successor.storage.getAlarm(), null);
      assert.equal(calls.filter(call => call.op === 'advance').length, advances);
      assert.equal(submits(calls).length, 1);
    } finally { db.close(); }
  });

  for (const faultAt of [null, ['game-append', 'commit'], ['game-append', 'acknowledgment'], ['game-reply', 'acknowledgment']]) {
    test(`Bellwake SQLite restart: ${faultAt?.join(' ') ?? 'acknowledged commands'}`, optIn, async t => {
      const definition = await archivedDefinition();
      const directory = mkdtempSync(join(tmpdir(), 'orbit-bellwake-room-'));
      t.after(() => rmSync(directory, { recursive: true, force: true }));
      const path = join(directory, 'room.sqlite');
      const db = new DatabaseSync(path);
      let state;
      try {
        let armed = false;
        const calls = [];
        const room = harness(db, definition, calls, (stage, phase) => {
          if (armed && stage === faultAt?.[0] && phase === faultAt[1]) {
            armed = false;
            throw new Error(`Injected SQLite ${stage} ${phase} failure`);
          }
        });
        await room.create(selection);
        const amber = await claim(room, 'Ada', 'amber');
        const teal = await claim(room, 'Bert', 'teal');
        const left = await nextAction(room, amber, 'first-sail');
        assert.equal(left.choice.kind, 'sail');
        const { result: first } = await command(room, amber.link, 'action', left);
        assert.equal(first.status, 'proposed');
        await room.alarm();
        const checkpoint = await room.fixture(null);
        assert.ok(checkpoint.tick > 0);
        const right = await nextAction(room, teal, 'second-sail');
        assert.equal(right.choice.kind, 'sail');
        const { result: { public: before } } = await command(room, teal.link, 'snapshot');
        assert.equal(before.turns, 1);
        assert.equal(before.ships[0], left.choice.destination);
        const peers = [room.attachment(amber.link), room.attachment(teal.link)];
        let acknowledgedBoard;
        armed = faultAt !== null;
        if (armed) {
          await assert.rejects(() => room.command(teal.link, wire('action', right)), { code: 'unavailable' });
          assert.equal(armed, false);
          await assert.rejects(() => room.command(teal.link, wire('snapshot')), { code: 'unavailable' });
          await assert.rejects(() => room.command(host, wire('close')), { code: 'unavailable' });
        } else {
          assert.equal((await command(room, teal.link, 'action', right)).result.status, 'proposed');
          acknowledgedBoard = (await command(room, teal.link, 'snapshot')).result.public;
        }
        const row = db.prepare('SELECT submission_id, status FROM submissions WHERE action_key = ?').get(right.key);
        assert.equal(row.status, 'proposed');
        const submissionIds = [first.submissionId, row.submission_id];
        const committed = faultAt?.[1] !== 'commit';
        assert.deepEqual(submits(calls), faultAt?.[0] === 'game-append' ? [first.submissionId] : submissionIds);
        const log = db.prepare("SELECT request, reply FROM recoverable_game_log ORDER BY sequence DESC LIMIT 1").get();
        assert.equal(JSON.parse(log.request).op, committed ? 'submit' : 'checkpoint');
        if (faultAt?.[0] === 'game-append' && committed) assert.equal(log.reply, null);
        state = { path, peers, actions: [left, right], submissionIds, before, acknowledgedBoard, checkpoint, committed };
      } finally { db.close(); }
      // A new Node process must reopen the exact same file, not a game closure or a
      // fresh in-memory database. The subprocess imports the pinned archive itself.
      const env = { ...process.env };
      delete env.NODE_TEST_CONTEXT;
      const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--recover-bellwake', JSON.stringify(state)],
        { env, encoding: 'utf8', timeout: 10_000 });
      assert.ifError(child.error);
      assert.equal(child.status, 0, child.stderr || child.stdout);
    });
  }
}
