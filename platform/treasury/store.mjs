import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ARTIFACT, PROJECT, insist } from './policy.mjs';

export function openJournal(path, readOnly = false) {
  insist(typeof path === 'string' && path.length && path !== ':memory:', 'A durable treasury journal path is required.');
  const db = new DatabaseSync(resolve(path), { readOnly, timeout: 5000 });
  const transact = run => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = run();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  };
  try {
    const location = realpathSync.native(path);
    if (!readOnly) transact(() => {
      db.exec(`CREATE TABLE IF NOT EXISTS treasury (
        singleton INTEGER PRIMARY KEY CHECK(singleton = 1), id TEXT NOT NULL, location TEXT NOT NULL,
        artifact TEXT NOT NULL, project TEXT NOT NULL, at INTEGER NOT NULL, stopped INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS need (
        obligation TEXT PRIMARY KEY, root TEXT NOT NULL UNIQUE, lane TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS snapshot (
        root TEXT NOT NULL REFERENCES need(root), leg TEXT NOT NULL, observed_at INTEGER NOT NULL,
        evidence TEXT NOT NULL, PRIMARY KEY(root, leg)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS snapshot_time ON snapshot(observed_at);
      CREATE TABLE IF NOT EXISTS lane_refusal (
        lane TEXT PRIMARY KEY, at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS lane_observation (
        lane TEXT PRIMARY KEY, root TEXT NOT NULL, leg TEXT NOT NULL, ambiguous INTEGER NOT NULL,
        FOREIGN KEY(root, leg) REFERENCES snapshot(root, leg)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS leg (
        root TEXT NOT NULL REFERENCES need(root), leg TEXT NOT NULL, plan_id TEXT NOT NULL UNIQUE, plan TEXT NOT NULL,
        status TEXT NOT NULL, grant_id TEXT UNIQUE, dispatch_at INTEGER, envelope TEXT, outcome TEXT,
        PRIMARY KEY(root, leg)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS permission (
        id TEXT PRIMARY KEY, plan_id TEXT NOT NULL, expires INTEGER NOT NULL, roles TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS consent (
        permission TEXT NOT NULL REFERENCES permission(id), role TEXT NOT NULL,
        withdrawn INTEGER NOT NULL, PRIMARY KEY(permission, role)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS settlement_input (
        root TEXT NOT NULL, leg TEXT NOT NULL, id TEXT NOT NULL, evidence TEXT NOT NULL, audit TEXT NOT NULL,
        PRIMARY KEY(root, leg), FOREIGN KEY(root, leg) REFERENCES leg(root, leg)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS receipt (
        coordinate TEXT PRIMARY KEY, dispatch TEXT NOT NULL
      ) STRICT;`);
      db.prepare('INSERT OR IGNORE INTO treasury VALUES (1, ?, ?, ?, ?, 0, 0)').run(randomUUID(), location, ARTIFACT, PROJECT);
    });
    const header = db.prepare('SELECT * FROM treasury WHERE singleton = 1').get();
    insist(header?.location === location && header.artifact === ARTIFACT && header.project === PROJECT,
      'Journal does not match the approved treasury scope or path.');
    return { db, transact, id: header.id, close: () => db.close() };
  } catch (error) {
    db.close();
    throw error;
  }
}

export function dispatchFrom(db, root, leg) {
  const entry = db.prepare(`SELECT leg.envelope, leg.outcome, settlement_input.audit
    FROM leg LEFT JOIN settlement_input USING(root, leg) WHERE leg.root = ? AND leg.leg = ?`).get(root, leg);
  insist(entry?.envelope, 'No durable synthetic dispatch for this operation and leg.');
  return { envelope: JSON.parse(entry.envelope),
    previous: entry.outcome && JSON.parse(entry.outcome), published: entry.audit && JSON.parse(entry.audit) };
}
