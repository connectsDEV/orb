import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const hour = 60 * 60 * 1000;
const token = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(value);
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const units = value => typeof value === 'string' && /^(0|[1-9][0-9]{0,38})$/.test(value);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const exact = (value, keys) => object(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const clock = value => Number.isSafeInteger(value) && value > 0;
const digest = text => createHash('sha256').update(text).digest('hex');
const feeCap = action => BigInt(action.maxInclusionFee) + BigInt(action.maxResourceFee);
const seconds = now => BigInt(Math.floor(now / 1000));
const anchor = value => exact(value, ['ledger', 'ledgerHash']) && units(value.ledger) && value.ledger !== '0' && hash(value.ledgerHash);
const sameAnchor = (a, b) => a.ledger === b.ledger && a.ledgerHash === b.ledgerHash;
const evidenceFields = ['network', 'resetAnchor', 'outcome', 'transactionHash', 'signer', 'feePayer', 'recipient', 'asset',
  'amount', 'fees', 'evidenceDigest', 'ledger', 'ledgerHash', 'ledgerTime'];
const pinKinds = new Set(['authorization', 'opening', 'closing', 'cut']);

export class JournalError extends Error {
  constructor(code, reason) {
    super(`Testnet journal: ${reason}`);
    this.name = 'JournalError';
    this.code = code;
  }
}

function requireCondition(valid, reason, code = 'conflict') {
  if (!valid) throw new JournalError(code, reason);
}

function utc(value) {
  const millis = typeof value === 'string' ? Date.parse(value) : NaN;
  requireCondition(clock(millis) && new Date(millis).toISOString() === value, 'invalid approval timestamp');
  return millis;
}

function limits(value) {
  requireCondition(exact(value, ['runs', 'assets', 'fees', 'usdMicros']) && Number.isSafeInteger(value.runs) && value.runs > 0 &&
    object(value.assets) && Object.keys(value.assets).length > 0 && units(value.fees) && value.usdMicros === '0', 'invalid exposure limits');
  const assets = new Map(Object.entries(value.assets).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  for (const [asset, amount] of assets) requireCondition(token(asset) && units(amount), 'invalid asset limit');
  return { runs: value.runs, assets: Object.fromEntries(assets), fees: value.fees, usdMicros: value.usdMicros };
}

function add(cost, asset, amount, fees) {
  cost.assets.set(asset, (cost.assets.get(asset) ?? 0n) + BigInt(amount));
  cost.fees += BigInt(fees);
}

function within(cost, ceiling) {
  return cost.fees <= BigInt(ceiling.fees) && [...cost.assets].every(([asset, amount]) =>
    Object.hasOwn(ceiling.assets, asset) && amount <= BigInt(ceiling.assets[asset]));
}

function approved(review, grant, now) {
  requireCondition(object(review) && object(grant) && clock(now) && token(grant.id) && hash(grant.reviewHash) && hash(grant.preparedHash),
    'invalid reservation input');
  const encoded = JSON.stringify(review);
  requireCondition(digest(encoded) === grant.reviewHash, 'review digest changed');
  requireCondition(token(review.projectId) && token(review.exercise) && typeof review.network === 'string' &&
    review.network.length > 0 && review.network.length <= 200 && anchor(review.resetAnchor), 'invalid reviewed project or epoch');
  const issuedAt = utc(review.issuedAt);
  const expiresAt = Math.min(utc(review.expiresAt), utc(grant.expiresAt));
  requireCondition(issuedAt < expiresAt, 'invalid approval period');
  requireCondition(issuedAt <= now && now < expiresAt, 'approval is not current', 'held');
  const projectLimits = limits(review.limits);
  const envelope = limits(grant.limits);
  requireCondition(envelope.runs === 1 && BigInt(envelope.fees) <= BigInt(projectLimits.fees) &&
    Object.entries(envelope.assets).every(([asset, amount]) => Object.hasOwn(projectLimits.assets, asset) &&
      BigInt(amount) <= BigInt(projectLimits.assets[asset])), 'grant exceeds project limits');
  const identities = object(review.roles) ? Object.values(review.roles) : [];
  const roles = new Set(identities);
  requireCondition(roles.size > 0 && roles.size === identities.length && identities.every(token), 'invalid reviewed roles');
  requireCondition(Array.isArray(review.actions) && review.actions.length > 0, 'no reviewed actions');
  const obligations = new Set();
  const cost = { assets: new Map(), fees: 0n };
  for (const action of review.actions) {
    requireCondition(object(action) && token(action.obligation) && !obligations.has(action.obligation) && token(action.kind) &&
      token(action.recipient) && token(action.asset) && object(action.intent) &&
      [action.amount, action.maxInclusionFee, action.maxResourceFee, action.minLedger, action.maxLedger,
        action.minTime, action.maxTime].every(units), 'invalid reviewed action');
    requireCondition(action.kind === 'fund' ? action.signer === null && action.feePayer === null && roles.has(action.recipient) :
      roles.has(action.signer) && roles.has(action.feePayer), 'action identity is not reviewed');
    requireCondition(BigInt(action.minLedger) >= BigInt(review.resetAnchor.ledger) && BigInt(action.minLedger) <= BigInt(action.maxLedger) &&
      BigInt(action.minTime) < BigInt(action.maxTime), 'invalid action validity bounds');
    requireCondition(seconds(now) < BigInt(action.maxTime) && BigInt(action.minTime) * 1000n < BigInt(expiresAt),
      'an action has no remaining approved window', 'held');
    obligations.add(action.obligation);
    add(cost, action.asset, action.amount, feeCap(action));
  }
  requireCondition(within(cost, envelope), 'reviewed actions exceed grant exposure');
  return { expiresAt, projectLimits, cost, epoch: JSON.stringify([review.network, review.resetAnchor.ledger, review.resetAnchor.ledgerHash]) };
}

function requirePath(absolutePath) {
  requireCondition(typeof absolutePath === 'string' && isAbsolute(absolutePath), 'absolute project journal path required');
}

const record = (row, action = JSON.parse(row.action)) => ({
  action, state: row.state, expectedHash: action.kind === 'fund' ? null : row.tx_hash,
  claimedAt: row.claimed_at, sendAuthorizedAt: row.send_at,
  settlement: row.settlement === null ? null : JSON.parse(row.settlement),
});

const operationsFor = (db, id) => db.prepare('SELECT * FROM testnet_operation WHERE grant_id = ? ORDER BY position').all(id);

function snapshot(db, run) {
  return {
    grantId: run.grant_id, reviewHash: run.review_hash, preparedHash: run.prepared_hash, expiresAt: run.expires_at,
    startedAt: run.started_at, stopped: db.prepare('SELECT stopped FROM testnet_project WHERE singleton = 1').get().stopped === 1,
    records: operationsFor(db, run.grant_id).map(row => record(row)),
    pins: Object.fromEntries(db.prepare('SELECT kind, digest FROM testnet_pin WHERE grant_id = ? ORDER BY kind')
      .all(run.grant_id).map(({ kind, digest }) => [kind, digest])),
  };
}

function readSnapshot(db, grantId) {
  db.exec('BEGIN');
  try {
    const run = db.prepare('SELECT * FROM testnet_run WHERE grant_id = ?').get(grantId);
    const result = run ? snapshot(db, run) : null;
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function readOnly(absolutePath, read) {
  requirePath(absolutePath);
  if (statSync(absolutePath, { throwIfNoEntry: false }) === undefined) return undefined;
  const db = new DatabaseSync(absolutePath, { readOnly: true });
  try {
    return read(db);
  } finally {
    db.close();
  }
}

function readPin(db, grantId, kind) {
  return db.prepare('SELECT digest, payload FROM testnet_pin WHERE grant_id = ? AND kind = ?').get(grantId, kind);
}

function requireEvidenceKey(grantId, kind) {
  requireCondition(token(grantId) && pinKinds.has(kind) && kind !== 'authorization', 'invalid retained evidence identity');
}

function decodeEvidence(db, grantId, kind) {
  const pin = readPin(db, grantId, kind);
  if (!pin) return undefined;
  requireCondition(typeof pin.payload === 'string' && digest(pin.payload) === pin.digest, 'retained evidence digest changed');
  return JSON.parse(pin.payload);
}

/** Audit an existing journal without initializing it or opening it for writes. */
export function readJournal(absolutePath, grantId) {
  requireCondition(token(grantId), 'invalid grant identity');
  return readOnly(absolutePath, db => readSnapshot(db, grantId)) ?? null;
}

export function readEvidence(absolutePath, grantId, kind) {
  requireEvidenceKey(grantId, kind);
  return readOnly(absolutePath, db => decodeEvidence(db, grantId, kind));
}

/** The operator supplies a single protected project path and independently verifies grants and observations before calling. */
export function openJournal(absolutePath) {
  requirePath(absolutePath);
  const db = new DatabaseSync(absolutePath);
  const sql = statement => db.prepare(statement);
  function atomic(run) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const value = run();
      db.exec('COMMIT');
      return value;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  try {
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA synchronous = FULL;');
    atomic(() => db.exec(`
      CREATE TABLE IF NOT EXISTS testnet_project (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        project_id TEXT, limits TEXT, stopped INTEGER NOT NULL DEFAULT 0 CHECK (stopped IN (0, 1))
      ) STRICT;
      INSERT OR IGNORE INTO testnet_project (singleton) VALUES (1);
      CREATE TABLE IF NOT EXISTS testnet_run (
        grant_id TEXT PRIMARY KEY, review_hash TEXT NOT NULL, prepared_hash TEXT NOT NULL,
        network TEXT NOT NULL, anchor TEXT NOT NULL, expires_at INTEGER NOT NULL, started_at INTEGER
      ) STRICT;
      CREATE TABLE IF NOT EXISTS testnet_operation (
        grant_id TEXT NOT NULL REFERENCES testnet_run(grant_id), position INTEGER NOT NULL,
        epoch TEXT NOT NULL, obligation TEXT NOT NULL, action TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'reserved' CHECK (state IN ('reserved','unknown','applied','failed','not-applied','canceled')),
        tx_hash TEXT, claimed_at INTEGER, send_at INTEGER, settlement TEXT,
        PRIMARY KEY (grant_id, obligation), UNIQUE (epoch, obligation), UNIQUE (epoch, tx_hash)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS testnet_operation_state ON testnet_operation(state);
      CREATE TABLE IF NOT EXISTS testnet_pin (
        grant_id TEXT NOT NULL REFERENCES testnet_run(grant_id),
        kind TEXT NOT NULL CHECK (kind IN ('authorization','opening','closing','cut')),
        digest TEXT NOT NULL, payload TEXT,
        CHECK ((kind = 'authorization') = (payload IS NULL)), PRIMARY KEY (grant_id, kind)
      ) STRICT;
    `));
  } catch (error) {
    db.close();
    throw error;
  }

  const project = () => sql('SELECT project_id, limits, stopped FROM testnet_project WHERE singleton = 1').get();
  const runFor = id => sql('SELECT * FROM testnet_run WHERE grant_id = ?').get(id);
  const operationFor = (id, obligation) => sql('SELECT * FROM testnet_operation WHERE grant_id = ? AND obligation = ?').get(id, obligation);
  const unknown = () => sql("SELECT 1 FROM testnet_operation WHERE state = 'unknown' LIMIT 1").get();
  const retained = (id, kind) => sql('SELECT digest FROM testnet_pin WHERE grant_id = ? AND kind = ?').get(id, kind)?.digest;

  function requireLive(run, now) {
    requireCondition(project().stopped === 0, 'project is stopped', 'held');
    requireCondition(now < run.expires_at && (run.started_at === null ||
      (run.started_at <= now && now - run.started_at < hour)), 'run approval is no longer current', 'held');
  }

  function requireWindow(action, now) {
    const time = seconds(now);
    requireCondition(time >= BigInt(action.minTime) && time < BigInt(action.maxTime), 'action is outside its reviewed time window', 'held');
  }

  function checkedOperation(id, obligation, now) {
    requireCondition(token(id) && token(obligation) && clock(now), 'invalid operation input');
    const run = runFor(id);
    const row = run && operationFor(id, obligation);
    requireCondition(row, 'unknown reservation or obligation', 'held');
    return { run, row, action: JSON.parse(row.action) };
  }

  function requireUnusedHash(row, expectedHash) {
    if (expectedHash === null) return;
    const existing = sql('SELECT 1 FROM testnet_operation WHERE epoch = ? AND tx_hash = ? AND NOT (grant_id = ? AND obligation = ?)')
      .get(row.epoch, expectedHash, row.grant_id, row.obligation);
    requireCondition(!existing, 'transaction already belongs to another obligation');
  }

  function reserve(review, grant, now) {
    const { expiresAt, projectLimits, cost, epoch } = approved(review, grant, now);
    const ceiling = JSON.stringify(projectLimits);
    return atomic(() => {
      const current = project();
      requireCondition(current.stopped === 0, 'project is stopped', 'held');
      requireCondition(current.project_id === null || (current.project_id === review.projectId && current.limits === ceiling),
        'project identity or cumulative limits changed');
      requireCondition(!runFor(grant.id), 'grant was already consumed');
      requireCondition(!unknown(), 'an earlier effect is unresolved', 'held');
      for (const action of review.actions) {
        requireCondition(!sql('SELECT 1 FROM testnet_operation WHERE epoch = ? AND obligation = ?').get(epoch, action.obligation),
          'obligation was already reserved in this epoch');
      }
      const { count } = sql('SELECT count(*) AS count FROM testnet_run').get();
      requireCondition(count < projectLimits.runs, 'project run limit is exhausted', 'held');
      sql(`UPDATE testnet_operation SET state = 'canceled' WHERE state = 'reserved' AND grant_id IN (
        SELECT grant_id FROM testnet_run WHERE expires_at <= ? OR started_at <= ?
      )`).run(now, now - hour);
      for (const row of sql("SELECT action, settlement FROM testnet_operation WHERE state IN ('reserved','unknown','applied','failed')").iterate()) {
        const action = JSON.parse(row.action);
        if (row.settlement === null) add(cost, action.asset, action.amount, feeCap(action));
        else {
          const settled = JSON.parse(row.settlement);
          add(cost, action.asset, settled.amount, action.kind === 'fund' ? '0' : settled.fees);
        }
      }
      requireCondition(within(cost, projectLimits), 'project exposure is exhausted', 'held');
      if (current.project_id === null) sql('UPDATE testnet_project SET project_id = ?, limits = ? WHERE singleton = 1').run(review.projectId, ceiling);
      sql('INSERT INTO testnet_run (grant_id, review_hash, prepared_hash, network, anchor, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(grant.id, grant.reviewHash, grant.preparedHash, review.network, JSON.stringify(review.resetAnchor), expiresAt);
      const insert = sql('INSERT INTO testnet_operation (grant_id, position, epoch, obligation, action) VALUES (?, ?, ?, ?, ?)');
      review.actions.forEach((action, position) => insert.run(grant.id, position, epoch, action.obligation, JSON.stringify(action)));
      return snapshot(db, runFor(grant.id));
    });
  }

  // Only the handle which made the durable claim can authorize the live send.
  // A reopened handle must reconcile an unknown, not resume a signing attempt.
  let liveClaim;
  function claim(grantId, obligation, expectedHash, now) {
    const claimed = atomic(() => {
      const { run, row, action } = checkedOperation(grantId, obligation, now);
      requireCondition(action.kind === 'fund' ? expectedHash === null : hash(expectedHash), 'invalid expected transaction identity');
      requireLive(run, now);
      requireWindow(action, now);
      requireCondition(row.state === 'reserved', 'obligation has no unused reservation', 'held');
      requireCondition(retained(grantId, 'authorization'), 'original authorization is not retained', 'held');
      requireCondition(!unknown(), 'an earlier effect is unresolved', 'held');
      requireCondition(!sql("SELECT 1 FROM testnet_operation WHERE grant_id = ? AND position < ? AND state != 'applied' LIMIT 1")
        .get(grantId, row.position), 'earlier action did not apply', 'held');
      if ((action.kind === 'deposit' || action.kind === 'release') && !retained(grantId, 'opening')) {
        const opening = openingPosition(operationsFor(db, grantId));
        requireCondition(opening === -1 || row.position < opening, 'opening evidence is not retained', 'held');
      }
      requireUnusedHash(row, expectedHash);
      if (run.started_at === null) sql('UPDATE testnet_run SET started_at = ? WHERE grant_id = ?').run(now, grantId);
      sql("UPDATE testnet_operation SET state = 'unknown', tx_hash = ?, claimed_at = ? WHERE grant_id = ? AND obligation = ?")
        .run(expectedHash, now, grantId, obligation);
      return record(operationFor(grantId, obligation), action);
    });
    liveClaim = { grantId, obligation };
    return claimed;
  }

  function check(grantId, obligation, now) {
    const authorized = atomic(() => {
      const { run, row, action } = checkedOperation(grantId, obligation, now);
      requireLive(run, now);
      requireWindow(action, now);
      requireCondition(liveClaim?.grantId === grantId && liveClaim.obligation === obligation &&
        row.state === 'unknown' && row.send_at === null && now >= row.claimed_at,
        'obligation cannot be sent or was already authorized', 'held');
      sql('UPDATE testnet_operation SET send_at = ? WHERE grant_id = ? AND obligation = ?').run(now, grantId, obligation);
      return record(operationFor(grantId, obligation), action);
    });
    liveClaim = undefined;
    return authorized;
  }

  function settle(grantId, obligation, independent, now) {
    return atomic(() => {
      const { run, row, action } = checkedOperation(grantId, obligation, now);
      requireCondition(exact(independent, evidenceFields) && ['applied', 'failed', 'not-applied'].includes(independent.outcome) &&
        independent.network === run.network && anchor(independent.resetAnchor) && sameAnchor(independent.resetAnchor, JSON.parse(run.anchor)) &&
        independent.signer === action.signer && independent.feePayer === action.feePayer && independent.recipient === action.recipient &&
        independent.asset === action.asset && hash(independent.evidenceDigest) && hash(independent.ledgerHash) &&
        [independent.amount, independent.fees, independent.ledger, independent.ledgerTime].every(units),
        'independent evidence does not match the reviewed obligation');
      const normalized = Object.fromEntries(evidenceFields.map(key => [key, independent[key]]));
      normalized.resetAnchor = { ledger: independent.resetAnchor.ledger, ledgerHash: independent.resetAnchor.ledgerHash };
      const encoded = JSON.stringify({ ...normalized, grantId: run.grant_id, reviewHash: run.review_hash, preparedHash: run.prepared_hash });
      if (row.settlement !== null) {
        requireCondition(row.settlement === encoded, 'obligation already settled against different evidence');
        return record(row, action);
      }
      requireCondition(row.state === 'unknown' && now >= row.claimed_at, 'no claimed obligation to settle', 'held');
      const { outcome, transactionHash, amount, fees } = independent;
      const ledger = BigInt(independent.ledger);
      const ledgerTime = BigInt(independent.ledgerTime);
      const minimumLedger = BigInt(action.minLedger);
      const maximumLedger = BigInt(action.maxLedger);
      const maximumTime = BigInt(action.maxTime);
      requireCondition(ledger >= minimumLedger && ledgerTime <= seconds(now), 'evidence is outside the observation bounds');
      if (outcome === 'not-applied') {
        requireCondition(transactionHash === row.tx_hash && amount === '0' && fees === '0' && ledgerTime >= seconds(row.claimed_at) &&
          (ledger > maximumLedger || ledgerTime > maximumTime), 'absence does not cover the original validity window');
      } else {
        requireCondition(row.send_at !== null && hash(transactionHash) && ledger <= maximumLedger && ledgerTime <= maximumTime &&
          ledgerTime >= seconds(row.send_at) && (action.kind === 'fund' || transactionHash === row.tx_hash) &&
          amount === (outcome === 'applied' ? action.amount : '0') && (action.kind === 'fund' || BigInt(fees) <= feeCap(action)),
          'inclusion conflicts with the expected transaction or reviewed effect');
        requireUnusedHash(row, transactionHash);
      }
      sql('UPDATE testnet_operation SET state = ?, tx_hash = ?, settlement = ? WHERE grant_id = ? AND obligation = ?')
        .run(outcome, transactionHash, encoded, grantId, obligation);
      if (outcome !== 'applied') cancel(grantId);
      return record(operationFor(grantId, obligation), action);
    });
  }

  function cancel(grantId) {
    if (grantId === undefined) sql("UPDATE testnet_operation SET state = 'canceled' WHERE state = 'reserved'").run();
    else sql("UPDATE testnet_operation SET state = 'canceled' WHERE state = 'reserved' AND grant_id = ?").run(grantId);
  }

  function stop() {
    atomic(() => {
      sql('UPDATE testnet_project SET stopped = 1 WHERE singleton = 1').run();
      cancel();
    });
  }

  function openingPosition(rows) {
    const kinds = rows.map(row => JSON.parse(row.action).kind);
    const position = kinds.indexOf('deposit');
    return position > 0 && kinds[position - 1] === 'deploy' ? position : -1;
  }

  function retain(grantId, kind, pin, value) {
    requireCondition(token(grantId) && pinKinds.has(kind) && hash(pin), 'invalid audit pin');
    let payload = null;
    if (kind === 'authorization') requireCondition(value === undefined, 'authorization retains only its digest');
    else {
      try {
        payload = JSON.stringify(value);
      } catch {
        throw new JournalError('conflict', 'retained evidence is not JSON');
      }
      requireCondition(typeof payload === 'string' && digest(payload) === pin, 'retained evidence does not match its digest');
    }
    return atomic(() => {
      const run = runFor(grantId);
      requireCondition(run, 'unknown reservation', 'held');
      const previous = readPin(db, grantId, kind);
      if (previous) {
        requireCondition(previous.digest === pin && previous.payload === payload, 'audit pin already retains different evidence');
        return pin;
      }
      if (kind === 'cut') requireCondition(retained(grantId, 'closing'), 'closing evidence is not retained', 'held');
      else {
        const rows = operationsFor(db, grantId);
        if (kind === 'authorization') {
          requireCondition(run.started_at === null && rows.every(row => row.state === 'reserved'),
            'authorization must precede operation claims', 'held');
        } else if (kind === 'opening') {
          const position = openingPosition(rows);
          requireCondition(retained(grantId, 'authorization') && position > 0 &&
            rows.slice(0, position).every(row => row.state === 'applied') &&
            rows.slice(position).every(row => row.state === 'reserved'), 'opening evidence is not at the reviewed cut', 'held');
        } else {
          requireCondition(retained(grantId, 'opening') && rows.every(row => row.state === 'applied'),
            'closing evidence requires the opened run to have applied', 'held');
        }
      }
      sql('INSERT INTO testnet_pin (grant_id, kind, digest, payload) VALUES (?, ?, ?, ?)').run(grantId, kind, pin, payload);
      return pin;
    });
  }

  function evidence(grantId, kind) {
    requireEvidenceKey(grantId, kind);
    return decodeEvidence(db, grantId, kind);
  }

  function read(grantId) {
    requireCondition(token(grantId), 'invalid grant identity');
    return readSnapshot(db, grantId);
  }

  return Object.freeze({ reserve, claim, check, settle, stop, retain, evidence, read, close: () => db.close() });
}
