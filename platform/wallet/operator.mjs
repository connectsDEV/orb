import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { artifactRoot } from '../local-artifacts.mjs';
import { readInspectionScope } from './capture.mjs';
import { hashPattern, requireDigest } from './policy.mjs';

const roles = ['owner', 'holder', 'operator', 'observer'];
const terms = ['grantId', 'obligation', 'operation', 'artifact', 'recipient', 'units', 'fees', 'expiresAt'];
const identifier = /^[a-zA-Z0-9._:-]{1,100}$/;
const maxAmount = (1n << 63n) - 1n;
const digest = (value) => createHash('sha256').update(value).digest('hex');
const matches = (value, pattern) => typeof value === 'string' && pattern.test(value);

class PreflightDenial extends Error {}
function insist(condition, reason) {
  if (!condition) throw new PreflightDenial(`Wallet preflight: ${reason}.`);
}

function values(value, keys, reason) {
  insist(value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Reflect.ownKeys(value).length === keys.length, reason);
  return keys.map(key => {
    const field = Object.getOwnPropertyDescriptor(value, key);
    insist(field && Object.hasOwn(field, 'value'), reason);
    return field.value;
  });
}

function amount(value) {
  if (typeof value !== 'string' || value.length > 19 || !/^(0|[1-9][0-9]*)$/.test(value)) return null;
  const number = BigInt(value);
  return number <= maxAmount ? number : null;
}

function plainFile(path) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  insist(!info || (info.isFile() && info.nlink === 1), 'an ordinary single-link journal file is required');
}

