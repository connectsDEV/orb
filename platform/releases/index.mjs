import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { claimBeaconBinding } from './beacon-binding.mjs';
import { checkReleaseImports } from './closure.mjs';
import {
  artifactId, diff, domainLabel, executionRequirements, filePath, prepareRelease, ReleaseError,
  positive, projectManifest, protocol, record, releaseDefaults, requireThat, scopeOf, sha256,
} from '../../kit/release-policy.mjs';

export { ReleaseError, protocol } from '../../kit/release-policy.mjs';
export { startBeaconTrial } from './beacon-binding.mjs';

const roles = ['creator', 'reviewer', 'operator', 'player'];
const previewStates = ['built', 'previewed', 'staged'];
const beaconCheck = '@beacon-board'; // Not a legal public file path.

function originPolicy(gameDomain, controlOrigins) {
  const domain = value => {
    requireThat(typeof value === 'string' && value.length <= 180 && value.split('.').length >= 2 &&
      value.split('.').every(part => domainLabel.test(part)) && /^[a-z]/.test(value.split('.').at(-1)));
    return value;
  };
  // Conservative even for multi-label public suffixes: reject a shared last two labels.
  const suffix = host => host.split('.').slice(-2).join('.');
  domain(gameDomain);
  record(controlOrigins, ['console', 'identity', 'signer', 'operator']);
  const seen = new Set();
  for (const raw of Object.values(controlOrigins)) {
    requireThat(typeof raw === 'string' && raw.startsWith('https://'));
    const host = domain(raw.slice(8));
    requireThat(suffix(host) !== suffix(gameDomain) && !seen.has(raw), 'unsafe_origin');
    seen.add(raw);
  }
  return (scope, channel) => `https://${channel}.${scope.gameId}.${scope.tenantId}.${gameDomain}`;
}

/**
 * Trusted local composition root. Keep authority and the database private to the host;
 * pass only the appropriate release methods across an authenticated transport.
 * Local builds package reviewed bytes. Only the explicit, pinned Beacon trial executes.
 */
