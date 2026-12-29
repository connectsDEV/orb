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
  db.exec('PRAGMA restore_fence.journal_mode = DELETE; PRAGMA restore_fence.synchronous = FULL; PRAGMA restore_fence.secure_delete = ON;');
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

// Seed write history before the first backup from this version.
export function initializeWriteHistory(db, sql, bindGrant) {
  if (sql.get`SELECT 1 FROM restore_fence.sqlite_schema WHERE type = 'table' AND name = 'save_revisions'`) return;
  db.exec(`
    CREATE TABLE restore_fence.save_revisions (
      participant_id TEXT PRIMARY KEY, revision INTEGER NOT NULL
    ) STRICT;
    INSERT INTO restore_fence.save_revisions
      SELECT id, revision FROM main.participants WHERE revision > 0;
    CREATE TABLE restore_fence.inventory_bindings (
      grant_digest BLOB PRIMARY KEY, payload_digest BLOB NOT NULL, receipt_digest BLOB UNIQUE
    ) STRICT;
  `);
  for (const row of sql.iterate`SELECT g.*, c.receipt_digest FROM inventory_grants g
    JOIN inventory_claims c USING (project_id, source, grant_digest)`) {
    bindGrant(row.grant_digest, row.participant_id, row.item_id, row.quantity,
      row.evidence, row.receipt_digest);
  }
}

export function advanceRestoreFence(sql) {
  sql.run`UPDATE main.identity_recovery_cut SET fence = fence + 1`;
  sql.run`UPDATE restore_fence.identity_recovery_cut SET fence = fence + 1`;
  // This cut makes archives containing an absent participant unreachable.
  sql.run`DELETE FROM restore_fence.save_revisions WHERE participant_id NOT IN (SELECT id FROM main.participants)`;
}
