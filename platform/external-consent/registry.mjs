import { randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { requireCondition } from './binding.mjs';

export function openStore(path) {
  requireCondition(typeof path === 'string' && path.length > 0 && path !== ':memory:', 'A durable registry path is required.');
  const db = new DatabaseSync(resolve(path), { timeout: 5000 });
  let closed = false;

  function transact(run) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = run();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  try {
    const location = realpathSync.native(path);
    const id = transact(() => {
      db.exec(`CREATE TABLE IF NOT EXISTS external_consent_registry (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1), id TEXT NOT NULL, location TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS external_consent_policy (
          project TEXT PRIMARY KEY, scope TEXT NOT NULL, account TEXT NOT NULL UNIQUE, fee_payer TEXT NOT NULL UNIQUE,
          at INTEGER NOT NULL DEFAULT 0, stopped INTEGER NOT NULL DEFAULT 0
        ) STRICT;
        CREATE TABLE IF NOT EXISTS external_consent_link (
          project TEXT NOT NULL REFERENCES external_consent_policy(project), id TEXT NOT NULL,
          session TEXT NOT NULL, binding TEXT NOT NULL, expires_at INTEGER NOT NULL, linked INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (project, id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS external_consent_grant (
          project TEXT NOT NULL, id TEXT NOT NULL, obligation TEXT NOT NULL, binding TEXT NOT NULL,
          link_id TEXT NOT NULL, expires_at INTEGER NOT NULL, consent INTEGER NOT NULL DEFAULT 0,
          fee INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (project, id),
          FOREIGN KEY (project, link_id) REFERENCES external_consent_link(project, id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS external_consent_claim (
          project TEXT NOT NULL, obligation TEXT NOT NULL, grant_id TEXT NOT NULL,
          receipt TEXT UNIQUE, dispatched_at INTEGER, reconciled INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (project, obligation), UNIQUE (project, grant_id),
          FOREIGN KEY (project, grant_id) REFERENCES external_consent_grant(project, id)
        ) STRICT;`);
      const existing = db.prepare('SELECT id, location FROM external_consent_registry WHERE singleton = 1').get();
      if (existing) {
        requireCondition(existing.location === location, 'External consent registry belongs to a different path.');
        return existing.id;
      }
      const id = randomBytes(32).toString('hex');
      db.prepare('INSERT INTO external_consent_registry VALUES (1, ?, ?)').run(id, location);
      return id;
    });
    return { db, id, transact, get closed() { return closed; }, close() { if (!closed) { db.close(); closed = true; } } };
  } catch (error) {
    db.close();
    throw error;
  }
}
