import { randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { requireCondition } from './binding.mjs';

export function openSpendingStore(path) {
  requireCondition(typeof path === 'string' && path.length !== 0 && path !== ':memory:', 'A durable registry path is required.');
  const db = new DatabaseSync(resolve(path), { timeout: 5000 });
  let closed = false;

  function transact(run) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const value = run();
      db.exec('COMMIT');
      return value;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  try {
    const location = realpathSync.native(path);
    const id = transact(() => {
      requireCondition(!db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'fixture'").get(),
        'A per-policy book is not a shared registry.');
      db.exec(`CREATE TABLE IF NOT EXISTS registry (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1), id TEXT NOT NULL, location TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS policy (
          id TEXT PRIMARY KEY, account TEXT NOT NULL UNIQUE,
          at INTEGER NOT NULL, ledger INTEGER NOT NULL, stop TEXT,
          revision INTEGER NOT NULL, total TEXT NOT NULL, daily TEXT NOT NULL, proposal TEXT
        ) STRICT;
        CREATE TABLE IF NOT EXISTS hybrid_key (
          policy TEXT PRIMARY KEY REFERENCES policy(id), active TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS obligation (
          policy TEXT NOT NULL REFERENCES policy(id), id TEXT NOT NULL, nonce TEXT NOT NULL, binding TEXT NOT NULL,
          amount TEXT NOT NULL, fees TEXT NOT NULL, expires_at INTEGER NOT NULL, expires_ledger INTEGER NOT NULL,
          passkey INTEGER NOT NULL DEFAULT 0, fee INTEGER NOT NULL DEFAULT 0, ordinary INTEGER NOT NULL DEFAULT 0,
          phase TEXT NOT NULL DEFAULT 'proposed', issued_at INTEGER, observation TEXT,
          PRIMARY KEY (policy, id), UNIQUE (policy, nonce), UNIQUE (observation)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS exposure ON obligation (policy)
          WHERE phase IN ('reserved','unknown','applied','not-applied');
        CREATE TABLE IF NOT EXISTS claim (
          id TEXT PRIMARY KEY, policy TEXT NOT NULL, obligation TEXT NOT NULL,
          FOREIGN KEY (policy, obligation) REFERENCES obligation (policy, id)
        ) STRICT;`);
      const saved = db.prepare('SELECT id, location FROM registry WHERE singleton = 1').get();
      if (saved) {
        requireCondition(saved.location === location, 'Registry belongs to a different path.');
        return saved.id;
      }
      const created = randomBytes(32).toString('hex');
      db.prepare('INSERT INTO registry VALUES (1, ?, ?)').run(created, location);
      return created;
    });
    return { db, id, transact, get closed() { return closed; }, close() { if (!closed) { db.close(); closed = true; } } };
  } catch (error) {
    db.close();
    throw error;
  }
}
