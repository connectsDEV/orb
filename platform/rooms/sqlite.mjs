import { randomBytes } from 'node:crypto';
import { roomJournal, roomSchema } from '../room/journal.mjs';

export function sqliteStatements(sql) {
  return { prepare: statement => ({
    run: (...parameters) => { sql.exec(statement, ...parameters); },
    get: (...parameters) => sql.exec(statement, ...parameters).next().value,
    all: (...parameters) => sql.exec(statement, ...parameters).toArray(),
  }) };
}

export function openDurableJournal(storage) {
  const { sql } = storage;
  const db = sqliteStatements(sql);
  const key = storage.transactionSync(() => {
    sql.exec(roomSchema);
    sql.exec('CREATE TABLE IF NOT EXISTS room_fingerprint (id INTEGER PRIMARY KEY CHECK (id = 1), key TEXT NOT NULL) STRICT');
    const saved = db.prepare('SELECT key FROM room_fingerprint WHERE id = 1').get();
    if (saved) return Buffer.from(saved.key, 'hex');
    if (db.prepare('SELECT 1 FROM rooms LIMIT 1').get()) throw new Error('Missing room fingerprint key');
    const fresh = randomBytes(32);
    sql.exec('INSERT INTO room_fingerprint VALUES (1, ?)', fresh.toString('hex'));
    return fresh;
  });
  if (key.length !== 32) throw new Error('Invalid room fingerprint key');
  return roomJournal(db, key);
}
