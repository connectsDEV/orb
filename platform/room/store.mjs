import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { roomJournal, roomSchema } from './journal.mjs';

export function openStore(filename) {
  const db = new DatabaseSync(filename);
  try {
    // A room journal has one live writer. SQLite's exclusive lock is released on process loss.
    db.exec(`PRAGMA locking_mode = EXCLUSIVE;
      PRAGMA journal_mode = DELETE;
      PRAGMA synchronous = FULL;
      BEGIN EXCLUSIVE;
      ${roomSchema}
      COMMIT;`);
    const key = filename === ':memory:' ? randomBytes(32) : readOrCreateKey(`${filename}.fingerprint`, db);
    return {
      ...roomJournal(db, key),
      close() { db.close(); key.fill(0); },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

function readOrCreateKey(path, db) {
  let key;
  try {
    key = readFileSync(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    if (db.prepare('SELECT 1 FROM submissions LIMIT 1').get()) throw new Error('Missing room fingerprint key');
    key = randomBytes(32);
    writeFileSync(path, key, { flag: 'wx', mode: 0o600, flush: true });
  }
  if (key.length !== 32) throw new Error('Invalid room fingerprint key');
  return key;
}
