import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { roomJournal, roomSchema } from '../room/journal.mjs';
import { RoomError, check, fields } from '../room/protocol.mjs';

// Local conditional storage: one object per database with a committed CAS
// before returning the next version. This is not the room's workspace journal.
export function openLocalConditionalStorage(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS conditional_object (
    id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL, value TEXT NOT NULL
  ) STRICT`);
  const read = db.prepare('SELECT version, value FROM conditional_object WHERE id = 1');
  const readVersion = db.prepare('SELECT version FROM conditional_object WHERE id = 1');
  const insert = db.prepare('INSERT INTO conditional_object VALUES (1, 1, ?) ON CONFLICT DO NOTHING RETURNING version');
  const update = db.prepare(`UPDATE conditional_object SET version = version + 1, value = ?
    WHERE id = 1 AND CAST(version AS TEXT) = ? RETURNING version`);
  const version = row => row ? String(row.version) : null;
  return {
    read() {
      const row = read.get();
      return row ? { version: version(row), value: row.value } : null;
    },
    readVersion: () => version(readVersion.get()),
    compareAndSwap(expected, value) {
      db.exec('BEGIN IMMEDIATE');
      let row;
      try {
        row = expected === null ? insert.get(value) : update.get(value, expected);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      return version(row);
    },
  };
}

function ensureSchema(sql) {
  sql.exec(roomSchema);
  sql.exec(`CREATE TABLE IF NOT EXISTS room_fingerprint (id INTEGER PRIMARY KEY CHECK (id = 1), key TEXT NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS room_delivery_key (id INTEGER PRIMARY KEY CHECK (id = 1), key TEXT NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS room_delivery_outbox (
      ordinal INTEGER PRIMARY KEY, member_id TEXT NOT NULL, offer INTEGER NOT NULL, payload TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS room_delivery_recipient ON room_delivery_outbox(member_id, ordinal);`);
}

// The complete single-room image used by the conditional workspace. Preserve
// submission row order and outbox ordinals when moving it to a fresh private DB.
const imageTables = Object.entries({
  rooms: ['room_id', 'state', 'tick', 'time'],
  submissions: ['submission_id', 'room_id', 'member_id', 'seat_id', 'generation', 'revision', 'decision_id',
    'action_key', 'fingerprint', 'status'],
  room_fingerprint: ['id', 'key'],
  room_delivery_key: ['id', 'key'],
  room_delivery_outbox: ['ordinal', 'member_id', 'offer', 'payload'],
});
const imageNames = imageTables.map(([table]) => table);

export function restoreDurableJournal(db, transactionSync, image) {
  check(fields(image, imageNames) && image.rooms?.length === 1 &&
    image.room_fingerprint?.length === 1 && image.room_delivery_key?.length === 1, 'unavailable');
  transactionSync(() => {
    ensureSchema(db);
    for (const [table, columns] of imageTables) {
      const rows = image[table];
      check(Array.isArray(rows), 'unavailable');
      const insert = db.prepare(`INSERT INTO ${table} (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`);
      for (const row of rows) {
        check(fields(row, columns), 'unavailable');
        insert.run(...columns.map(column => row[column]));
      }
    }
  });
}

export function snapshotDurableJournal(db) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'rooms'").get() ||
    !db.prepare('SELECT 1 FROM rooms').get()) return null;
  const image = {};
  for (const [table, columns] of imageTables) {
    image[table] = db.prepare(`SELECT ${columns.join(',')} FROM ${table} ORDER BY rowid`).all();
  }
  return image;
}

export function sqliteStatements(sql) {
  return { prepare: statement => ({
    run: (...parameters) => { sql.exec(statement, ...parameters); },
    get: (...parameters) => sql.exec(statement, ...parameters).next().value,
    all: (...parameters) => sql.exec(statement, ...parameters).toArray(),
  }) };
}

export function openDurableJournal(storage, storageFailed, assertCurrent) {
  const { sql } = storage;
  const db = sqliteStatements(sql);
  const [fingerprint, delivery] = storage.transactionSync(() => {
    ensureSchema(sql);
    const keys = [];
    for (const table of ['room_fingerprint', 'room_delivery_key']) {
      const saved = db.prepare(`SELECT key FROM ${table} WHERE id = 1`).get();
      if (!saved && table === 'room_fingerprint' && db.prepare('SELECT 1 FROM rooms LIMIT 1').get()) {
        throw new Error('Missing room fingerprint key');
      }
      const key = saved ? Buffer.from(saved.key, 'hex') : randomBytes(32);
      if (key.length !== 32) throw new Error('Invalid room storage key');
      if (!saved) sql.exec(`INSERT INTO ${table} VALUES (1, ?)`, key.toString('hex'));
      keys.push(key);
    }
    return keys;
  });
  const journal = roomJournal(db, fingerprint);
  const staged = [];
  const put = db.prepare('INSERT INTO room_delivery_outbox(member_id, offer, payload) VALUES (?, ?, ?)');
  const list = db.prepare('SELECT payload FROM room_delivery_outbox WHERE member_id = ? ORDER BY ordinal');
  const clear = db.prepare('DELETE FROM room_delivery_outbox WHERE member_id = ?');
  const clearPrivate = db.prepare('DELETE FROM room_delivery_outbox WHERE member_id = ? AND offer = 0');
  const drop = db.prepare('DELETE FROM room_delivery_outbox WHERE ordinal = (SELECT min(ordinal) FROM room_delivery_outbox WHERE member_id = ?)');
  let poisoned = false;
  function write(work) {
    if (poisoned) throw new RoomError('unavailable');
    try {
      if (!assertCurrent) return work();
      return storage.transactionSync(() => {
        assertCurrent();
        return work();
      });
    }
    catch {
      // A rollback can leave the Room's heap ahead of SQLite. Do not let any later
      // write use that Room's cursor, authority or staged outbox mutations.
      poisoned = true;
      staged.length = 0;
      storageFailed();
      throw new RoomError('unavailable');
    }
  }
  function commit(room, settle) {
    return write(() => {
      if (!staged.length) return settle ? settle() : journal.save(room);
      const applyStaged = () => {
        settle?.();
        for (const apply of staged) apply();
        journal.save(room);
      };
      if (assertCurrent) applyStaged();
      else storage.transactionSync(applyStaged);
      staged.length = 0;
    });
  }

  // Retain only undelivered events. Commit insertion with the terminal receipt,
  // and removal with the recipient's new delivery cursor.
  return {
    ...journal,
    syncAlarm: assertCurrent && ((previous, deadline) => write(() => {
      if (previous !== deadline) storage.writeAlarmSync(deadline);
    })),
    save: commit,
    step(room) { return write(() => journal.step(room)); },
    reserve(scope, action) { return write(() => journal.reserve(scope, action)); },
    settle(submissionId, status, room) { return commit(room, () => journal.settle(submissionId, status)); },
    outbox: {
      append(memberId, event) {
        staged.push(() => {
          const iv = randomBytes(12);
          const cipher = createCipheriv('aes-256-gcm', delivery, iv);
          cipher.setAAD(Buffer.from(memberId));
          const body = cipher.update(JSON.stringify(event), 'utf8');
          const tail = cipher.final();
          put.run(memberId, Number(event.name === 'offer'), Buffer.concat([iv, cipher.getAuthTag(), body, tail]).toString('base64url'));
        });
      },
      clear(memberId) { staged.push(() => clear.run(memberId)); },
      clearPrivate(memberId) { staged.push(() => clearPrivate.run(memberId)); },
      drop(memberId) { staged.push(() => drop.run(memberId)); },
      pending(memberId) {
        return list.all(memberId).map(({ payload }) => {
          const bytes = Buffer.from(payload, 'base64url');
          const cipher = createDecipheriv('aes-256-gcm', delivery, bytes.subarray(0, 12));
          cipher.setAAD(Buffer.from(memberId));
          cipher.setAuthTag(bytes.subarray(12, 28));
          return JSON.parse(Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString());
        });
      },
    },
  };
}
