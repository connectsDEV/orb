import { randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { types } from 'node:util';
import { domainLabel, projectManifest, record, ReleaseError, scopeOf, sha256 } from '../../kit/release-policy.mjs';
import { IdentityError } from '../identity/index.mjs';

const format = 'bagle/local-tenant-backup/v1';
const administrator = 'project-administrator';
const units = ['requests', 'compute-ms'];
const usageId = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const accessProof = /^[a-f0-9]{64}$/;

export class TenantError extends Error {
  constructor(code) {
    super(code);
    this.name = 'TenantError';
    this.code = code;
  }
}

function insist(condition, code = 'invalid_input') {
  if (!condition) throw new TenantError(code);
}

function validated(read) {
  try {
    return read();
  } catch (error) {
    if (error instanceof ReleaseError) throw new TenantError(error.code);
    throw error;
  }
}

/** Open a durable journal for the private, synchronous host; see README.md for its trust seam. */
export function openTenantControls({ storePath, identity, clock = Date.now }) {
  insist(typeof storePath === 'string' && storePath.length > 0 && storePath !== ':memory:' && !storePath.startsWith('file:'));
  const db = new DatabaseSync(storePath, { timeout: 5000 });
  const { host } = identity;
  function transact(action, write = true) {
    db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
    try {
      const value = action();
      db.exec('COMMIT');
      return value;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  try {
    transact(() => db.exec(`
      CREATE TABLE IF NOT EXISTS tenants (
        tenant_id TEXT PRIMARY KEY, identity_project TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL CHECK(status IN ('active', 'suspended', 'deleted'))
      ) STRICT;
      CREATE TABLE IF NOT EXISTS tenant_projects (
        tenant_id TEXT NOT NULL REFERENCES tenants, game_id TEXT NOT NULL, definition TEXT NOT NULL,
        PRIMARY KEY (tenant_id, game_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS tenant_access (
        tenant_id TEXT NOT NULL, game_id TEXT NOT NULL, staff_id TEXT NOT NULL,
        session_digest TEXT NOT NULL, access_digest TEXT NOT NULL,
        PRIMARY KEY (tenant_id, game_id, staff_id),
        FOREIGN KEY (tenant_id, game_id) REFERENCES tenant_projects ON DELETE CASCADE
      ) STRICT;
      CREATE TABLE IF NOT EXISTS tenant_usage (
        tenant_id TEXT NOT NULL REFERENCES tenants, game_id TEXT NOT NULL, id TEXT NOT NULL,
        unit TEXT NOT NULL, units INTEGER NOT NULL CHECK(units > 0),
        PRIMARY KEY (tenant_id, game_id, id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS tenant_totals (
        tenant_id TEXT NOT NULL REFERENCES tenants, game_id TEXT NOT NULL,
        unit TEXT NOT NULL, units INTEGER NOT NULL CHECK(units > 0),
        PRIMARY KEY (tenant_id, game_id, unit)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS tenant_audit (
        tenant_id TEXT NOT NULL REFERENCES tenants, sequence INTEGER NOT NULL, event TEXT NOT NULL,
        PRIMARY KEY (tenant_id, sequence)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS tenant_backups (
        tenant_id TEXT NOT NULL REFERENCES tenants, digest TEXT NOT NULL,
        PRIMARY KEY (tenant_id, digest)
      ) STRICT;
    `));
  } catch (error) {
    db.close();
    throw error;
  }

  const get = (sql, ...params) => db.prepare(sql).get(...params);
  const all = (sql, ...params) => db.prepare(sql).all(...params);
  const run = (sql, ...params) => db.prepare(sql).run(...params);

  function identityRole(projectId, token, role) {
    try {
      return host.requireRole(projectId, token, role).staffId;
    } catch (error) {
      if (error instanceof IdentityError && error.code === 'forbidden') throw new TenantError('forbidden');
      throw error;
    }
  }

  function tenant(tenantId) {
    insist(typeof tenantId === 'string' && domainLabel.test(tenantId));
    const row = get('SELECT identity_project AS projectId, status FROM tenants WHERE tenant_id = ?', tenantId);
    insist(row, 'forbidden');
    return row;
  }

  function append(tenantId, action, detail = {}) {
    const atMs = clock();
    insist(Number.isSafeInteger(atMs) && atMs >= 0, 'invalid_clock');
    run(`INSERT INTO tenant_audit (tenant_id, sequence, event)
      SELECT ?, coalesce(max(sequence), 0) + 1, ? FROM tenant_audit WHERE tenant_id = ?`,
    tenantId, JSON.stringify({ action, atMs, ...detail }), tenantId);
  }

  function projectList(tenantId) {
    return all('SELECT game_id AS gameId, definition FROM tenant_projects WHERE tenant_id = ? ORDER BY game_id', tenantId)
      .map(({ gameId, definition }) => ({ gameId, definition: JSON.parse(definition) }));
  }

  function active(status) {
    insist(status !== 'deleted', 'forbidden');
    insist(status === 'active', 'suspended');
  }

  function existingProject({ tenantId, gameId }) {
    insist(get('SELECT 1 FROM tenant_projects WHERE tenant_id = ? AND game_id = ?', tenantId, gameId), 'forbidden');
  }

  function operate(tenantId, token, action, write = true) {
    return transact(() => {
      const { projectId, status } = tenant(tenantId);
      const staffId = identityRole(projectId, token, 'operator');
      return action({ projectId, status, staffId });
    }, write);
  }

  function access(requested, proof, action) {
    const scope = validated(() => scopeOf(requested));
    validated(() => record(proof, ['sessionToken', 'accessToken']));
    const { tenantId, gameId } = scope;
    return transact(() => {
      const { projectId, status } = tenant(tenantId);
      const staffId = identityRole(projectId, proof.sessionToken, 'game-author');
      active(status);
      insist(typeof proof.accessToken === 'string' && accessProof.test(proof.accessToken), 'forbidden');
      insist(get(`SELECT 1 FROM tenant_access WHERE tenant_id = ? AND game_id = ? AND staff_id = ?
        AND session_digest = ? AND access_digest = ?`, tenantId, gameId, staffId, sha256(proof.sessionToken),
      sha256(proof.accessToken)), 'forbidden');
      return action(scope, projectId, staffId);
    });
  }

  function transition(tenantId, token, before, after, action) {
    return operate(tenantId, token, ({ status, staffId }) => {
      insist(status === before, 'invalid_state');
      if (after === 'suspended') run('DELETE FROM tenant_access WHERE tenant_id = ?', tenantId);
      run('UPDATE tenants SET status = ? WHERE tenant_id = ?', after, tenantId);
      append(tenantId, action, { staffId });
    });
  }

  const operator = Object.freeze({
    registerProject(requested, token, manifest) {
      const { tenantId, gameId } = validated(() => scopeOf(requested));
      return operate(tenantId, token, ({ status, staffId }) => {
        active(status);
        const definition = validated(() => projectManifest(manifest));
        insist(run('INSERT INTO tenant_projects VALUES (?, ?, ?) ON CONFLICT DO NOTHING',
          tenantId, gameId, JSON.stringify(definition)).changes === 1, 'conflict');
        append(tenantId, 'project-registered', { staffId, gameId });
      });
    },
    issueAccess(requested, operatorToken, sessionToken) {
      const scope = validated(() => scopeOf(requested));
      const { tenantId, gameId } = scope;
      return operate(tenantId, operatorToken, ({ projectId, status, staffId }) => {
        active(status);
        existingProject(scope);
        const authorId = identityRole(projectId, sessionToken, 'game-author');
        const accessToken = randomBytes(32).toString('hex');
        run(`INSERT INTO tenant_access VALUES (?, ?, ?, ?, ?)
          ON CONFLICT (tenant_id, game_id, staff_id) DO UPDATE SET
            session_digest = excluded.session_digest, access_digest = excluded.access_digest`,
        tenantId, gameId, authorId, sha256(sessionToken), sha256(accessToken));
        append(tenantId, 'access-issued', { staffId, gameId, authorId });
        return accessToken;
      });
    },
    inspect(tenantId, token) {
      return operate(tenantId, token, ({ status }) => ({ status, projects: projectList(tenantId),
        usage: all(`SELECT game_id AS gameId, unit, units FROM tenant_totals
          WHERE tenant_id = ? ORDER BY game_id, unit`, tenantId).map(row => ({ ...row })) }), false);
    },
    audit(tenantId, token) {
      return operate(tenantId, token, () => all('SELECT sequence, event FROM tenant_audit WHERE tenant_id = ? ORDER BY sequence',
        tenantId).map(({ sequence, event }) => ({ sequence, ...JSON.parse(event) })), false);
    },
    suspend(tenantId, token) { return transition(tenantId, token, 'active', 'suspended', 'suspended'); },
    resume(tenantId, token) { return transition(tenantId, token, 'suspended', 'active', 'resumed'); },
    backup(tenantId, token) {
      return operate(tenantId, token, ({ status, staffId }) => {
        insist(status !== 'deleted', 'invalid_state');
        const archive = JSON.stringify({ format, backupId: randomUUID(), tenantId, projects: projectList(tenantId),
          usage: all(`SELECT game_id AS gameId, id, unit, units FROM tenant_usage
            WHERE tenant_id = ? ORDER BY game_id, id`, tenantId) });
        const digest = sha256(archive);
        run('INSERT INTO tenant_backups VALUES (?, ?)', tenantId, digest);
        append(tenantId, 'backup-created', { staffId, digest });
        return { archive, digest };
      });
    },
    restore(tenantId, token, archive) {
      return operate(tenantId, token, ({ status, staffId }) => {
        insist(status === 'suspended', 'invalid_state');
        insist(typeof archive === 'string', 'invalid_backup');
        const digest = sha256(archive);
        // Parse only exact bytes previously issued for this tenant by this journal.
        insist(get('SELECT 1 FROM tenant_backups WHERE tenant_id = ? AND digest = ?', tenantId, digest), 'invalid_backup');
        const cut = JSON.parse(archive);
        run('DELETE FROM tenant_projects WHERE tenant_id = ?', tenantId);
        const project = db.prepare('INSERT INTO tenant_projects VALUES (?, ?, ?)');
        for (const { gameId, definition } of cut.projects) project.run(tenantId, gameId, JSON.stringify(definition));
        // Usage is occurrence history, not mutable configuration. Never truncate later measurements or their retry keys.
        // The exact cut was issued from this journal, in which these rows are append-only until tenant deletion.
        append(tenantId, 'restored', { staffId, digest });
      });
    },
    delete(tenantId, token) {
      return operate(tenantId, token, ({ status }) => {
        insist(status === 'suspended', 'invalid_state');
        run('DELETE FROM tenant_projects WHERE tenant_id = ?', tenantId);
        run('DELETE FROM tenant_usage WHERE tenant_id = ?', tenantId);
        run('DELETE FROM tenant_totals WHERE tenant_id = ?', tenantId);
        run('DELETE FROM tenant_backups WHERE tenant_id = ?', tenantId);
        run('DELETE FROM tenant_audit WHERE tenant_id = ?', tenantId);
        run("UPDATE tenants SET status = 'deleted' WHERE tenant_id = ?", tenantId);
        append(tenantId, 'deleted');
      });
    },
  });

  const projects = Object.freeze({
    withProject(requested, proof, action) {
      insist(typeof action === 'function' && !types.isAsyncFunction(action));
      return access(requested, proof, ({ tenantId, gameId }, projectId) => {
        const result = action({ tenantId, gameId }, projectId);
        insist(!types.isPromise(result));
        return result;
      });
    },
    recordUsage(requested, proof, observation) {
      return access(requested, proof, ({ tenantId, gameId }, _projectId, staffId) => {
        const { id, unit, units: amount } = validated(() => record(observation, ['id', 'unit', 'units']));
        insist(typeof id === 'string' && usageId.test(id) && units.includes(unit) && Number.isSafeInteger(amount) && amount > 0);
        const previous = get('SELECT unit, units FROM tenant_usage WHERE tenant_id = ? AND game_id = ? AND id = ?',
          tenantId, gameId, id);
        if (previous) {
          insist(previous.unit === unit && previous.units === amount, 'usage_conflict');
          return { status: 'duplicate' };
        }
        insist(get(`INSERT INTO tenant_totals VALUES (?, ?, ?, ?)
          ON CONFLICT (tenant_id, game_id, unit) DO UPDATE SET units = tenant_totals.units + excluded.units
          WHERE tenant_totals.units <= ? - excluded.units RETURNING units`,
        tenantId, gameId, unit, amount, Number.MAX_SAFE_INTEGER), 'usage_limit');
        run('INSERT INTO tenant_usage VALUES (?, ?, ?, ?, ?)', tenantId, gameId, id, unit, amount);
        append(tenantId, 'usage-recorded', { staffId, gameId, id, unit, units: amount });
        return { status: 'recorded' };
      });
    },
  });

  return Object.freeze({
    provision(tenantId, identityProjectId, administratorToken) {
      insist(typeof tenantId === 'string' && domainLabel.test(tenantId));
      return transact(() => {
        const staffId = identityRole(identityProjectId, administratorToken, administrator);
        insist(run("INSERT INTO tenants VALUES (?, ?, 'active') ON CONFLICT DO NOTHING", tenantId, identityProjectId).changes === 1,
          'conflict');
        append(tenantId, 'provisioned', { staffId });
      });
    },
    operator,
    projects,
    close: () => db.close(),
  });
}
