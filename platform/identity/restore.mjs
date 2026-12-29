import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

// The main archive intentionally excludes this file. Its monotonic fence survives
// restoring main and prevents a pre-withdrawal archive from reviving authority.
export function attachRestoreFence(db, sql, storePath, requireThat) {
  const guardPath = `${resolve(storePath)}.restore`;
  const hasGuard = sql.get`SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = 'identity_recovery_cut'`;
  requireThat(!hasGuard || existsSync(guardPath), 'unsafe_restore');
  db.prepare('ATTACH DATABASE ? AS restore_fence').run(guardPath);
  db.exec('PRAGMA restore_fence.journal_mode = DELETE; PRAGMA restore_fence.synchronous = FULL;');
}

export function verifyRestoreFence(db, sql, requireThat) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS identity_recovery_cut (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1), lineage TEXT NOT NULL, fence INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS restore_fence.identity_recovery_cut (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1), lineage TEXT NOT NULL, fence INTEGER NOT NULL
    ) STRICT;
  `);
  const main = sql.get`SELECT lineage, fence FROM main.identity_recovery_cut`;
  const guard = sql.get`SELECT lineage, fence FROM restore_fence.identity_recovery_cut`;
  if (!main && !guard) {
    const lineage = randomUUID();
    sql.run`INSERT INTO main.identity_recovery_cut VALUES (1, ${lineage}, 0)`;
    sql.run`INSERT INTO restore_fence.identity_recovery_cut VALUES (1, ${lineage}, 0)`;
    return;
  }
  requireThat(main && guard && main.lineage === guard.lineage && main.fence === guard.fence, 'unsafe_restore');
}

export function advanceRestoreFence(sql) {
  sql.run`UPDATE main.identity_recovery_cut SET fence = fence + 1`;
  sql.run`UPDATE restore_fence.identity_recovery_cut SET fence = fence + 1`;
}
