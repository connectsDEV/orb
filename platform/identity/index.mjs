import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { closeSync, openSync, rmSync } from 'node:fs';
import { backup, DatabaseSync } from 'node:sqlite';
import { advanceRestoreFence, attachRestoreFence, initializeWriteHistory, verifyRestoreFence } from './restore.mjs';
import { identityStores } from './store.mjs';

const administrator = 'project-administrator';
const delegatedRoles = new Set(['game-author', 'operator', 'sponsor', 'signer',
  'achievement-issuer', 'achievement-verifier', 'achievement-operator']);
const idPattern = /^[a-z][a-z0-9_-]{0,31}$/;
const secretPattern = /^(?:r_)?[A-Za-z0-9_-]{43}$/;
const newSecret = () => randomBytes(32).toString('base64url');
const credentialDigest = value => createHash('sha256').update(value).digest();
const inventoryGrantDigest = (projectId, source, grantId) => credentialDigest(JSON.stringify([projectId, source, grantId]));
const validCount = n => Number.isSafeInteger(n) && n >= 0;
const grantSources = new Set(['purchase', 'season-reward', 'creator']);
const grantKey = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(value);
const hex64 = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const payerId = value => typeof value === 'string' && /^G[A-Z2-7]{55}$/.test(value);
const storeFilename = value => typeof value === 'string' && value.length > 0 && value !== ':memory:' && !value.startsWith('file:');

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
  CREATE TABLE IF NOT EXISTS recovery_codes (
    credential BLOB PRIMARY KEY, source BLOB, purpose TEXT, expires_at INTEGER,
    CHECK ((source IS NULL AND purpose IS NULL AND expires_at IS NULL) OR
      (source IS NOT NULL AND purpose IS NOT NULL AND expires_at IS NOT NULL))
  ) STRICT;
  CREATE INDEX IF NOT EXISTS recovery_codes_source ON recovery_codes(source) WHERE source IS NOT NULL;
  CREATE INDEX IF NOT EXISTS recovery_codes_expiry ON recovery_codes(expires_at) WHERE expires_at IS NOT NULL;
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
    role TEXT NOT NULL CHECK (role IN (${[administrator, ...delegatedRoles].map(role => `'${role}'`).join(', ')})),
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
  CREATE TABLE IF NOT EXISTS inventory_claims (
    project_id TEXT NOT NULL REFERENCES projects(id), source TEXT NOT NULL,
    grant_digest BLOB NOT NULL, receipt_digest BLOB UNIQUE,
    PRIMARY KEY (project_id, source, grant_digest)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS inventory_grants (
    project_id TEXT NOT NULL, source TEXT NOT NULL, grant_digest BLOB NOT NULL,
    participant_id TEXT NOT NULL, item_id TEXT NOT NULL, quantity INTEGER NOT NULL,
    evidence TEXT, revision INTEGER NOT NULL,
    PRIMARY KEY (project_id, source, grant_digest),
    FOREIGN KEY (project_id, source, grant_digest) REFERENCES inventory_claims(project_id, source, grant_digest),
    FOREIGN KEY (project_id, participant_id) REFERENCES participants(project_id, id) ON DELETE CASCADE
  ) STRICT;
  CREATE INDEX IF NOT EXISTS inventory_grants_player ON inventory_grants(project_id, participant_id, item_id);
`;

function initializeSchema(db, sql) {
  const previousStaff = sql.get`SELECT sql FROM main.sqlite_schema WHERE type = 'table' AND name = 'staff'`;
  const legacyStaff = previousStaff && !previousStaff.sql.includes("'achievement-issuer'");
  if (legacyStaff) db.exec(`
    ALTER TABLE sessions RENAME TO legacy_staff_sessions;
    ALTER TABLE staff RENAME TO legacy_staff;
    DROP INDEX IF EXISTS sessions_participant;
    DROP INDEX IF EXISTS sessions_staff;
    DROP INDEX IF EXISTS sessions_expiry;
  `);
  const legacy = sql.get`SELECT 1 FROM pragma_table_info('inventory_claims') WHERE name = 'grant_id'`;
  if (legacy) db.exec(`
    ALTER TABLE inventory_claims RENAME TO legacy_inventory_claims;
    ALTER TABLE inventory_grants RENAME TO legacy_inventory_grants;
    DROP INDEX inventory_grants_player;
  `);
  db.exec(schema);
  if (legacyStaff) db.exec(`
    INSERT INTO staff SELECT id, project_id, role, credential FROM legacy_staff;
    INSERT INTO sessions SELECT credential, project_id, participant_id, staff_id, expires_at FROM legacy_staff_sessions;
    DROP TABLE legacy_staff_sessions;
    DROP TABLE legacy_staff;
  `);
  if (!legacy) return;
  for (const row of sql.iterate`SELECT c.*, g.participant_id, g.item_id, g.quantity, g.evidence, g.revision
    FROM legacy_inventory_claims c LEFT JOIN legacy_inventory_grants g USING (project_id, source, grant_id)`) {
    const { project_id: projectId, source, grant_id: grantId, receipt_digest: receiptDigest,
      participant_id: participantId, item_id: itemId, quantity, evidence, revision } = row;
    const grant = inventoryGrantDigest(projectId, source, grantId);
    sql.run`INSERT INTO inventory_claims VALUES (${projectId}, ${source}, ${grant}, ${receiptDigest})`;
    if (participantId !== null) sql.run`INSERT INTO inventory_grants VALUES
      (${projectId}, ${source}, ${grant}, ${participantId}, ${itemId}, ${quantity}, ${evidence}, ${revision})`;
  }
  db.exec('DROP TABLE legacy_inventory_grants; DROP TABLE legacy_inventory_claims;');
}

/** Open a private SQLite file for the trusted host. See README.md for the player and host interfaces. */
export function openIdentity({ storePath, sessionTtlMs = 300_000, clock = Date.now } = {}) {
  requireThat(storeFilename(storePath) && typeof clock === 'function' &&
    Number.isSafeInteger(sessionTtlMs) && sessionTtlMs > 0 && sessionTtlMs <= 900_000, 'malformed');
  const db = new DatabaseSync(storePath);
  const sql = db.createTagStore();
  try {
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA secure_delete = ON; PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL;');
    attachRestoreFence(db, sql, storePath, requireThat);
    atomic(() => {
      verifyRestoreFence(db, sql, requireThat);
      initializeSchema(db, sql);
      initializeWriteHistory(db, sql, bindGrant);
    });
  } catch (error) {
    db.close();
    throw error;
  }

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

  function readStaffSession(projectId, token, at) {
    requireThat(typeof projectId === 'string');
    const session = sql.get`SELECT staff.id AS staffId, staff.role FROM sessions JOIN staff ON staff.id = sessions.staff_id
      WHERE sessions.credential = ${digest(token)} AND sessions.project_id = ${projectId} AND sessions.expires_at > ${at}`;
    requireThat(session);
    return { staffId: session.staffId, role: session.role };
  }

  function staffSession(projectId, token, role, at) {
    requireThat(role === administrator || delegatedRoles.has(role));
    const actor = readStaffSession(projectId, token, at);
    requireThat(actor.role === role);
    return actor;
  }

  function participant(projectId, participantId) {
    requireThat(typeof projectId === 'string' && typeof participantId === 'string');
    const row = sql.get`SELECT p.revision, p.inventory, projects.item_ids FROM participants p
      JOIN projects ON projects.id = p.project_id WHERE p.project_id = ${projectId} AND p.id = ${participantId}`;
    requireThat(row);
    return row;
  }

  function hasItem(projectId, itemId) {
    if (typeof projectId !== 'string' || typeof itemId !== 'string' || !idPattern.test(itemId)) return false;
    const project = sql.get`SELECT item_ids FROM projects WHERE id = ${projectId}`;
    return !!project && JSON.parse(project.item_ids).includes(itemId);
  }

  function nextSaveRevision(participantId, current) {
    const high = sql.get`SELECT revision FROM restore_fence.save_revisions WHERE participant_id = ${participantId}`;
    const revision = Math.max(current, high?.revision ?? 0) + 1;
    requireThat(validCount(revision), 'limit');
    sql.run`INSERT INTO restore_fence.save_revisions VALUES (${participantId}, ${revision})
      ON CONFLICT(participant_id) DO UPDATE SET revision = excluded.revision`;
    return revision;
  }

  function bindGrant(grant, participantId, itemId, quantity, proof, receiptDigest) {
    const payload = credentialDigest(JSON.stringify([participantId, itemId, quantity, proof]));
    sql.run`INSERT INTO restore_fence.inventory_bindings VALUES (${grant}, ${payload}, ${receiptDigest})
      ON CONFLICT DO NOTHING`;
    requireThat(sql.get`SELECT 1 FROM restore_fence.inventory_bindings
      WHERE grant_digest = ${grant} AND payload_digest = ${payload}`, 'conflict');
  }

  function grantInventory(data, source) {
    const purchase = source === 'purchase';
    const required = ['projectId', 'participantId', 'grantId', 'itemId', 'quantity'];
    if (source !== 'creator') required.push('source');
    if (purchase) required.push('evidence');
    requireThat(hasFields(data, ...required), 'malformed');
    const { projectId, participantId, grantId, itemId, quantity, evidence } = data;
    requireThat(grantKey(grantId) && validCount(quantity) && quantity > 0, 'malformed');
    let proof = null;
    let receiptDigest = null;
    if (purchase) {
      requireThat(hasFields(evidence, 'receiptId', 'productPin', 'context', 'payer') && hex64(evidence.receiptId) &&
        hex64(evidence.productPin) && hex64(evidence.context) && payerId(evidence.payer), 'malformed');
      const { receiptId, productPin, context, payer } = evidence;
      proof = JSON.stringify({ receiptId, productPin, context, payer });
      receiptDigest = credentialDigest(receiptId);
    }
    const player = participant(projectId, participantId);
    // A retained claim must not reveal a caller-supplied ID, even after its live grant is deleted.
    const grant = inventoryGrantDigest(projectId, source, grantId);
    const previous = sql.get`SELECT g.participant_id, g.item_id, g.quantity, g.evidence, g.revision
      FROM inventory_claims c LEFT JOIN inventory_grants g USING (project_id, source, grant_digest)
      WHERE c.project_id = ${projectId} AND c.source = ${source} AND c.grant_digest = ${grant}`;
    if (previous) {
      requireThat(previous.participant_id === participantId && previous.item_id === itemId &&
        previous.quantity === quantity && previous.evidence === proof, 'conflict');
      return { status: 'duplicate', revision: previous.revision };
    }
    requireThat(JSON.parse(player.item_ids).includes(itemId), 'malformed');
    const inventory = JSON.parse(player.inventory);
    const balance = (Object.hasOwn(inventory, itemId) ? inventory[itemId] : 0) + quantity;
    requireThat(validCount(balance), 'limit');
    bindGrant(grant, participantId, itemId, quantity, proof, receiptDigest);
    const revision = nextSaveRevision(participantId, player.revision);
    inventory[itemId] = balance;
    const claim = sql.run`INSERT INTO inventory_claims VALUES (${projectId}, ${source}, ${grant}, ${receiptDigest})
      ON CONFLICT(receipt_digest) DO NOTHING`;
    requireThat(claim.changes === 1, 'conflict');
    sql.run`INSERT INTO inventory_grants VALUES
      (${projectId}, ${source}, ${grant}, ${participantId}, ${itemId}, ${quantity}, ${proof}, ${revision})`;
    sql.run`UPDATE participants SET inventory = ${JSON.stringify(inventory)}, revision = ${revision}
      WHERE project_id = ${projectId} AND id = ${participantId}`;
    return { status: 'granted', revision };
  }

  function getAccount(proof) {
    const account = sql.get`SELECT id FROM accounts WHERE recovery = ${proof}`;
    requireThat(account);
    return account.id;
  }

  function mintRecoveryCode(source = null, purpose = null, expiresAtMs = null) {
    for (;;) {
      const recoveryCode = `r_${newSecret()}`;
      const proof = credentialDigest(recoveryCode);
      const { changes } = sql.run`INSERT INTO recovery_codes VALUES (${proof}, ${source}, ${purpose}, ${expiresAtMs})
        ON CONFLICT(credential) DO NOTHING`;
      if (changes) return { recoveryCode, proof };
    }
  }

  // Keep the random digest reserved, but remove the link to the old proof and its purpose.
  function retireHandoffs(source) {
    sql.run`UPDATE recovery_codes SET source = NULL, purpose = NULL, expires_at = NULL WHERE source = ${source}`;
  }

  function claimRecoveryCode(replacementCode, source, purpose, at) {
    const proof = digest(replacementCode);
    requireThat(sql.get`SELECT credential FROM recovery_codes WHERE credential = ${proof}
      AND source = ${source} AND purpose = ${purpose} AND expires_at > ${at}`);
    retireHandoffs(source);
    return proof;
  }

  function dropPlayerSessions(participantId) {
    sql.run`UPDATE recovery_codes SET source = NULL, purpose = NULL, expires_at = NULL
      WHERE source IN (SELECT credential FROM sessions WHERE participant_id = ${participantId})`;
    sql.run`DELETE FROM sessions WHERE participant_id = ${participantId}`;
  }

  function getGuest(projectId, proof) {
    requireThat(typeof projectId === 'string');
    const guest = sql.get`SELECT id FROM participants WHERE project_id = ${projectId} AND recovery = ${proof}`;
    requireThat(guest);
    return guest.id;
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
        const { recoveryCode, proof } = mintRecoveryCode();
        sql.run`INSERT INTO participants (id, project_id, recovery) VALUES (${participantId}, ${projectId}, ${proof})`;
        return { ...issuePlayer(projectId, participantId, now()), recoveryCode };
      });
    },

    prepareRecoveryCode(projectId, credential, purpose) {
      return atomic(() => {
        const at = now();
        const source = digest(credential);
        switch (purpose) {
          case 'recover-guest':
            getGuest(projectId, source);
            break;
          case 'link-new-account': {
            const participantId = playerSession(projectId, credential, at);
            requireThat(sql.get`SELECT id FROM participants WHERE id = ${participantId} AND account_id IS NULL`);
            break;
          }
          case 'rotate-account-recovery':
            requireThat(projectId === null);
            getAccount(source);
            break;
          default:
            throw new IdentityError('consent_required');
        }
        sql.run`UPDATE recovery_codes SET source = NULL, purpose = NULL, expires_at = NULL WHERE expires_at <= ${at}`;
        const expiresAtMs = at + sessionTtlMs;
        const { recoveryCode } = mintRecoveryCode(source, purpose, expiresAtMs);
        return { recoveryCode, expiresAtMs };
      });
    },

    recoverGuest(projectId, recoveryCode, consent, replacementCode) {
      consentTo(consent, 'recover-guest');
      return atomic(() => {
        const at = now();
        const source = digest(recoveryCode);
        const participantId = getGuest(projectId, source);
        const replacement = claimRecoveryCode(replacementCode, source, 'recover-guest', at);
        sql.run`UPDATE participants SET recovery = ${replacement} WHERE id = ${participantId}`;
        dropPlayerSessions(participantId);
        advanceRestoreFence(sql);
        return issuePlayer(projectId, participantId, at);
      });
    },

    linkGuest(projectId, token, options) {
      consentTo(isMap(options) && options.consent, 'link-guest');
      const create = options.target === 'new-account';
      requireThat(create ? hasFields(options, 'consent', 'target', 'replacementCode') :
        options.target === 'existing-account' && hasFields(options, 'consent', 'target', 'recoveryCode'), 'malformed');
      return atomic(() => {
        const at = now();
        const participantId = playerSession(projectId, token, at);
        const guest = sql.get`SELECT recovery FROM participants WHERE id = ${participantId} AND account_id IS NULL`;
        requireThat(guest);
        let accountId;
        if (create) {
          accountId = randomUUID();
          const replacement = claimRecoveryCode(options.replacementCode, digest(token), 'link-new-account', at);
          sql.run`INSERT INTO accounts VALUES (${accountId}, ${replacement})`;
        } else {
          accountId = getAccount(digest(options.recoveryCode));
          requireThat(!sql.get`SELECT id FROM participants WHERE project_id = ${projectId} AND account_id = ${accountId}`, 'conflict');
        }
        retireHandoffs(guest.recovery);
        sql.run`UPDATE participants SET account_id = ${accountId}, recovery = NULL WHERE id = ${participantId}`;
        dropPlayerSessions(participantId);
        advanceRestoreFence(sql);
        return { ...issuePlayer(projectId, participantId, at), accountId };
      });
    },

    recoverAccount(projectId, recoveryCode, consent) {
      consentTo(consent, 'recover-account');
      return atomic(() => {
        requireThat(typeof projectId === 'string');
        const accountId = getAccount(digest(recoveryCode));
        const participant = sql.get`SELECT id FROM participants WHERE project_id = ${projectId} AND account_id = ${accountId}`;
        requireThat(participant);
        dropPlayerSessions(participant.id);
        advanceRestoreFence(sql);
        return { ...issuePlayer(projectId, participant.id, now()), accountId };
      });
    },

    openAccountSession(projectId, recoveryCode, consent) {
      consentTo(consent, 'open-account-session');
      return atomic(() => {
        requireThat(typeof projectId === 'string');
        const accountId = getAccount(digest(recoveryCode));
        const participant = sql.get`SELECT id FROM participants WHERE project_id = ${projectId} AND account_id = ${accountId}`;
        requireThat(participant);
        return issuePlayer(projectId, participant.id, now());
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
        const proof = digest(token);
        retireHandoffs(proof);
        sql.run`DELETE FROM sessions WHERE credential = ${proof}`;
        advanceRestoreFence(sql);
      });
    },

    deleteGuest(projectId, token, consent) {
      consentTo(consent, 'delete-guest');
      atomic(() => {
        const participantId = playerSession(projectId, token, now());
        const guest = sql.get`SELECT recovery FROM participants WHERE id = ${participantId} AND account_id IS NULL`;
        requireThat(guest);
        retireHandoffs(guest.recovery);
        dropPlayerSessions(participantId);
        sql.run`DELETE FROM participants WHERE id = ${participantId}`;
        advanceRestoreFence(sql);
      });
    },

    exportAccount(recoveryCode, consent) {
      consentTo(consent, 'export-account');
      return atomic(() => {
        const accountId = getAccount(digest(recoveryCode));
        const projects = sql.all`SELECT project_id, id, revision, progress, inventory FROM participants
          WHERE account_id = ${accountId} ORDER BY project_id`;
        return { accountId, projects: projects.map(row => ({ projectId: row.project_id, participantId: row.id, ...playerData(row) })) };
      });
    },

    deleteAccount(recoveryCode, consent) {
      consentTo(consent, 'delete-account');
      atomic(() => {
        const source = digest(recoveryCode);
        const accountId = getAccount(source);
        retireHandoffs(source);
        sql.run`DELETE FROM accounts WHERE id = ${accountId}`;
        advanceRestoreFence(sql);
      });
    },

    rotateAccountRecovery(recoveryCode, consent, replacementCode) {
      consentTo(consent, 'rotate-account-recovery');
      atomic(() => {
        const at = now();
        const source = digest(recoveryCode);
        const accountId = getAccount(source);
        const replacement = claimRecoveryCode(replacementCode, source, 'rotate-account-recovery', at);
        sql.run`UPDATE accounts SET recovery = ${replacement} WHERE id = ${accountId}`;
        sql.run`DELETE FROM sessions WHERE participant_id IN (SELECT id FROM participants WHERE account_id = ${accountId})`;
        advanceRestoreFence(sql);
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
        advanceRestoreFence(sql);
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
        advanceRestoreFence(sql);
      });
    },

    gamePlayer(projectId, token) {
      return { participantId: playerSession(projectId, token, now()) };
    },

    hasItem,

    savePlayer(projectId, token, expectedRevision, data) {
      requireThat(hasFields(data, 'progress', 'inventory'), 'malformed');
      return save(projectId, token, expectedRevision, data.progress, data);
    },

    saveProgress(projectId, token, expectedRevision, progress) {
      return save(projectId, token, expectedRevision, progress);
    },

    // Purchases must be independently verified by the trusted checkout host first.
    grantInventory(data) {
      requireThat(data?.source === 'purchase', 'forbidden');
      return atomic(() => grantInventory(data, 'purchase'));
    },

    grantCreatorInventory(projectId, token, data) {
      requireThat(hasFields(data, 'participantId', 'grantId', 'itemId', 'quantity'), 'malformed');
      return atomic(() => {
        staffSession(projectId, token, administrator, now());
        return grantInventory({ ...data, projectId }, 'creator');
      });
    },

    inventoryGrant(projectId, token, source, grantId) {
      requireThat(grantSources.has(source) && grantKey(grantId), 'malformed');
      requireThat(typeof projectId === 'string');
      const grant = inventoryGrantDigest(projectId, source, grantId);
      const row = sql.get`SELECT g.item_id, g.quantity, g.evidence, g.revision FROM inventory_grants g
        JOIN sessions s ON s.project_id = g.project_id AND s.participant_id = g.participant_id
        WHERE s.project_id = ${projectId} AND s.credential = ${digest(token)} AND s.expires_at > ${now()}
          AND g.source = ${source} AND g.grant_digest = ${grant}`;
      if (!row) {
        playerSession(projectId, token, now());
        return null;
      }
      const { item_id: itemId, quantity, evidence, revision } = row;
      return { source, grantId, itemId, quantity, evidence: evidence === null ? null : JSON.parse(evidence), revision };
    },

    async backup(destination) {
      requireThat(storeFilename(destination), 'malformed');
      closeSync(openSync(destination, 'wx', 0o600));
      try {
        await backup(db, destination);
      } catch (error) {
        rmSync(destination, { force: true });
        throw error;
      }
    },

    close() { db.close(); },
  });

  function save(projectId, token, expectedRevision, values, replacement) {
    requireThat(validCount(expectedRevision) && expectedRevision < Number.MAX_SAFE_INTEGER, 'malformed');
    return atomic(() => {
      const participantId = playerSession(projectId, token, now());
      const project = sql.get`SELECT progress_keys, item_ids FROM projects WHERE id = ${projectId}`;
      const progress = counts(values, JSON.parse(project.progress_keys), 0);
      const row = sql.get`SELECT revision FROM participants WHERE id = ${participantId}`;
      requireThat(row.revision === expectedRevision, 'stale');
      const nextRevision = nextSaveRevision(participantId, expectedRevision);
      if (replacement) {
        const inventory = counts(replacement.inventory, JSON.parse(project.item_ids), 1);
        const current = sql.get`SELECT inventory FROM participants WHERE id = ${participantId}`;
        const before = JSON.parse(current.inventory);
        const after = JSON.parse(inventory);
        for (const { item_id: itemId } of sql.iterate`SELECT DISTINCT item_id FROM inventory_grants
          WHERE project_id = ${projectId} AND participant_id = ${participantId}`) {
          requireThat(Object.hasOwn(after, itemId) && after[itemId] === before[itemId], 'forbidden');
        }
        sql.run`UPDATE participants SET revision = ${nextRevision}, progress = ${progress}, inventory = ${inventory}
          WHERE id = ${participantId}`;
      } else {
        sql.run`UPDATE participants SET revision = ${nextRevision}, progress = ${progress} WHERE id = ${participantId}`;
      }
      return nextRevision;
    });
  }

  const identity = Object.freeze({ players, host });
  identityStores.set(identity, { atomic, now, sql, exec: statement => db.exec(statement), readStaffSession, staffSession, playerSession,
    fenceRestore: () => advanceRestoreFence(sql),
    grantSeasonReward: data => grantInventory({ ...data, source: 'season-reward' }, 'season-reward') });
  return identity;
}
