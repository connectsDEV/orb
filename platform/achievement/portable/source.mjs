import { randomBytes, randomUUID } from 'node:crypto';
import { closeSync, existsSync, openSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { CLAIM as LOCAL_CLAIM, SOURCE_NETWORK as LOCAL_SOURCE, TARGET_NETWORK as LOCAL_TARGET, openAchievement } from '../index.mjs';
import { MAX_CONSENT_MS, atomic, credentialDigest, credentialFor, digest, fields, now, pathOf, policyDigest,
  portableConsentScope, readPolicy, requireThat, time, uuid } from './contract.mjs';

// Private source adapter for the accepted identity recovery, season and achievement v1 schemas.
// Prepare against the exact columns below; a missing or incompatible source cannot produce an audit cut.
const SOURCE_SCHEMA = 'identity-recovery+season-event+achievement/v1';
const roleKeys = ['issuerId', 'verifierId', 'operatorId'];
const localKeys = ['schemaVersion', 'claim', 'sourceNetwork', 'targetNetwork', 'projectId', 'seasonId', 'eventId',
  'contentVersion', 'buildId', 'gameId', 'definitionVersion', ...roleKeys, 'expiresAtMs', 'subjectId', 'grantId', 'evidenceId'];
const localBinding = grant => digest('bagle/achievement/presentation/v1', localKeys.map(key => grant[key]));

function inspectSource(path) {
  const db = new DatabaseSync(path, { readOnly: true, timeout: 5000 });
  try {
    requireThat(existsSync(`${path}.restore`), 'unsafe_source');
    db.exec('PRAGMA query_only = ON');
    db.prepare('ATTACH DATABASE ? AS restore_fence').run(`${path}.restore`);
    const lineage = db.prepare(`SELECT m.lineage FROM main.identity_recovery_cut m
      JOIN restore_fence.identity_recovery_cut f USING (singleton, lineage, fence) WHERE m.singleton = 1`);
    const find = db.prepare(`SELECT participant.id AS subject, c.binding, c.evidence, c.consented_at AS consentedAtMs,
        i.issued_at AS issuedAtMs, p.issuer_id AS issuerId, p.verifier_id AS verifierId, p.operator_id AS operatorId,
        cw.binding IS NOT NULL AS withdrawn, ir.binding IS NOT NULL AS revoked,
        p.stopped = 0 AND (SELECT count(*) FROM staff s WHERE s.project_id = c.project_id AND
          ((s.id = p.issuer_id AND s.role = 'achievement-issuer') OR
           (s.id = p.verifier_id AND s.role = 'achievement-verifier') OR
           (s.id = p.operator_id AND s.role = 'achievement-operator'))) = 3 AS active,
        EXISTS (SELECT 1 FROM season_event_scores s JOIN season_events e USING (project_id, event_id)
          JOIN season_content v ON v.project_id = e.project_id AND v.version = e.content_version
          WHERE s.project_id = c.project_id AND s.participant_id = c.subject_id AND s.score > 0 AND e.state = 'completed'
            AND e.event_id = ? AND e.season_id = ? AND e.content_version = ? AND v.build_id = ?
            AND v.game_id = ? AND v.definition_version = ?) AS earned
      FROM achievement_consents c JOIN participants participant ON participant.project_id = c.project_id
        AND participant.id = c.subject_id
      JOIN restore_fence.achievement_projects p ON p.project_id = c.project_id
      LEFT JOIN restore_fence.achievement_issuances i ON i.binding = c.binding
      LEFT JOIN restore_fence.achievement_revocations cw ON cw.binding = c.binding
      LEFT JOIN restore_fence.achievement_revocations ir ON ir.binding = c.evidence
      WHERE c.project_id = ? AND c.grant_id = ?`);
    function read(action) {
      db.exec('BEGIN');
      try {
        const pin = lineage.get()?.lineage;
        requireThat(uuid(pin), 'unsafe_source');
        return action(pin);
      } finally {
        db.exec('ROLLBACK');
      }
    }
    return {
      lineage: read(pin => pin),
      grant(policy, grantId, expectedLineage) {
        return read(pin => {
          requireThat(pin === expectedLineage, 'unsafe_source');
          return find.get(policy.eventId, policy.seasonId, policy.contentVersion, policy.buildId, policy.gameId,
            policy.definitionVersion, policy.projectId, grantId);
        });
      },
      close: () => db.close(),
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

function openPrivate(options, readOnly) {
  const { sourcePath, bindingPath, clock = Date.now } = options;
  const path = pathOf(bindingPath);
  const source = pathOf(sourcePath);
  requireThat(path !== source && path !== `${source}.restore` && typeof clock === 'function');
  const policy = readPolicy(options.policy);
  const roles = fields(options.roles, roleKeys);
  requireThat(roleKeys.every(key => uuid(roles[key])) && new Set(Object.values(roles)).size === roleKeys.length);
  const reader = inspectSource(source);
  let db;
  try {
    if (!readOnly && options.create === true) closeSync(openSync(path, 'wx', 0o600));
    requireThat(existsSync(path), 'missing_bindings');
    db = new DatabaseSync(path, { readOnly, timeout: 5000 });
    const pin = digest('bagle/portable/source/v1', [SOURCE_SCHEMA, reader.lineage, policy.projectId,
      policy.issuer, policy.recipient, ...Object.values(roles)]);
    if (!readOnly && options.create === true) {
      db.exec('PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL');
      atomic(db, () => {
        db.exec(`CREATE TABLE source_pin (id INTEGER PRIMARY KEY CHECK (id = 1), pin TEXT NOT NULL, salt TEXT NOT NULL) STRICT;
          CREATE TABLE grants (id TEXT PRIMARY KEY, local_id TEXT NOT NULL UNIQUE, binding TEXT NOT NULL,
            policy TEXT NOT NULL, subject TEXT NOT NULL, expires INTEGER NOT NULL, consented INTEGER NOT NULL,
            issued INTEGER) STRICT;`);
        db.prepare('INSERT INTO source_pin VALUES (1, ?, ?)').run(pin, randomBytes(32).toString('hex'));
      });
    } else if (!readOnly) {
      db.exec('PRAGMA synchronous = FULL');
    }
    const marker = db.prepare('SELECT pin, salt FROM source_pin WHERE id = 1').get();
    requireThat(marker?.pin === pin, 'wrong_source');
    return { db, reader, roles, policy, scope: portableConsentScope(policy), clock, salt: marker.salt,
      close() { try { db.close(); } finally { reader.close(); } } };
  } catch (error) {
    db?.close();
    reader.close();
    throw error;
  }
}

function scopeFor(policy, roles, expiresAtMs) {
  const { projectId, seasonId, eventId, contentVersion, buildId, gameId, definitionVersion } = policy;
  return { schemaVersion: 1, claim: LOCAL_CLAIM, sourceNetwork: LOCAL_SOURCE, targetNetwork: LOCAL_TARGET,
    projectId, seasonId, eventId, contentVersion, buildId, gameId, definitionVersion, ...roles, expiresAtMs };
}

function getGrant(context, id) {
  requireThat(uuid(id));
  const row = context.db.prepare('SELECT * FROM grants WHERE id = ? AND policy = ?').get(id, policyDigest(context.policy));
  requireThat(row, 'unknown_credential');
  return row;
}

function readGrant({ reader, policy, roles }, row) {
  const source = reader.grant(policy, row.local_id, reader.lineage);
  if (!source || Buffer.from(source.binding).toString('hex') !== row.binding ||
      roleKeys.some(key => source[key] !== roles[key]) || source.consentedAtMs !== row.consented) return;
  return source;
}

/** Private, authenticated source operator. Use a separate read-only instance to audit status. */
export function openPortableSource(options) {
  const local = openAchievement({ identity: options.identity, network: LOCAL_SOURCE });
  const context = openPrivate(options, false);
  const { db, reader, policy, roles, clock, salt } = context;
  return Object.freeze({
    close: context.close,
    consent(playerToken, input) {
      const { scope, expiresAtMs } = fields(input, ['scope', 'expiresAtMs']);
      const keys = Object.keys(context.scope);
      const agreed = fields(scope, keys);
      requireThat(keys.every(key => agreed[key] === context.scope[key]), 'wrong_scope');
      const at = now(clock);
      requireThat(time(expiresAtMs) && expiresAtMs > at && expiresAtMs - at <= MAX_CONSENT_MS, 'expired');
      const localGrant = local.consent(playerToken, scopeFor(policy, roles, expiresAtMs));
      const binding = localBinding(localGrant);
      const source = reader.grant(policy, localGrant.grantId, reader.lineage);
      requireThat(source?.active && source.earned && source.subject === localGrant.subjectId &&
        Buffer.from(source.binding).toString('hex') === binding, 'wrong_source');
      const subject = digest('bagle/portable/subject/v1', [salt, policy.projectId, policy.recipient, source.subject]);
      const id = randomUUID();
      db.prepare('INSERT INTO grants VALUES (?, ?, ?, ?, ?, ?, ?, NULL)').run(id, localGrant.grantId, binding,
        policyDigest(policy), subject, expiresAtMs, source.consentedAtMs);
      return id;
    },
    issue(issuerToken, id) {
      const row = getGrant(context, id);
      const source = readGrant(context, row);
      requireThat(source, 'unavailable');
      local.issue(issuerToken, { ...scopeFor(policy, roles, row.expires), subjectId: source.subject,
        grantId: row.local_id, evidenceId: Buffer.from(source.evidence).toString('hex') });
      const issued = readGrant(context, row)?.issuedAtMs;
      requireThat(time(issued), 'unissued');
      requireThat(db.prepare('UPDATE grants SET issued = ? WHERE id = ? AND (issued IS NULL OR issued = ?)')
        .run(issued, id, issued).changes === 1, 'wrong_source');
      return credentialFor(context.scope, id, row.subject, row.expires);
    },
    withdraw(playerToken, id) {
      const row = getGrant(context, id);
      const source = readGrant(context, row);
      requireThat(source, 'unavailable');
      local.withdraw(playerToken, { ...scopeFor(policy, roles, row.expires), subjectId: source.subject,
        grantId: row.local_id, evidenceId: Buffer.from(source.evidence).toString('hex') });
    },
    revoke(issuerToken, id) {
      const row = getGrant(context, id);
      const source = readGrant(context, row);
      requireThat(source && time(row.issued), 'unissued');
      local.revokeEvidence(policy.projectId, issuerToken, Buffer.from(source.evidence).toString('hex'));
    },
  });
}

/** Trusted verifier-side source export. No issuer credential, write capability or chain access. */
export function openPortableSourceAudit(options) {
  const context = openPrivate(options, true);
  return Object.freeze({
    close: context.close,
    read(id) {
      const row = getGrant(context, id);
      requireThat(time(row.issued), 'unissued');
      const observedAtMs = now(context.clock); // stamp before the read; a delayed audit never gains freshness
      requireThat(observedAtMs >= row.issued, 'invalid_clock');
      const source = readGrant(context, row);
      const credential = credentialFor(context.scope, id, row.subject, row.expires);
      return Object.freeze({ credential, cut: Object.freeze({
        credentialDigest: credentialDigest(credential), observedAtMs, consentedAtMs: row.consented, issuedAtMs: row.issued,
        consent: source?.withdrawn ? 'withdrawn' : source?.active ? 'active' : 'unavailable',
        issuance: source?.revoked ? 'revoked' : source?.active && source.earned && source.issuedAtMs === row.issued ? 'active' : 'unavailable',
      }) });
    },
  });
}