export function openReleaseController({ database, gameDomain, controlOrigins, limits = {}, clock = Date.now, beaconTrial }) {
  const beacon = claimBeaconBinding(beaconTrial);
  const mode = beacon ? 'local-beacon' : 'local-inert';
  const origin = originPolicy(gameDomain, controlOrigins);
  requireThat(Object.keys(limits).every(key => Object.hasOwn(releaseDefaults, key)));
  const quota = { ...releaseDefaults, ...limits };
  for (const value of Object.values(quota)) positive(value, 2 ** 31 - 1);
  requireThat(quota.entries <= 1024 && quota.artifactBytes <= quota.storageBytes);
  const db = new DatabaseSync(database);
  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 1000;
    CREATE TABLE IF NOT EXISTS release_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS release_clock (id INTEGER PRIMARY KEY CHECK(id = 1), ms INTEGER NOT NULL);
    INSERT OR IGNORE INTO release_clock VALUES (1, 0);
    CREATE TABLE IF NOT EXISTS release_projects (
      scope TEXT PRIMARY KEY, tenant TEXT NOT NULL, manifest TEXT NOT NULL,
      active TEXT, staged TEXT, fallback TEXT
    );
    CREATE TABLE IF NOT EXISTS release_approvals (
      scope TEXT PRIMARY KEY REFERENCES release_projects(scope), id TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS release_versions (
      scope TEXT NOT NULL REFERENCES release_projects(scope), version TEXT NOT NULL, id TEXT NOT NULL,
      PRIMARY KEY(scope, version)
    );
    CREATE TABLE IF NOT EXISTS release_artifacts (
      scope TEXT NOT NULL REFERENCES release_projects(scope), id TEXT NOT NULL, base TEXT,
      manifest TEXT NOT NULL, size INTEGER NOT NULL, state TEXT NOT NULL, checked INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(scope, id)
    );
    CREATE TABLE IF NOT EXISTS release_blobs (
      scope TEXT NOT NULL, id TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL,
      data BLOB NOT NULL, PRIMARY KEY(scope, id, kind, name),
      FOREIGN KEY(scope, id) REFERENCES release_artifacts(scope, id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS release_checks (
      scope TEXT NOT NULL, id TEXT NOT NULL, path TEXT NOT NULL,
      PRIMARY KEY(scope, id, path),
      FOREIGN KEY(scope, id) REFERENCES release_artifacts(scope, id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS release_grants (
      id TEXT PRIMARY KEY, scope TEXT NOT NULL REFERENCES release_projects(scope), role TEXT NOT NULL,
      artifact TEXT, parent TEXT REFERENCES release_grants(id) ON DELETE CASCADE,
      expires INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS release_projects_tenant ON release_projects(tenant);
    CREATE INDEX IF NOT EXISTS release_grants_scope ON release_grants(scope, role, artifact);
    CREATE INDEX IF NOT EXISTS release_grants_parent ON release_grants(parent);
    CREATE TABLE IF NOT EXISTS release_load (
      tenant TEXT NOT NULL, bucket TEXT NOT NULL, window INTEGER NOT NULL, count INTEGER NOT NULL,
      PRIMARY KEY(tenant, bucket)
    );
  `);
  // Cursor lifetime cannot exceed the local controller and its ephemeral workerd stores.
  if (beacon) db.exec(`CREATE TEMP TABLE release_beacon_cursors (
    scope TEXT NOT NULL, artifact TEXT NOT NULL, cursor TEXT NOT NULL, PRIMARY KEY(scope, artifact)
  )`);
  const statements = new Map();
  function statement(sql) {
    let result = statements.get(sql);
    if (!result) statements.set(sql, result = db.prepare(sql));
    return result;
  }
  const get = (sql, ...args) => statement(sql).get(...args);
  const run = (sql, ...args) => statement(sql).run(...args);
  function tx(action) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const value = action();
      db.exec('COMMIT');
      return value;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  const setting = JSON.stringify({ protocol, gameDomain, controlOrigins: Object.fromEntries(Object.entries(controlOrigins).sort()),
    limits: Object.fromEntries(Object.entries(quota).sort()), ...(beacon && { mode }) });
  try {
    tx(() => {
      run("INSERT OR IGNORE INTO release_settings VALUES ('policy', ?)", setting);
      requireThat(get("SELECT value FROM release_settings WHERE key = 'policy'").value === setting, 'policy_mismatch');
    });
  } catch (error) {
    db.close();
    throw error;
  }

  function time() {
    const now = clock();
    requireThat(Number.isSafeInteger(now) && now >= 0 && now <= Number.MAX_SAFE_INTEGER - (2 ** 31 - 1), 'invalid_clock');
    const prior = get('SELECT ms FROM release_clock WHERE id = 1').ms;
    if (now <= prior) return prior;
    run('UPDATE release_clock SET ms = ? WHERE id = 1', now);
    return now;
  }

  function timed(preflight, action) {
    const outcome = tx(() => {
      const now = time();
      try {
        const context = preflight(now);
        // Persist the clock and a consumed slot on refusal, but never leave partial effects.
        db.exec('SAVEPOINT release_action');
        try {
          const value = action(context, now);
          db.exec('RELEASE release_action');
          return { value };
        } catch (error) {
          db.exec('ROLLBACK TO release_action; RELEASE release_action');
          throw error;
        }
      } catch (error) {
        if (!(error instanceof ReleaseError)) throw error;
        return { error };
      }
    });
    if (outcome.error) throw outcome.error;
    return outcome.value;
  }

  function tokenId(token) {
    requireThat(typeof token === 'string' && /^[0-9a-f]{64}$/.test(token), 'forbidden');
    return sha256(token);
  }

  function authorize(token, scope, roles, now) {
    const grant = get(`SELECT g.* FROM release_grants g LEFT JOIN release_grants p ON p.id = g.parent
      WHERE g.id = ? AND g.scope = ? AND NOT g.revoked AND g.expires > ?
      AND (g.parent IS NULL OR (NOT p.revoked AND p.expires > ?))`, tokenId(token), scope.key, now, now);
    requireThat(grant && roles.includes(grant.role), 'forbidden');
    return grant;
  }

  function grant(scope, role, expires, now, artifact = null, parent = null) {
    // Remove expired/closed grants only in this tenant, including descendants of revoked principals.
    run(`DELETE FROM release_grants WHERE (expires <= ? OR revoked) AND scope IN
      (SELECT scope FROM release_projects WHERE tenant = ?)`, now, scope.tenantId);
    const load = get(`SELECT count(*) AS retained, count(parent) AS tickets FROM release_grants
      WHERE scope IN (SELECT scope FROM release_projects WHERE tenant = ?)`, scope.tenantId);
    requireThat(load.retained < quota.grants, 'grant_quota');
    if (parent) requireThat(load.tickets < quota.concurrent, 'request_quota');
    const token = randomBytes(32).toString('hex');
    run('INSERT INTO release_grants (id, scope, role, artifact, parent, expires) VALUES (?, ?, ?, ?, ?, ?)',
      tokenId(token), scope.key, role, artifact, parent, expires);
    return { token, expiresAtMs: expires };
  }

  function project(scope) {
    const value = get('SELECT * FROM release_projects WHERE scope = ?', scope.key);
    requireThat(value, 'forbidden');
    return value;
  }

  function artifact(scope, id) {
    const value = get('SELECT * FROM release_artifacts WHERE scope = ? AND id = ?', scope.key, artifactId(id));
    requireThat(value, 'not_found');
    return value;
  }

  function state(scope, id, next) {
    run('UPDATE release_artifacts SET state = ?, checked = 0 WHERE scope = ? AND id = ?', next, scope.key, id);
    run('DELETE FROM release_checks WHERE scope = ? AND id = ?', scope.key, id);
  }

  function scoped(token, requested, allowed, action, bucket) {
    const scope = scopeOf(requested);
    return timed(now => {
      const principal = authorize(token, scope, allowed, now);
      if (bucket) consumeLoad(scope, bucket, now);
      return principal;
    }, (principal, now) => action(scope, principal, now));
  }

  function prepareCandidate(scope, value) {
    const p = project(scope);
    return prepareRelease(scope, JSON.parse(p.manifest), value, p.active, quota);
  }

  function consumeLoad(scope, bucket, now) {
    const row = get(`INSERT INTO release_load VALUES (?, ?, ?, 1)
      ON CONFLICT(tenant, bucket) DO UPDATE SET window = excluded.window,
        count = CASE WHEN release_load.window = excluded.window THEN release_load.count + 1 ELSE 1 END
      WHERE release_load.window <> excluded.window OR release_load.count < ? RETURNING count`,
    scope.tenantId, bucket, Math.floor(now / quota.windowMs), quota[bucket]);
    requireThat(row, bucket === 'builds' ? 'build_quota' : bucket === 'admissions' ? 'admission_quota' : 'request_quota');
  }

  function openTicket(token, requested, id, channel) {
    const role = channel === 'preview' ? 'creator' : 'player';
    return scoped(token, requested, [role], (scope, parent, now) => {
      const targetId = channel === 'preview' ? id : project(scope).active;
      const target = targetId && artifact(scope, targetId);
      requireThat(target && (channel === 'preview' ? previewStates.includes(target.state) : target.state === 'active'), 'unavailable');
      return { artifact: target.id, origin: origin(scope, channel),
        ...grant(scope, channel, Math.min(now + quota.ticketMs, parent.expires), now, target.id, parent.id) };
    }, 'admissions');
  }

  function admissionCount(scope, id, now) {
    return get(`SELECT count(*) AS n FROM release_grants g JOIN release_grants p ON p.id = g.parent
      WHERE g.scope = ? AND g.artifact = ? AND g.role = 'live' AND NOT g.revoked AND g.expires > ?
      AND NOT p.revoked AND p.expires > ?`, scope.key, id, now, now).n;
  }

  function admittedArtifact(scope, ticket) {
    const a = artifact(scope, ticket.artifact);
    requireThat((ticket.role === 'preview' ? previewStates : ['active', 'draining']).includes(a.state), 'unavailable');
    return a;
  }

  function checkPreview(scope, ticket, a, files, check) {
    if (ticket.role !== 'preview' || (a.state !== 'built' && (a.state !== 'staged' || a.checked))) return;
    const { changes } = run('INSERT OR IGNORE INTO release_checks VALUES (?, ?, ?)', scope.key, a.id, check);
    if (!changes) return;
    const checked = get('SELECT count(*) AS n FROM release_checks WHERE scope = ? AND id = ?', scope.key, a.id).n;
    const required = files.reduce((count, file) => count + Number(file.visibility === 'public'), Number(Boolean(beacon)));
    if (checked !== required) return;
    if (a.state === 'built') state(scope, a.id, 'previewed');
    else {
      run('UPDATE release_artifacts SET checked = 1 WHERE scope = ? AND id = ?', scope.key, a.id);
      run('DELETE FROM release_checks WHERE scope = ? AND id = ?', scope.key, a.id);
    }
  }

  function checkedBlob(scope, id, entry) {
    const bytes = get(`SELECT data FROM release_blobs WHERE scope = ? AND id = ? AND kind = 'files' AND name = ?`,
      scope.key, id, entry.path)?.data;
    requireThat(bytes?.length === entry.bytes && sha256(bytes) === entry.sha256, 'artifact_changed');
    return bytes;
  }

  const authority = Object.freeze({
    register(requested, manifest) {
      const scope = scopeOf(requested);
      const definition = projectManifest(manifest);
      return tx(() => {
        requireThat(!get('SELECT 1 FROM release_projects WHERE scope = ?', scope.key), 'conflict');
        requireThat(get('SELECT count(*) AS n FROM release_projects WHERE tenant = ?', scope.tenantId).n < quota.projects, 'project_quota');
        run('INSERT INTO release_projects (scope, tenant, manifest) VALUES (?, ?, ?)',
          scope.key, scope.tenantId, JSON.stringify(definition));
      });
    },
    issue(requested, role, ttlMs) {
      const scope = scopeOf(requested);
      requireThat(roles.includes(role));
      positive(ttlMs, 2 ** 31 - 1);
      return timed(() => project(scope), (_project, now) => grant(scope, role, now + ttlMs, now));
    },
    revoke(requested, token) {
      const scope = scopeOf(requested);
      requireThat(run('UPDATE release_grants SET revoked = 1 WHERE id = ? AND scope = ?', tokenId(token), scope.key).changes === 1,
        'forbidden');
    },
  });

  const releases = Object.freeze({
    plan(token, requested, manifest) {
      return scoped(token, requested, ['creator', 'reviewer'], scope => {
        const { id, base, reviewId, manifest: candidate } = prepareCandidate(scope, manifest);
        const before = base ? JSON.parse(artifact(scope, base).manifest) : { files: [], dependencies: [] };
        return {
          id, base, reviewId, manifest: candidate,
          changes: { files: diff(before.files, candidate.files, 'path'), dependencies: diff(before.dependencies, candidate.dependencies, 'name') },
        };
      });
    },
    approve(token, requested, manifest, reviewId) {
      return scoped(token, requested, ['reviewer'], scope => {
        const candidate = prepareCandidate(scope, manifest);
        requireThat(candidate.reviewId === reviewId, 'review_changed');
        run(`INSERT INTO release_approvals VALUES (?, ?) ON CONFLICT(scope) DO UPDATE SET id = excluded.id`, scope.key, reviewId);
        return candidate.id;
      });
    },
    build(token, requested, manifest, inputs) {
      return scoped(token, requested, ['creator'], scope => {
        const candidate = prepareCandidate(scope, manifest);
        const approval = get('SELECT id FROM release_approvals WHERE scope = ?', scope.key);
        requireThat(approval?.id === candidate.reviewId, 'review_required');
        beacon?.check(scope, candidate.definition, candidate.manifest, candidate.json);
        requireThat(!get('SELECT 1 FROM release_versions WHERE scope = ? AND version = ?', scope.key, candidate.manifest.version), 'conflict');
        requireThat(get(`SELECT count(*) AS n FROM release_versions v JOIN release_projects p ON p.scope = v.scope
          WHERE p.tenant = ?`, scope.tenantId).n < quota.versions, 'version_quota');
        const used = get(`SELECT coalesce(sum(a.size), 0) AS bytes FROM release_artifacts a
          JOIN release_projects p ON p.scope = a.scope WHERE p.tenant = ?`, scope.tenantId).bytes;
        requireThat(used + candidate.size <= quota.storageBytes, 'storage_quota');
        record(inputs, ['files', 'dependencies']);
        run(`INSERT INTO release_artifacts (scope, id, base, manifest, size, state) VALUES (?, ?, ?, ?, ?, 'built')`,
          scope.key, candidate.id, candidate.base, candidate.json, candidate.size);
        for (const [kind, key] of [['files', 'path'], ['dependencies', 'name']]) {
          const entries = candidate.manifest[kind];
          record(inputs[kind], entries.map(entry => entry[key]));
          for (const item of entries) {
            const bytes = inputs[kind][item[key]];
            requireThat(Buffer.isBuffer(bytes) && !(bytes.buffer instanceof SharedArrayBuffer) &&
              bytes.length === item.bytes && sha256(bytes) === item.sha256, 'input_changed');
            run('INSERT INTO release_blobs VALUES (?, ?, ?, ?, ?)', scope.key, candidate.id, kind, item[key], bytes);
          }
        }
        // The pinned Beacon binding checks its exact WorkerLoader mapping separately.
        if (!beacon) checkReleaseImports(candidate.manifest, inputs);
        run('INSERT INTO release_versions VALUES (?, ?, ?)', scope.key, candidate.manifest.version, candidate.id);
        run('DELETE FROM release_approvals WHERE scope = ?', scope.key);
        return { artifact: candidate.id, status: 'built', mode, bytes: candidate.size };
      }, 'builds');
    },
    preview(token, scope, id) { return openTicket(token, scope, id, 'preview'); },
    admit(token, scope) { return openTicket(token, scope, null, 'live'); },
    end(token, requested) {
      return scoped(token, requested, ['preview', 'live'], (_scope, ticket) => {
        run('UPDATE release_grants SET revoked = 1 WHERE id = ?', ticket.id);
      });
    },
    invoke(token, requested, request) {
      let execute;
      const result = scoped(token, requested, ['preview', 'live'], (scope, ticket) => {
        record(request, ['origin', 'op', 'path']);
        requireThat(request.origin === origin(scope, ticket.role), 'forbidden');
        if (request.op === 'execute') {
          requireThat(beacon, 'isolation_unavailable');
          const a = admittedArtifact(scope, ticket);
          const manifest = JSON.parse(a.manifest);
          const action = request.path;
          requireThat(ticket.role === 'live' || action === 'board', 'capability_denied');
          beacon.checkAction(action);
          beacon.check(scope, JSON.parse(project(scope).manifest), manifest, a.manifest);
          const work = manifest.files.reduce((sum, file) => sum + (file.visibility === 'server' ? file.bytes : 0), 0);
          requireThat(work <= quota.workBytes, 'work_quota');
          for (const file of manifest.files) if (file.visibility === 'server') checkedBlob(scope, a.id, file);
          const cursor = get('SELECT cursor FROM release_beacon_cursors WHERE scope = ? AND artifact = ?', scope.key, a.id)?.cursor;
          execute = { scope, version: manifest.version, action, cursor };
          return;
        }
        requireThat(request.op === 'read', 'capability_denied');
        const a = admittedArtifact(scope, ticket);
        const path = filePath(request.path);
        const files = JSON.parse(a.manifest).files;
        const entry = files.find(item => item.path === path && item.visibility === 'public');
        requireThat(entry, 'not_found');
        requireThat(entry.bytes <= quota.readBytes, 'response_quota');
        requireThat(entry.bytes <= quota.workBytes, 'work_quota');
        const bytes = checkedBlob(scope, a.id, entry);
        checkPreview(scope, ticket, a, files, path);
        return bytes;
      }, 'requests');
      if (!execute) return result;
      // The Durable Object can prepare a snapshot but cannot select it. Publish the
      // cursor in the same transaction that reauthorizes the grant and artifact.
      const { scope, version, action, cursor } = execute;
      return beacon.invoke(scope, version, action, cursor, (reply, proposed) =>
        scoped(token, requested, ['preview', 'live'], (scope, ticket) => {
          const a = admittedArtifact(scope, ticket);
          if (proposed !== undefined) {
            run('INSERT INTO release_beacon_cursors VALUES (?, ?, ?)', scope.key, a.id, proposed);
          }
          if (action === 'board' && reply.status === 200) {
            checkPreview(scope, ticket, a, JSON.parse(a.manifest).files, beaconCheck);
          }
          return reply;
        }));
    },
    stage(token, requested, id) {
      return scoped(token, requested, ['operator'], scope => {
        const p = project(scope);
        const a = artifact(scope, id);
        requireThat(!p.staged && a.state === 'previewed' && a.base === p.active, 'invalid_transition');
        state(scope, id, 'staged');
        run("UPDATE release_grants SET revoked = 1 WHERE scope = ? AND artifact = ? AND role = 'preview'", scope.key, id);
        run('UPDATE release_projects SET staged = ? WHERE scope = ?', id, scope.key);
      });
    },
    promote(token, requested, id) {
      return scoped(token, requested, ['operator'], scope => {
        const p = project(scope);
        const a = artifact(scope, id);
        requireThat(p.staged === id && a.state === 'staged' && a.checked, 'invalid_transition');
        if (p.active) state(scope, p.active, 'draining');
        state(scope, id, 'active');
        run("UPDATE release_grants SET revoked = 1 WHERE scope = ? AND artifact = ? AND role = 'preview'", scope.key, id);
        run('UPDATE release_projects SET active = ?, staged = NULL, fallback = ? WHERE scope = ?', id, p.active, scope.key);
      });
    },
    fail(token, requested, id) {
      return scoped(token, requested, ['operator'], scope => {
        const p = project(scope);
        requireThat(id && (p.staged === id || p.active === id), 'invalid_transition');
        state(scope, id, 'failed');
        run('UPDATE release_grants SET revoked = 1 WHERE scope = ? AND artifact = ?', scope.key, id);
        if (p.staged === id) {
          run('UPDATE release_projects SET staged = NULL WHERE scope = ?', scope.key);
          return { active: p.active };
        }
        if (p.staged) {
          state(scope, p.staged, 'failed');
          run('UPDATE release_grants SET revoked = 1 WHERE scope = ? AND artifact = ?', scope.key, p.staged);
        }
        if (p.fallback) state(scope, p.fallback, 'active');
        run('UPDATE release_projects SET active = fallback, staged = NULL, fallback = NULL WHERE scope = ?', scope.key);
        return { active: p.fallback };
      });
    },
    rollback(token, requested, id) {
      return scoped(token, requested, ['operator'], scope => {
        const p = project(scope);
        requireThat(id && p.active === id && p.fallback && !p.staged, 'invalid_transition');
        state(scope, id, 'draining');
        state(scope, p.fallback, 'active');
        run('UPDATE release_projects SET active = fallback, fallback = NULL WHERE scope = ?', scope.key);
        return { active: p.fallback };
      });
    },
    finishDrain(token, requested, id) {
      return scoped(token, requested, ['operator'], (scope, _grant, now) => {
        requireThat(artifact(scope, id).state === 'draining', 'invalid_transition');
        requireThat(admissionCount(scope, id, now) === 0, 'draining');
        state(scope, id, 'retired');
      });
    },
    discard(token, requested, id) {
      return scoped(token, requested, ['operator'], scope => {
        const p = project(scope);
        requireThat(p.fallback !== id && ['built', 'previewed', 'failed', 'retired'].includes(artifact(scope, id).state), 'invalid_transition');
        run('DELETE FROM release_grants WHERE scope = ? AND artifact = ?', scope.key, id);
        if (beacon) run('DELETE FROM release_beacon_cursors WHERE scope = ? AND artifact = ?', scope.key, id);
        run('DELETE FROM release_artifacts WHERE scope = ? AND id = ?', scope.key, id);
      });
    },
    status(token, requested) {
      return scoped(token, requested, ['creator', 'reviewer', 'operator'], scope => {
        const { active, staged, fallback } = project(scope);
        const artifacts = statement(`SELECT a.id, v.version, a.base, a.state, a.checked, a.size AS bytes FROM release_artifacts a
          JOIN release_versions v ON v.scope = a.scope AND v.id = a.id WHERE a.scope = ? ORDER BY v.version`).all(scope.key)
          .map(({ checked, ...item }) => ({ ...item, stageChecked: Boolean(checked) }));
        return { mode, active, staged, fallback, artifacts };
      });
    },
    executionPlan(token, requested, id) {
      return scoped(token, requested, ['creator', 'reviewer', 'operator'], scope => {
        const a = artifact(scope, id);
        const definition = JSON.parse(project(scope).manifest);
        return {
          protocol, artifact: a.id, project: { tenantId: scope.tenantId, gameId: scope.gameId }, definition,
          origins: { preview: origin(scope, 'preview'), live: origin(scope, 'live') },
          ...executionRequirements(definition.runtime, quota),
        };
      });
    },
  });

  return Object.freeze({ authority, releases, close: () => db.close() });
}