async function journalPath(path) {
  insist(typeof path === 'string' && isAbsolute(path), 'an absolute local journal path is required');
  const name = basename(path);
  const device = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i;
  insist(name && name !== '.' && name !== '..' && !/[:\\\x00-\x1f]/.test(name) && !/[/\\]$/.test(path) &&
    (process.platform !== 'win32' || (!/[<>"|?*]|[ .]$/.test(name) && !device.test(name))),
  'an ordinary local journal filename is required');
  const file = join(await artifactRoot(dirname(path)), name);
  plainFile(file);
  return file;
}

// This journal records synthetic controls, never authorization to sign or dispatch.
export async function openWalletPreflight(options) {
  const [path, scopeBytes, approvedScopeDigest, principals, limits, clock] = values(options,
    ['path', 'scopeBytes', 'approvedScopeDigest', 'principals', 'limits', 'clock'], 'invalid open options');
  const [owner, holder, operator, observer] = values(principals, roles, 'invalid principals');
  insist([owner, holder, operator, observer].every(actor => actor !== null && typeof actor === 'object') &&
    new Set([owner, holder, operator, observer]).size === roles.length, 'distinct object principals are required');
  const [unitLimit, feeLimit] = values(limits, ['units', 'fees'], 'invalid limits');
  const maxUnits = amount(unitLimit);
  const maxFees = amount(feeLimit);
  insist(maxUnits !== null && maxUnits > 0n && maxFees !== null && maxFees > 0n, 'invalid limits');
  insist(typeof clock === 'function', 'a trusted clock is required');
  insist(scopeBytes instanceof Uint8Array && scopeBytes.length <= 8192 && matches(approvedScopeDigest, hashPattern),
    'approved wallet inspection scope bytes are required');

  const recipientDigest = address => digest(`wallet-preflight-recipient/1:${approvedScopeDigest}:${address}`);
  const file = await journalPath(path);
  const db = new DatabaseSync(file, { timeout: 5000 });
  const sql = statement => db.prepare(statement);
  let closed = false;
  const seal = () => sql('SELECT * FROM wallet_preflight_scope_v1 WHERE singleton = 1').get();

  function wallTime() {
    const now = clock();
    insist(Number.isSafeInteger(now), 'invalid trusted clock');
    return Math.max(now, Date.now());
  }

  function transaction(run) {
    insist(!closed, 'journal is closed');
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = run();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  }

  let scope;
  try {
    plainFile(file);
    const location = realpathSync.native(file);
    db.exec('PRAGMA synchronous = FULL');
    const enrolled = sql("SELECT 1 FROM sqlite_schema WHERE name = 'wallet_preflight_scope_v1'").get() && seal();
    let profile;
    if (enrolled) {
      // An expired, already-enrolled scope can only reopen its exact journal for recovery.
      await requireDigest(scopeBytes, approvedScopeDigest, 'Wallet preflight scope');
    } else {
      let checked;
      try { checked = await readInspectionScope(scopeBytes, approvedScopeDigest); }
      catch (error) {
        if (!(error instanceof SyntaxError || error instanceof TypeError)) throw error;
        insist(false, 'invalid wallet inspection scope');
      }
      insist(checked.role === 'holder', 'an approved holder scope is required');
      profile = { expiresAt: checked.expiresAt, recipient: recipientDigest(checked.holders.find(address => address !== checked.holder)) };
    }

    scope = transaction(() => {
      db.exec(`CREATE TABLE IF NOT EXISTS wallet_preflight_scope_v1 (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1), location TEXT NOT NULL, scope TEXT NOT NULL,
        expires_at INTEGER NOT NULL, recipient TEXT NOT NULL, unit_limit TEXT NOT NULL, fee_limit TEXT NOT NULL,
        seen_at INTEGER NOT NULL, stopped INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE TABLE IF NOT EXISTS wallet_preflight_grant_v1 (
        id TEXT PRIMARY KEY, obligation TEXT NOT NULL, binding TEXT NOT NULL UNIQUE,
        units INTEGER NOT NULL, fees INTEGER NOT NULL, expires_at INTEGER NOT NULL,
        phase TEXT NOT NULL DEFAULT 'proposed', claimed INTEGER NOT NULL DEFAULT 0, evidence TEXT UNIQUE
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS wallet_preflight_claim_v1
        ON wallet_preflight_grant_v1 (obligation) WHERE claimed = 1;
      CREATE INDEX IF NOT EXISTS wallet_preflight_phase_v1 ON wallet_preflight_grant_v1 (phase);`);
      const saved = seal();
      const now = wallTime();
      if (saved) {
        insist(saved.location === location, 'journal belongs to a different path');
        insist(saved.scope === approvedScopeDigest && saved.unit_limit === unitLimit && saved.fee_limit === feeLimit,
          'journal scope or limits do not match');
        sql('UPDATE wallet_preflight_scope_v1 SET seen_at = max(seen_at, ?) WHERE singleton = 1').run(now);
        return saved;
      }
      insist(profile && now < profile.expiresAt, 'wallet inspection authority expired');
      sql(`INSERT INTO wallet_preflight_scope_v1
        (singleton, location, scope, expires_at, recipient, unit_limit, fee_limit, seen_at)
        VALUES (1, ?, ?, ?, ?, ?, ?, ?)`).run(location, approvedScopeDigest, profile.expiresAt, profile.recipient,
        unitLimit, feeLimit, now);
      return seal();
    });
  } catch (error) {
    db.close();
    throw error;
  }

  function act(run) {
    let denial;
    const result = transaction(() => {
      const state = sql(`UPDATE wallet_preflight_scope_v1 SET seen_at = max(seen_at, ?)
        WHERE singleton = 1 RETURNING seen_at AS now, stopped`).get(wallTime());
      // Request denials precede any transition. Keep the observed time even on denial.
      try { return run(state); }
      catch (error) {
        if (!(error instanceof PreflightDenial)) throw error;
        denial = error;
      }
    });
    if (denial) throw denial;
    return result;
  }

  function checkedRequest(request) {
    const fields = values(request, terms, 'invalid request');
    const [id, obligation, operation, artifact, recipient, units, fees, expiresAt] = fields;
    const quantity = amount(units);
    const fee = amount(fees);
    insist(matches(id, identifier) && matches(obligation, identifier) && id !== obligation &&
      matches(operation, hashPattern) && matches(artifact, hashPattern) && operation !== artifact &&
      typeof recipient === 'string' && recipient.length === 56 && recipientDigest(recipient) === scope.recipient &&
      quantity !== null && quantity > 0n && fee !== null && Number.isSafeInteger(expiresAt) && expiresAt <= scope.expires_at,
    'invalid request');
    return { id, obligation, quantity, fee, expiresAt,
      binding: digest(JSON.stringify(['wallet-preflight/1', approvedScopeDigest, ...fields])) };
  }

  const grantRow = id => sql('SELECT binding, phase FROM wallet_preflight_grant_v1 WHERE id = ?').get(id);
  function current(state, request) {
    insist(!state.stopped, 'journal is stopped');
    insist(state.now < request.expiresAt, 'wallet preflight authority expired');
    insist(!sql("SELECT 1 FROM wallet_preflight_grant_v1 WHERE phase = 'unknown' LIMIT 1").get(),
      'an unknown obligation requires reconciliation');
  }
  function matching(request, phase) {
    const row = grantRow(request.id);
    insist(row?.binding === request.binding && row.phase === phase, 'no exact matching grant in the required phase');
  }
  function exposure(now) {
    return sql(`SELECT count(*) FILTER (WHERE phase = 'reserved') AS reserved,
      count(*) FILTER (WHERE phase = 'unknown') AS unknown,
      CAST(coalesce(sum(units), 0) AS TEXT) AS units, CAST(coalesce(sum(fees), 0) AS TEXT) AS fees
      FROM wallet_preflight_grant_v1 WHERE phase IN ('unknown', 'applied', 'not-applied')
        OR (phase = 'reserved' AND expires_at > ?)`).get(now);
  }

  return Object.freeze({
    grant(actor, request) {
      insist(actor === owner, 'wrong principal');
      const checked = checkedRequest(request);
      const { id, obligation, binding, quantity, fee, expiresAt } = checked;
      return act(state => {
        current(state, checked);
        insist(!grantRow(id), 'grant identity already used');
        sql(`INSERT INTO wallet_preflight_grant_v1 (id, obligation, binding, units, fees, expires_at)
          VALUES (?, ?, ?, ?, ?, ?)`).run(id, obligation, binding, quantity, fee, expiresAt);
        return { binding, phase: 'proposed' };
      });
    },
    reserve(actor, request) {
      insist(actor === holder, 'wrong principal');
      const checked = checkedRequest(request);
      return act(state => {
        current(state, checked);
        matching(checked, 'proposed');
        insist(!sql('SELECT 1 FROM wallet_preflight_grant_v1 WHERE obligation = ? AND claimed = 1').get(checked.obligation),
          'obligation already claimed');
        const { units, fees } = exposure(state.now);
        insist(BigInt(units) + checked.quantity <= maxUnits && BigInt(fees) + checked.fee <= maxFees,
          'cumulative exposure exceeds limits');
        sql("UPDATE wallet_preflight_grant_v1 SET phase = 'reserved', claimed = 1 WHERE id = ?").run(checked.id);
        return { binding: checked.binding, phase: 'reserved' };
      });
    },
    begin(actor, request) {
      insist(actor === operator, 'wrong principal');
      const checked = checkedRequest(request);
      return act(state => {
        current(state, checked);
        matching(checked, 'reserved');
        // Loss of the return value leaves the same durable unknown; never retry the handoff.
        sql("UPDATE wallet_preflight_grant_v1 SET phase = 'unknown' WHERE id = ?").run(checked.id);
        return { binding: checked.binding, phase: 'unknown' };
      });
    },
    stop(actor) {
      insist(actor === owner || actor === holder, 'wrong principal');
      return act(() => {
        sql('UPDATE wallet_preflight_scope_v1 SET stopped = 1 WHERE singleton = 1').run();
        sql("UPDATE wallet_preflight_grant_v1 SET phase = 'void' WHERE phase IN ('proposed', 'reserved')").run();
      });
    },
    reconcile(actor, report) {
      insist(actor === observer, 'wrong principal');
      const [obligation, binding, outcome, evidence] = values(report,
        ['obligation', 'binding', 'outcome', 'evidence'], 'invalid reconciliation');
      insist(matches(obligation, identifier) && matches(binding, hashPattern) && matches(evidence, hashPattern) &&
        (outcome === 'applied' || outcome === 'not-applied'), 'invalid reconciliation');
      return act(() => {
        const row = sql('SELECT obligation, phase FROM wallet_preflight_grant_v1 WHERE binding = ?').get(binding);
        insist(row?.obligation === obligation && row.phase === 'unknown', 'no exact matching unknown obligation');
        insist(!sql('SELECT 1 FROM wallet_preflight_grant_v1 WHERE evidence = ?').get(evidence), 'evidence already used');
        sql('UPDATE wallet_preflight_grant_v1 SET phase = ?, evidence = ? WHERE binding = ?').run(outcome, evidence, binding);
      });
    },
    inspect(actor) {
      insist(actor === observer || actor === operator, 'wrong principal');
      return act(({ now, stopped }) => ({ activation: 'held', stopped: Boolean(stopped), ...exposure(now) }));
    },
    close() {
      if (!closed) {
        db.close();
        closed = true;
      }
    },
  });
}
