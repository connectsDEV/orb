import { createHash, randomUUID } from 'node:crypto';
import { identityStores } from '../identity/store.mjs';
import { seasonSchema } from '../season/schema.mjs';

export const SOURCE_NETWORK = 'fictional-arbor';
export const TARGET_NETWORK = 'fictional-harbor';
export const CLAIM = 'completed-event-scorer';

const adminRole = 'project-administrator';
const maxGrantMs = 300_000;
const duties = Object.freeze({ issuerId: 'achievement-issuer', verifierId: 'achievement-verifier', operatorId: 'achievement-operator' });
const roleKeys = Object.keys(duties);
const scopeKeys = ['schemaVersion', 'claim', 'sourceNetwork', 'targetNetwork', 'projectId', 'seasonId', 'eventId',
  'contentVersion', 'buildId', 'gameId', 'definitionVersion', ...roleKeys, 'expiresAtMs'];
const presentationKeys = [...scopeKeys, 'subjectId', 'grantId', 'evidenceId'];
const evidenceKeys = ['schemaVersion', 'claim', 'sourceNetwork', 'targetNetwork', 'projectId', 'issuerId', 'subjectId',
  'seasonId', 'eventId', 'contentVersion', 'buildId', 'gameId', 'definitionVersion'];
const hexDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const id = value => typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value);
const eventKey = value => typeof value === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(value);
const buildKey = value => typeof value === 'string' && value.length > 0 && value.length <= 256;

export class AchievementError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

function requireThat(ok, code = 'malformed') {
  if (!ok) throw new AchievementError(code);
}

function fields(value, keys) {
  requireThat(value && typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
    Reflect.ownKeys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)));
  return Object.fromEntries(keys.map(key => [key, value[key]]));
}

function readScope(input, presentation = false) {
  const scope = fields(input, presentation ? presentationKeys : scopeKeys);
  requireThat(scope.schemaVersion === 1 && scope.claim === CLAIM && scope.sourceNetwork === SOURCE_NETWORK &&
    scope.targetNetwork === TARGET_NETWORK && id(scope.projectId) && roleKeys.every(key => id(scope[key])) &&
    [scope.seasonId, scope.eventId, scope.contentVersion].every(eventKey) &&
    [scope.buildId, scope.gameId, scope.definitionVersion].every(buildKey) && Number.isSafeInteger(scope.expiresAtMs) &&
    scope.expiresAtMs > 0 && (!presentation || (id(scope.subjectId) && id(scope.grantId) && hexDigest(scope.evidenceId))));
  return scope;
}

function digest(domain, values) {
  return createHash('sha256').update(JSON.stringify([domain, ...values])).digest();
}

const bindingOf = scope => digest('bagle/achievement/presentation/v1', presentationKeys.map(key => scope[key]));
const evidenceOf = scope => digest('bagle/achievement/evidence/v1', evidenceKeys.map(key => scope[key]));
// One qualification, regardless of grant, adapter, or replacement event metadata after a restore.
const obligationOf = ({ projectId, subjectId, eventId }) =>
  digest('bagle/achievement/credit/v1', [projectId, subjectId, eventId]);

const schema = `
  CREATE TABLE IF NOT EXISTS achievement_consents (
    project_id TEXT NOT NULL, subject_id TEXT NOT NULL, grant_id TEXT PRIMARY KEY,
    binding BLOB NOT NULL, evidence BLOB NOT NULL, consented_at INTEGER NOT NULL,
    FOREIGN KEY (project_id, subject_id) REFERENCES participants(project_id, id) ON DELETE CASCADE
  ) STRICT;
  CREATE INDEX IF NOT EXISTS achievement_consents_subject ON achievement_consents(project_id, subject_id);
  CREATE INDEX IF NOT EXISTS achievement_consents_evidence ON achievement_consents(project_id, evidence);
  CREATE TABLE IF NOT EXISTS restore_fence.achievement_issuances (binding BLOB PRIMARY KEY, issued_at INTEGER NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS restore_fence.achievement_projects (
    project_id TEXT PRIMARY KEY, issuer_id TEXT NOT NULL, verifier_id TEXT NOT NULL, operator_id TEXT NOT NULL,
    stopped INTEGER NOT NULL DEFAULT 0 CHECK (stopped IN (0, 1))
  ) STRICT;
  CREATE TABLE IF NOT EXISTS restore_fence.achievement_revocations (binding BLOB PRIMARY KEY) STRICT;
  CREATE TABLE IF NOT EXISTS restore_fence.achievement_credits (
    obligation BLOB PRIMARY KEY, binding BLOB NOT NULL, credited INTEGER NOT NULL DEFAULT 0 CHECK (credited IN (0, 1))
  ) STRICT;
`;

