import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const administrator = 'project-administrator';
const delegatedRoles = new Set(['game-author', 'operator', 'sponsor', 'signer']);
const idPattern = /^[a-z][a-z0-9_-]{0,31}$/;
const secretPattern = /^[A-Za-z0-9_-]{43}$/;
const newSecret = () => randomBytes(32).toString('base64url');
const credentialDigest = value => createHash('sha256').update(value).digest();
const validCount = n => Number.isSafeInteger(n) && n >= 0;

export class IdentityError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

function requireThat(condition, code = 'forbidden') {
  if (!condition) throw new IdentityError(code);
}

function consentTo(actual, purpose) {
  requireThat(actual === purpose, 'consent_required');
}

function digest(secret) {
  requireThat(typeof secret === 'string' && secretPattern.test(secret));
  return credentialDigest(secret);
}

function isMap(value) {
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasFields(value, ...fields) {
  return isMap(value) && Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key));
}

function fieldList(values) {
  requireThat(Array.isArray(values) && values.length <= 128, 'malformed');
  const keys = new Set(values);
  requireThat(keys.size === values.length && [...keys].every(key => typeof key === 'string' && idPattern.test(key)), 'malformed');
  return JSON.stringify(values);
}

function counts(value, keys, min) {
  requireThat(isMap(value), 'malformed');
  const entries = Object.entries(value);
  requireThat(entries.length <= keys.length && entries.every(([id, amount]) =>
    keys.includes(id) && validCount(amount) && amount >= min), 'malformed');
  return JSON.stringify(Object.fromEntries(entries));
}

function playerData(row) {
  return { revision: row.revision, progress: JSON.parse(row.progress), inventory: JSON.parse(row.inventory) };
}

const schema = `
  CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY, progress_keys TEXT NOT NULL, item_ids TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS accounts (
    id TEXT PRIMARY KEY, recovery BLOB NOT NULL UNIQUE
  ) STRICT;
  CREATE TABLE IF NOT EXISTS participants (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
    account_id TEXT REFERENCES accounts(id) ON DELETE CASCADE, recovery BLOB UNIQUE,
    revision INTEGER NOT NULL DEFAULT 0, progress TEXT NOT NULL DEFAULT '{}', inventory TEXT NOT NULL DEFAULT '{}',
    UNIQUE (project_id, account_id), UNIQUE (project_id, id),
    CHECK ((account_id IS NULL) <> (recovery IS NULL))
  ) STRICT;
  CREATE INDEX IF NOT EXISTS participants_account ON participants(account_id);
  CREATE TABLE IF NOT EXISTS staff (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
    role TEXT NOT NULL CHECK (role IN ('project-administrator', 'game-author', 'operator', 'sponsor', 'signer')),
    credential BLOB NOT NULL UNIQUE, UNIQUE (project_id, id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS sessions (
    credential BLOB PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
    participant_id TEXT, staff_id TEXT, expires_at INTEGER NOT NULL,
    FOREIGN KEY (project_id, participant_id) REFERENCES participants(project_id, id) ON DELETE CASCADE,
    FOREIGN KEY (project_id, staff_id) REFERENCES staff(project_id, id) ON DELETE CASCADE,
    CHECK ((participant_id IS NULL) <> (staff_id IS NULL))
  ) STRICT;
  CREATE INDEX IF NOT EXISTS sessions_participant ON sessions(participant_id);
  CREATE INDEX IF NOT EXISTS sessions_staff ON sessions(staff_id);
  CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions(expires_at);
`;

