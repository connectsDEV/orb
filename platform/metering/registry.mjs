import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { insist } from './pricing.mjs';

export function openStore(path) {
  insist(typeof path === 'string' && isAbsolute(path), 'An absolute durable metering registry path is required.');
  const db = new DatabaseSync(path, { timeout: 5000 });
  const sql = statement => db.prepare(statement);
  const exec = statement => db.exec(statement);
  let closed = false;
  function transact(run, begin = 'BEGIN IMMEDIATE') {
    insist(!closed, 'Metering registry is closed.');
    db.exec(begin);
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
    db.exec('PRAGMA synchronous = FULL');
    const id = transact(() => {
      db.exec(`CREATE TABLE IF NOT EXISTS meter_registry_v1 (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1), id TEXT NOT NULL, location TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS meter_allocation_v1 (
        id TEXT PRIMARY KEY, approval TEXT NOT NULL, funding_id TEXT NOT NULL UNIQUE,
        at INTEGER NOT NULL DEFAULT 0, funded INTEGER NOT NULL DEFAULT 0, stopped INTEGER NOT NULL DEFAULT 0,
        authorized TEXT NOT NULL DEFAULT '0', handoffs INTEGER NOT NULL DEFAULT 0, last_authorization TEXT,
        paid TEXT, close_evidence TEXT, returned TEXT, return_evidence TEXT
      ) STRICT;
      CREATE TABLE IF NOT EXISTS meter_grant_v1 (
        allocation TEXT NOT NULL REFERENCES meter_allocation_v1(id), id TEXT NOT NULL,
        sponsor INTEGER NOT NULL DEFAULT 0, player INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (allocation, id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS meter_step_v1 (
        allocation TEXT NOT NULL REFERENCES meter_allocation_v1(id), decision TEXT NOT NULL, sequence INTEGER NOT NULL,
        grant_id TEXT NOT NULL, expires_at INTEGER NOT NULL, claim TEXT NOT NULL UNIQUE, step_id TEXT NOT NULL UNIQUE,
        step TEXT NOT NULL, amount TEXT NOT NULL, phase TEXT NOT NULL DEFAULT 'reserved', measurement TEXT,
        intent TEXT, authorization_checked INTEGER NOT NULL DEFAULT 0, authorization_evidence TEXT, discard_evidence TEXT,
        PRIMARY KEY (allocation, decision, sequence)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS meter_step_active_v1 ON meter_step_v1 (allocation, phase)
        WHERE phase IN ('reserved', 'issued', 'measured', 'authorization-unknown');
      CREATE TABLE IF NOT EXISTS meter_continuation_v1 (
        allocation TEXT NOT NULL REFERENCES meter_allocation_v1(id), decision TEXT NOT NULL, grant_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL, amount TEXT NOT NULL,
        PRIMARY KEY (allocation, decision)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS meter_evidence_v1 (id TEXT PRIMARY KEY) STRICT;
      CREATE TABLE IF NOT EXISTS meter_observation_v1 (
        id TEXT PRIMARY KEY REFERENCES meter_evidence_v1(id), allocation TEXT NOT NULL REFERENCES meter_allocation_v1(id),
        kind TEXT NOT NULL, subject TEXT NOT NULL, binding TEXT NOT NULL, consumed INTEGER NOT NULL DEFAULT 0,
        UNIQUE (allocation, kind, subject)
      ) STRICT;`);
      const saved = sql('SELECT id, location FROM meter_registry_v1 WHERE singleton = 1').get();
      if (saved) {
        insist(saved.location === location, 'Metering registry belongs to a different path.');
        return saved.id;
      }
      const created = randomUUID();
      sql('INSERT INTO meter_registry_v1 VALUES (1, ?, ?)').run(created, location);
      return created;
    });
    return { id, sql, exec, transact, read: run => transact(run, 'BEGIN'), close() { if (!closed) { db.close(); closed = true; } } };
  } catch (error) {
    db.close();
    throw error;
  }
}