/** Trusted Node host. Two fictional network contexts, one authoritative identity and season store.
 * The presentation is not a signature, identity proof, permission, or bearer grant. */
export function openAchievement({ identity, network } = {}) {
  const store = identityStores.get(identity);
  requireThat(store && (network === SOURCE_NETWORK || network === TARGET_NETWORK));
  const { atomic, now, sql, exec, readStaffSession, staffSession, playerSession } = store;
  atomic(() => { exec(seasonSchema); exec(schema); });

  function currentProject(projectId) {
    return sql.get`SELECT issuer_id AS issuerId, verifier_id AS verifierId, operator_id AS operatorId, stopped
      FROM restore_fence.achievement_projects WHERE project_id = ${projectId}`;
  }

  function liveStaff(projectId, { issuerId, verifierId, operatorId }) {
    const result = sql.get`SELECT count(*) AS total FROM staff WHERE project_id = ${projectId}
      AND ((id = ${issuerId} AND role = ${duties.issuerId}) OR (id = ${verifierId} AND role = ${duties.verifierId})
        OR (id = ${operatorId} AND role = ${duties.operatorId}))`;
    requireThat(result.total === roleKeys.length, 'forbidden');
  }

  function active(scope, at) {
    const project = currentProject(scope.projectId);
    requireThat(project && roleKeys.every(key => project[key] === scope[key]), 'forbidden');
    requireThat(!project.stopped, 'stopped');
    requireThat(at < scope.expiresAtMs, 'expired');
    liveStaff(scope.projectId, project);
  }

  function earned({ projectId, subjectId, eventId, seasonId, contentVersion, buildId, gameId, definitionVersion }) {
    requireThat(sql.get`SELECT 1 FROM season_event_scores AS s
      JOIN season_events AS e ON e.project_id = s.project_id AND e.event_id = s.event_id
      JOIN season_content AS c ON c.project_id = e.project_id AND c.version = e.content_version
      WHERE s.project_id = ${projectId} AND s.participant_id = ${subjectId} AND s.event_id = ${eventId}
        AND s.score > 0 AND e.state = 'completed' AND e.season_id = ${seasonId} AND e.content_version = ${contentVersion}
        AND c.build_id = ${buildId} AND c.game_id = ${gameId} AND c.definition_version = ${definitionVersion}`, 'not_earned');
  }

  function exactGrant({ projectId, subjectId, grantId }, binding) {
    const row = sql.get`SELECT consent.consented_at, consent.evidence, issuance.issued_at
      FROM achievement_consents AS consent LEFT JOIN restore_fence.achievement_issuances AS issuance USING (binding)
      WHERE consent.project_id = ${projectId} AND consent.subject_id = ${subjectId}
        AND consent.grant_id = ${grantId} AND consent.binding = ${binding}`;
    requireThat(row, 'forbidden');
    return row;
  }

  function staffActor(scope, token, at, key) {
    requireThat(staffSession(scope.projectId, token, duties[key], at).staffId === scope[key], 'forbidden');
  }

  function checkRevocation(reference, code) {
    requireThat(!sql.get`SELECT 1 FROM restore_fence.achievement_revocations WHERE binding = ${reference}`, code);
  }

  function liveGrant(scope, binding, at) {
    const grant = exactGrant(scope, binding);
    checkRevocation(binding, 'revoked');
    checkRevocation(grant.evidence, 'evidence_revoked');
    active(scope, at);
    earned(scope);
    return grant;
  }

  function recordRevocation(reference) {
    sql.run`INSERT INTO restore_fence.achievement_revocations VALUES (${reference}) ON CONFLICT DO NOTHING`;
  }

  if (network === SOURCE_NETWORK) return Object.freeze({
    configure(projectId, token, input) {
      requireThat(id(projectId));
      const roles = fields(input, roleKeys);
      const { issuerId, verifierId, operatorId } = roles;
      requireThat(roleKeys.every(key => id(roles[key])) && new Set([issuerId, verifierId, operatorId]).size === roleKeys.length);
      atomic(() => {
        staffSession(projectId, token, adminRole, now());
        liveStaff(projectId, roles);
        sql.run`INSERT INTO restore_fence.achievement_projects (project_id, issuer_id, verifier_id, operator_id)
          VALUES (${projectId}, ${issuerId}, ${verifierId}, ${operatorId}) ON CONFLICT DO NOTHING`;
        const current = currentProject(projectId);
        requireThat(roleKeys.every(key => current[key] === roles[key]), 'conflict');
      });
    },
    consent(token, input) {
      const scope = readScope(input);
      return atomic(() => {
        const at = now();
        const subjectId = playerSession(scope.projectId, token, at);
        active(scope, at);
        requireThat(scope.expiresAtMs - at <= maxGrantMs);
        const subjectScope = { ...scope, subjectId };
        earned(subjectScope);
        const evidence = evidenceOf(subjectScope);
        checkRevocation(evidence, 'evidence_revoked');
        const grantId = randomUUID();
        const presentation = { ...subjectScope, grantId, evidenceId: evidence.toString('hex') };
        const binding = bindingOf(presentation);
        sql.run`INSERT INTO achievement_consents (project_id, subject_id, grant_id, binding, evidence, consented_at)
          VALUES (${scope.projectId}, ${subjectId}, ${grantId}, ${binding}, ${evidence}, ${at})`;
        return Object.freeze(presentation);
      });
    },
    issue(token, input) {
      const scope = readScope(input, true);
      const binding = bindingOf(scope);
      return atomic(() => {
        const at = now();
        staffActor(scope, token, at, 'issuerId');
        const grant = liveGrant(scope, binding, at);
        requireThat(at >= grant.consented_at, 'not_yet_consented');
        if (grant.issued_at === null) {
          sql.run`INSERT INTO restore_fence.achievement_issuances VALUES (${binding}, ${at})`;
        } else {
          requireThat(at >= grant.issued_at, 'not_yet_issued');
        }
        return Object.freeze(scope);
      });
    },
    withdraw(token, input) {
      const scope = readScope(input, true);
      const binding = bindingOf(scope);
      atomic(() => {
        requireThat(playerSession(scope.projectId, token, now()) === scope.subjectId, 'forbidden');
        exactGrant(scope, binding);
        recordRevocation(binding);
      });
    },
    revokeEvidence(projectId, token, evidenceId) {
      requireThat(id(projectId) && hexDigest(evidenceId));
      const evidence = Buffer.from(evidenceId, 'hex');
      atomic(() => {
        const actor = staffSession(projectId, token, duties.issuerId, now());
        requireThat(currentProject(projectId)?.issuerId === actor.staffId, 'forbidden');
        requireThat(sql.get`SELECT 1 FROM achievement_consents AS consent
          JOIN restore_fence.achievement_issuances AS issuance USING (binding)
          WHERE consent.project_id = ${projectId} AND consent.evidence = ${evidence}`, 'forbidden');
        recordRevocation(evidence);
      });
    },
    stop(projectId, token) {
      requireThat(id(projectId));
      atomic(() => {
        const actor = readStaffSession(projectId, token, now());
        requireThat(actor.role === adminRole ||
          (actor.role === duties.operatorId && actor.staffId === currentProject(projectId)?.operatorId), 'forbidden');
        requireThat(sql.run`UPDATE restore_fence.achievement_projects SET stopped = 1 WHERE project_id = ${projectId}`.changes === 1,
          'forbidden');
      });
    },
  });

  function verify(token, input, role, operation) {
    const scope = readScope(input, true);
    const binding = bindingOf(scope);
    const obligation = obligationOf(scope);
    return atomic(() => {
      const at = now();
      staffActor(scope, token, at, role);
      const { issued_at: issuedAt } = liveGrant(scope, binding, at);
      requireThat(issuedAt !== null, 'unissued');
      requireThat(at >= issuedAt, 'not_yet_issued');
      const existing = sql.get`SELECT credited, binding = ${binding} AS same
        FROM restore_fence.achievement_credits WHERE obligation = ${obligation}`;
      if (existing) requireThat(existing.same, existing.credited ? 'already_credited' : 'already_reserved');
      return operation(obligation, binding, existing);
    });
  }

  return Object.freeze({
    reserve(token, input) {
      return verify(token, input, 'verifierId', (obligation, binding, existing) => {
        if (existing) return { status: existing.credited ? 'already_credited' : 'already_reserved' };
        sql.run`INSERT INTO restore_fence.achievement_credits (obligation, binding) VALUES (${obligation}, ${binding})`;
        return { status: 'reserved' };
      });
    },
    credit(token, input) {
      return verify(token, input, 'operatorId', (obligation, _binding, existing) => {
        requireThat(existing, 'not_reserved');
        if (existing.credited) return { status: 'already_credited' };
        sql.run`UPDATE restore_fence.achievement_credits SET credited = 1 WHERE obligation = ${obligation}`;
        return { status: 'credited' };
      });
    },
  });
}