/** Open a private SQLite file for the trusted host. See README.md for the player and host interfaces. */
export function openIdentity({ storePath, sessionTtlMs = 300_000, clock = Date.now } = {}) {
  requireThat(typeof storePath === 'string' && storePath.length > 0 && storePath !== ':memory:' && !storePath.startsWith('file:') &&
    typeof clock === 'function' && Number.isSafeInteger(sessionTtlMs) && sessionTtlMs > 0 && sessionTtlMs <= 900_000, 'malformed');
  const db = new DatabaseSync(storePath);
  try {
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA secure_delete = ON; PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL;');
    db.exec(`BEGIN IMMEDIATE; ${schema} COMMIT;`);
  } catch (error) {
    db.close();
    throw error;
  }
  const sql = db.createTagStore();

  function now() {
    const value = clock();
    requireThat(validCount(value) && Number.isSafeInteger(value + sessionTtlMs), 'invalid_clock');
    return value;
  }

  function atomic(action) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function issueSession(projectId, at, participantId, staffId) {
    const sessionToken = newSecret();
    const expiresAtMs = at + sessionTtlMs;
    sql.run`DELETE FROM sessions WHERE expires_at <= ${at}`;
    sql.run`INSERT INTO sessions VALUES (${credentialDigest(sessionToken)}, ${projectId}, ${participantId}, ${staffId}, ${expiresAtMs})`;
    return { sessionToken, expiresAtMs };
  }

  function playerSession(projectId, token, at) {
    requireThat(typeof projectId === 'string');
    const session = sql.get`SELECT participant_id FROM sessions WHERE credential = ${digest(token)}
      AND project_id = ${projectId} AND expires_at > ${at} AND participant_id IS NOT NULL`;
    requireThat(session);
    return session.participant_id;
  }

  function staffSession(projectId, token, role, at) {
    requireThat(typeof projectId === 'string' && (role === administrator || delegatedRoles.has(role)));
    const session = sql.get`SELECT staff.id FROM sessions JOIN staff ON staff.id = sessions.staff_id
      WHERE sessions.credential = ${digest(token)} AND sessions.project_id = ${projectId}
      AND sessions.expires_at > ${at} AND staff.role = ${role}`;
    requireThat(session);
    return { staffId: session.id, role };
  }

  function getAccount(recoveryCode) {
    const account = sql.get`SELECT id FROM accounts WHERE recovery = ${digest(recoveryCode)}`;
    requireThat(account);
    return account.id;
  }

  function dropPlayerSessions(participantId) {
    sql.run`DELETE FROM sessions WHERE participant_id = ${participantId}`;
  }

  function issuePlayer(projectId, participantId, at) {
    return { participantId, ...issueSession(projectId, at, participantId, null) };
  }

  function newStaff(projectId, role) {
    const staffId = randomUUID();
    const credential = newSecret();
    sql.run`INSERT INTO staff VALUES (${staffId}, ${projectId}, ${role}, ${credentialDigest(credential)})`;
    return { staffId, role, credential };
  }

  const players = Object.freeze({
    createGuest(projectId) {
      return atomic(() => {
        requireThat(typeof projectId === 'string' && sql.get`SELECT id FROM projects WHERE id = ${projectId}`);
        const participantId = randomUUID();
        const recoveryCode = newSecret();
        sql.run`INSERT INTO participants (id, project_id, recovery) VALUES
          (${participantId}, ${projectId}, ${credentialDigest(recoveryCode)})`;
        return { ...issuePlayer(projectId, participantId, now()), recoveryCode };
      });
    },

    recoverGuest(projectId, recoveryCode, consent) {
      consentTo(consent, 'recover-guest');
      return atomic(() => {
        requireThat(typeof projectId === 'string');
        const participant = sql.get`SELECT id FROM participants WHERE project_id = ${projectId} AND recovery = ${digest(recoveryCode)}`;
        requireThat(participant);
        const replacement = newSecret();
        sql.run`UPDATE participants SET recovery = ${credentialDigest(replacement)} WHERE id = ${participant.id}`;
        dropPlayerSessions(participant.id);
        return { ...issuePlayer(projectId, participant.id, now()), recoveryCode: replacement };
      });
    },

    linkGuest(projectId, token, options) {
      consentTo(isMap(options) && options.consent, 'link-guest');
      const create = options.target === 'new-account';
      requireThat(create ? hasFields(options, 'consent', 'target') :
        options.target === 'existing-account' && hasFields(options, 'consent', 'target', 'recoveryCode'), 'malformed');
      return atomic(() => {
        const at = now();
        const participantId = playerSession(projectId, token, at);
        requireThat(sql.get`SELECT id FROM participants WHERE id = ${participantId} AND account_id IS NULL`);
        let accountId;
        let recoveryCode;
        if (create) {
          accountId = randomUUID();
          recoveryCode = newSecret();
          sql.run`INSERT INTO accounts VALUES (${accountId}, ${credentialDigest(recoveryCode)})`;
        } else {
          accountId = getAccount(options.recoveryCode);
          requireThat(!sql.get`SELECT id FROM participants WHERE project_id = ${projectId} AND account_id = ${accountId}`, 'conflict');
        }
        sql.run`UPDATE participants SET account_id = ${accountId}, recovery = NULL WHERE id = ${participantId}`;
        dropPlayerSessions(participantId);
        const session = issuePlayer(projectId, participantId, at);
        return create ? { ...session, accountId, recoveryCode } : { ...session, accountId };
      });
    },

    recoverAccount(projectId, recoveryCode, consent) {
      consentTo(consent, 'recover-account');
      return atomic(() => {
        requireThat(typeof projectId === 'string');
        const accountId = getAccount(recoveryCode);
        const participant = sql.get`SELECT id FROM participants WHERE project_id = ${projectId} AND account_id = ${accountId}`;
        requireThat(participant);
        dropPlayerSessions(participant.id);
        return { ...issuePlayer(projectId, participant.id, now()), accountId };
      });
    },

    readPlayer(projectId, token) {
      requireThat(typeof projectId === 'string');
      const row = sql.get`SELECT p.revision, p.progress, p.inventory FROM sessions s JOIN participants p ON p.id = s.participant_id
        WHERE s.credential = ${digest(token)} AND s.project_id = ${projectId} AND s.expires_at > ${now()}`;
      requireThat(row);
      return playerData(row);
    },

    revokeSession(projectId, token) {
      atomic(() => {
        playerSession(projectId, token, now());
        sql.run`DELETE FROM sessions WHERE credential = ${digest(token)}`;
      });
    },

    deleteGuest(projectId, token, consent) {
      consentTo(consent, 'delete-guest');
      atomic(() => {
        const participantId = playerSession(projectId, token, now());
        requireThat(sql.run`DELETE FROM participants WHERE id = ${participantId} AND account_id IS NULL`.changes === 1);
      });
    },

    exportAccount(recoveryCode, consent) {
      consentTo(consent, 'export-account');
      return atomic(() => {
        const accountId = getAccount(recoveryCode);
        const projects = sql.all`SELECT project_id, id, revision, progress, inventory FROM participants
          WHERE account_id = ${accountId} ORDER BY project_id`;
        return { accountId, projects: projects.map(row => ({ projectId: row.project_id, participantId: row.id, ...playerData(row) })) };
      });
    },

    deleteAccount(recoveryCode, consent) {
      consentTo(consent, 'delete-account');
      atomic(() => {
        const accountId = getAccount(recoveryCode);
        sql.run`DELETE FROM accounts WHERE id = ${accountId}`;
      });
    },

    rotateAccountRecovery(recoveryCode, consent) {
      consentTo(consent, 'rotate-account-recovery');
      return atomic(() => {
        const accountId = getAccount(recoveryCode);
        const replacement = newSecret();
        sql.run`UPDATE accounts SET recovery = ${credentialDigest(replacement)} WHERE id = ${accountId}`;
        sql.run`DELETE FROM sessions WHERE participant_id IN (SELECT id FROM participants WHERE account_id = ${accountId})`;
        return { recoveryCode: replacement };
      });
    },
  });

  const host = Object.freeze({
    createProject(fields) {
      requireThat(hasFields(fields, 'progressKeys', 'itemIds'), 'malformed');
      const progressKeys = fieldList(fields.progressKeys);
      const itemIds = fieldList(fields.itemIds);
      return atomic(() => {
        const projectId = randomUUID();
        sql.run`INSERT INTO projects VALUES (${projectId}, ${progressKeys}, ${itemIds})`;
        return { projectId, administrator: newStaff(projectId, administrator) };
      });
    },

    openStaffSession(projectId, credential) {
      return atomic(() => {
        requireThat(typeof projectId === 'string');
        const staff = sql.get`SELECT id, role FROM staff WHERE project_id = ${projectId} AND credential = ${digest(credential)}`;
        requireThat(staff);
        return { staffId: staff.id, role: staff.role, ...issueSession(projectId, now(), null, staff.id) };
      });
    },

    grantRole(projectId, token, role) {
      return atomic(() => {
        staffSession(projectId, token, administrator, now());
        requireThat(delegatedRoles.has(role));
        return newStaff(projectId, role);
      });
    },

    revokeRole(projectId, token, staffId) {
      atomic(() => {
        staffSession(projectId, token, administrator, now());
        requireThat(typeof staffId === 'string' && sql.run`DELETE FROM staff WHERE id = ${staffId}
          AND project_id = ${projectId} AND role <> ${administrator}`.changes === 1);
      });
    },

    requireRole(projectId, token, role) {
      return staffSession(projectId, token, role, now());
    },

    revokeStaffSession(projectId, token) {
      atomic(() => {
        const at = now();
        requireThat(typeof projectId === 'string' && sql.run`DELETE FROM sessions WHERE credential = ${digest(token)}
          AND project_id = ${projectId} AND staff_id IS NOT NULL AND expires_at > ${at}`.changes === 1);
      });
    },

    gamePlayer(projectId, token) {
      return { participantId: playerSession(projectId, token, now()) };
    },

    savePlayer(projectId, token, expectedRevision, data) {
      requireThat(validCount(expectedRevision) && expectedRevision < Number.MAX_SAFE_INTEGER &&
        hasFields(data, 'progress', 'inventory'), 'malformed');
      return atomic(() => {
        const participantId = playerSession(projectId, token, now());
        const project = sql.get`SELECT progress_keys, item_ids FROM projects WHERE id = ${projectId}`;
        const progress = counts(data.progress, JSON.parse(project.progress_keys), 0);
        const inventory = counts(data.inventory, JSON.parse(project.item_ids), 1);
        const nextRevision = expectedRevision + 1;
        requireThat(sql.run`UPDATE participants SET revision = ${nextRevision}, progress = ${progress}, inventory = ${inventory}
          WHERE id = ${participantId} AND revision = ${expectedRevision}`.changes === 1, 'stale');
        return nextRevision;
      });
    },

    close() { db.close(); },
  });

  return Object.freeze({ players, host });
}
