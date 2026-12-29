import { createHash, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { statSync } from 'node:fs';
import { configureOtari, describeOtari } from './otari.mjs';

const TARIFF = 'xlm-stroops-tokens-v1';
const MAX_AMOUNT = (1n << 127n) - 1n;
const MAX_TIMER = 2_147_483_647;
const ID = /^[0-9a-f]{32}$/;
const DECIMAL = /^(0|[1-9]\d{0,38})$/;
const id = () => randomBytes(16).toString('hex');
export const charge = (prompt, output) => BigInt(prompt) + 5n * BigInt(output);
const isId = value => typeof value === 'string' && ID.test(value);
const isAmount = value => typeof value === 'string' && DECIMAL.test(value) && BigInt(value) <= MAX_AMOUNT;
const ROOM_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const roomKeys = ['projectId', 'buildId', 'roomId', 'memberId', 'seatId', 'generation', 'revision'];
const roomId = value => typeof value === 'string' && ROOM_ID.test(value);

function roomBinding(value) {
  if (!value || Object.keys(value).some(key => !roomKeys.includes(key)) ||
      !roomKeys.slice(0, 5).every(key => roomId(value[key])) ||
      !roomKeys.slice(5).every(key => Number.isSafeInteger(value[key]) && value[key] > 0)) {
    throw new TypeError('invalid sponsored room binding');
  }
  return JSON.stringify(Object.fromEntries(roomKeys.map(key => [key, value[key]])));
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS session (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1), id TEXT NOT NULL,
    cap TEXT NOT NULL, expires_at INTEGER NOT NULL, pin TEXT NOT NULL,
    held TEXT NOT NULL DEFAULT '0', authorized TEXT NOT NULL DEFAULT '0', stop_reason TEXT
  ) STRICT;
  CREATE TABLE IF NOT EXISTS decisions (id TEXT PRIMARY KEY, seat_id TEXT NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS attempts (
    id TEXT PRIMARY KEY, decision_id TEXT NOT NULL REFERENCES decisions(id),
    status TEXT NOT NULL, reason TEXT, reservation TEXT NOT NULL,
    max_prompt TEXT NOT NULL, max_output TEXT NOT NULL,
    request_id TEXT UNIQUE, generation_id TEXT UNIQUE, usage TEXT,
    gateway_cost TEXT, provider_cost TEXT, receipt_id TEXT UNIQUE, charge TEXT
  ) STRICT;
  CREATE TABLE IF NOT EXISTS authorizations (
    id TEXT PRIMARY KEY, attempt_id TEXT NOT NULL UNIQUE REFERENCES attempts(id),
    increment TEXT NOT NULL, cumulative TEXT NOT NULL,
    status TEXT NOT NULL
  ) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS one_handoff ON authorizations(status) WHERE status = 'offered';
  CREATE TABLE IF NOT EXISTS confirmed_action (
    action_id TEXT PRIMARY KEY, decision_id TEXT NOT NULL UNIQUE REFERENCES decisions(id),
    receipt_id TEXT NOT NULL UNIQUE REFERENCES attempts(receipt_id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS match_completion (
    singleton INTEGER PRIMARY KEY REFERENCES session(singleton)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS room_attempts (
    attempt_id TEXT PRIMARY KEY REFERENCES attempts(id),
    binding TEXT NOT NULL UNIQUE,
    dispatch_claimed INTEGER NOT NULL DEFAULT 0 CHECK (dispatch_claimed IN (0, 1)),
    delivery_note TEXT,
    late_result INTEGER NOT NULL DEFAULT 0 CHECK (late_result IN (0, 1))
  ) STRICT;
`;

/** One operator-owned persistent store per funded allocation; capStroops is the effective funded cap. */
export function openSponsor({ path, sessionId, capStroops, expiresAt, otari, settlementOnly = false, requireExisting = false,
  platformPin }, { completeSynthetic } = {}) {
  if (typeof path !== 'string' || !path || path === ':memory:' || !isId(sessionId) ||
      !isAmount(capStroops) || capStroops === '0' || !Number.isSafeInteger(expiresAt) || expiresAt <= 0) {
    throw new TypeError('invalid funded sponsor session');
  }
  if ((platformPin !== undefined && (typeof platformPin !== 'string' || !/^[a-f0-9]{64}$/.test(platformPin))) ||
      (platformPin === undefined && completeSynthetic !== undefined) ||
      (platformPin !== undefined && !settlementOnly && typeof completeSynthetic !== 'function')) {
    throw new TypeError('invalid synthetic sponsor boundary');
  }
  const gateway = settlementOnly || platformPin !== undefined ? describeOtari(otari) : configureOtari(otari);
  if (requireExisting && !statSync(path).size) throw new Error('Missing funded store.');
  const pin = createHash('sha256').update(gateway.pin).update(platformPin ?? '').digest('hex');
  const cap = BigInt(capStroops);
  const maximumTokens = { promptTokens: String(gateway.maximumPromptTokens), outputTokens: String(gateway.maximumOutputTokens) };
  const reservation = charge(maximumTokens.promptTokens, maximumTokens.outputTokens);
  const db = new DatabaseSync(path, { timeout: 1000 });
  const controllers = new Map();
  let closed = false;
  let explicitlyStopped = settlementOnly;
  let timer;

  function atomic(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const outcome = fn();
      db.exec('COMMIT');
      return outcome;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  let statements;
  try {
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;');
    db.exec(SCHEMA);
    statements = Object.fromEntries(Object.entries({
      session: 'SELECT * FROM session WHERE singleton = 1',
      insertSession: 'INSERT INTO session (singleton, id, cap, expires_at, pin) VALUES (1, ?, ?, ?, ?)',
      held: 'UPDATE session SET held = ? WHERE singleton = 1',
      balances: 'UPDATE session SET held = ?, authorized = ? WHERE singleton = 1',
      stop: 'UPDATE session SET stop_reason = coalesce(stop_reason, ?), held = ? WHERE singleton = 1',
      cancel: `UPDATE attempts SET status = 'failed', reason = ?, receipt_id = NULL
               WHERE status IN ('in-flight', 'ready')`,
      observe: `UPDATE attempts SET request_id = ?, generation_id = ?, usage = ?, gateway_cost = ?,
                provider_cost = ? WHERE id = ? AND status = 'failed'`,
      decision: 'SELECT seat_id FROM decisions WHERE id = ?',
      insertDecision: 'INSERT INTO decisions VALUES (?, ?)',
      attempt: 'SELECT status FROM attempts WHERE id = ?',
      insertAttempt: `INSERT INTO attempts (id, decision_id, status, reservation, max_prompt, max_output)
                      VALUES (?, ?, 'in-flight', ?, ?, ?)`,
      completionSeen: 'SELECT 1 FROM attempts WHERE request_id = ? OR generation_id = ?',
      complete: `UPDATE attempts SET status = ?, reason = ?, request_id = ?, generation_id = ?, usage = ?,
                 gateway_cost = ?, provider_cost = ?, receipt_id = ?, charge = ? WHERE id = ?`,
      ready: `SELECT id, charge FROM attempts WHERE status = 'ready' ORDER BY rowid LIMIT 1`,
      readyAttempt: `SELECT id, charge FROM attempts WHERE status = 'ready' AND id = ?`,
      offered: `SELECT * FROM authorizations WHERE status = 'offered'`,
      boundRoom: 'SELECT * FROM room_attempts WHERE binding = ?',
      insertRoom: 'INSERT INTO room_attempts(attempt_id, binding) VALUES (?, ?)',
      rooms: 'SELECT * FROM room_attempts ORDER BY rowid',
      late: 'UPDATE room_attempts SET late_result = 1 WHERE attempt_id = ?',
      noteDelivery: `UPDATE room_attempts SET delivery_note = ?
        WHERE attempt_id = ? AND dispatch_claimed = 0 AND delivery_note IS NULL`,
      claimDispatch: `UPDATE room_attempts SET dispatch_claimed = 1
        WHERE attempt_id = ? AND dispatch_claimed = 0 AND delivery_note IS NULL AND EXISTS (
          SELECT 1 FROM authorizations WHERE attempt_id = ? AND status = 'acknowledged'
        )`,
      authorization: 'SELECT * FROM authorizations WHERE id = ?',
      insertAuthorization: `INSERT INTO authorizations VALUES (?, ?, ?, ?, 'offered')`,
      updateAuthorization: 'UPDATE authorizations SET status = ? WHERE id = ?',
      updateAttempt: 'UPDATE attempts SET status = ?, reason = ? WHERE id = ?',
      decisions: 'SELECT * FROM decisions ORDER BY rowid',
      attempts: 'SELECT * FROM attempts ORDER BY rowid',
      authorizations: 'SELECT * FROM authorizations ORDER BY rowid',
      confirm: `INSERT INTO confirmed_action (action_id, decision_id, receipt_id)
                SELECT ?, a.decision_id, a.receipt_id FROM attempts a
                JOIN authorizations z ON z.attempt_id = a.id
                WHERE a.decision_id = ? AND a.receipt_id = ? AND a.status = 'measured'
                AND z.status = 'acknowledged' AND z.increment = a.charge AND a.charge <> '0'`,
      actions: 'SELECT action_id AS actionId, decision_id AS decisionId, receipt_id AS receiptId FROM confirmed_action ORDER BY rowid',
      finish: 'INSERT OR IGNORE INTO match_completion VALUES (1)',
      finished: 'SELECT 1 FROM match_completion',
    }).map(([key, sql]) => [key, db.prepare(sql)]));
    atomic(() => {
      const stored = statements.session.get();
      if (!stored && requireExisting) throw new Error('Missing funded allocation.');
      if (!stored) statements.insertSession.run(sessionId, capStroops, expiresAt, pin);
      else if (stored.id !== sessionId || stored.cap !== capStroops || stored.expires_at !== expiresAt || stored.pin !== pin) {
        throw new Error('sponsor store belongs to a different funded configuration');
      }
      if (!current().stop_reason && stored && stored.held !== '0') fence('interrupted-restart');
      if (settlementOnly) fence('operator-stop');
    });
  } catch (error) {
    db.close();
    throw error;
  }

  // Only a handoff that could already have been signed can survive a fence as a hold.
  function fence(reason) {
    const offered = statements.offered.get();
    statements.stop.run(reason, offered?.increment ?? '0');
    statements.cancel.run(reason);
  }

  function current() {
    const state = statements.session.get();
    if (!state.stop_reason && Date.now() >= expiresAt) {
      fence('expired');
      return statements.session.get();
    }
    return state;
  }

  function cancelRequests() {
    for (const controller of controllers.values()) controller.abort();
  }

  function scheduleExpiry() {
    const delay = expiresAt - Date.now();
    timer = setTimeout(() => {
      const stopped = atomic(() => current().stop_reason);
      if (stopped) cancelRequests();
      else scheduleExpiry();
    }, Math.min(MAX_TIMER, Math.max(0, delay)));
    timer.unref();
  }
  scheduleExpiry();

  async function run({ seatId, decisionId, attemptId, messages, signal, room }) {
    if (!isId(seatId) || !isId(decisionId) || !isId(attemptId)) throw new TypeError('expected opaque run-local IDs');
    if ((platformPin === undefined) !== (room === undefined)) throw new TypeError('missing or unexpected room binding');
    const binding = room === undefined ? null : roomBinding(room);
    if (signal !== undefined && !(signal instanceof AbortSignal)) throw new TypeError('expected AbortSignal');
    if (signal?.aborted) return { status: 'cancelled' };
    const body = gateway.shape(messages);
    if (body === null) return { status: 'outside-envelope' };
    const status = atomic(() => {
      const state = current();
      if (state.stop_reason) return 'stopped';
      if (statements.attempt.get(attemptId) || (binding && statements.boundRoom.get(binding))) return 'duplicate';
      const decision = statements.decision.get(decisionId);
      if (decision) return decision.seat_id !== seatId ? 'seat-mismatch' : 'decision-used';
      if (BigInt(state.held) + BigInt(state.authorized) + reservation > cap) return 'insufficient';
      statements.insertDecision.run(decisionId, seatId);
      statements.insertAttempt.run(attemptId, decisionId, String(reservation), maximumTokens.promptTokens, maximumTokens.outputTokens);
      if (binding) statements.insertRoom.run(attemptId, binding);
      statements.held.run(String(BigInt(state.held) + reservation));
      return 'admitted';
    });
    if (status !== 'admitted') {
      if (status === 'stopped') cancelRequests();
      return { status };
    }

    const controller = new AbortController();
    controllers.set(attemptId, controller);
    const timeout = AbortSignal.timeout(gateway.timeoutMs);
    const combined = AbortSignal.any(signal ? [controller.signal, timeout, signal] : [controller.signal, timeout]);
    const interrupt = () => {
      atomic(() => {
        if (!current().stop_reason) fence(timeout.aborted ? 'gateway-timeout' : 'interrupted');
      });
      cancelRequests();
    };
    timeout.addEventListener('abort', interrupt, { once: true });
    signal?.addEventListener('abort', interrupt, { once: true });
    let result;
    try {
      if (Date.now() >= expiresAt) interrupt();
      result = completeSynthetic
        ? await completeSyntheticResult(body, combined)
        : await gateway.complete(body, combined);
    } catch {
      result = { status: 'uncertain', reason: 'gateway-interrupted' };
    } finally {
      timeout.removeEventListener('abort', interrupt);
      signal?.removeEventListener('abort', interrupt);
      controllers.delete(attemptId);
    }
    if (closed) return { status: 'stopped' };
    const reply = atomic(() => {
      const state = current();
      let { status, reason, requestId, generationId, usage, gatewayCost, providerCost } = result;
      if (combined.aborted) {
        status = 'uncertain';
        reason = 'interrupted';
      }
      if (statements.completionSeen.get(requestId ?? null, generationId ?? null)) {
        status = 'uncertain';
        reason = 'duplicate-completion';
        requestId = generationId = usage = gatewayCost = providerCost = null;
      }
      const observed = [
        requestId ?? null, generationId ?? null, usage ? JSON.stringify(usage) : null,
        gatewayCost ? JSON.stringify(gatewayCost) : null, providerCost ? JSON.stringify(providerCost) : null,
      ];
      if (state.stop_reason) {
        statements.observe.run(...observed, attemptId);
        if (binding && observed.some(value => value !== null)) statements.late.run(attemptId);
        return { status: 'stopped' };
      }
      let increment = 0n;
      if (status === 'measured') {
        increment = charge(usage.promptTokens, usage.outputTokens);
        if (BigInt(usage.promptTokens) > BigInt(maximumTokens.promptTokens) ||
            BigInt(usage.outputTokens) > BigInt(maximumTokens.outputTokens)) {
          status = 'uncertain';
          reason = 'usage-over-envelope';
        }
      }
      const measured = status === 'measured';
      const receiptId = measured ? id() : null;
      statements.complete.run(measured && increment > 0n ? 'ready' : status, reason, ...observed,
        receiptId, measured ? String(increment) : null, attemptId);
      if (!measured) {
        fence(reason);
        return { status, reason };
      }
      statements.held.run(String(BigInt(state.held) - reservation + increment));
      return { status, text: result.text, receiptId, chargeStroops: String(increment) };
    });
    if (reply.status !== 'measured') cancelRequests();
    return reply;
  }

  // The injected boundary is available only for pinned offline platform fixtures. Select
  // fields explicitly so fixture output, like a gateway reply, cannot persist content.
  async function completeSyntheticResult(body, signal) {
    if (signal.aborted) return { status: 'uncertain', reason: 'interrupted' };
    const result = await completeSynthetic(JSON.parse(body), signal);
    const opaque = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value) ? value : null;
    const usd = value => isAmount(value?.units) && value.decimalPlaces === 6
      ? { units: value.units, decimalPlaces: 6 } : null;
    const requestId = opaque(result?.requestId), generationId = opaque(result?.generationId);
    const gatewayCost = usd(result?.gatewayCost), providerCost = usd(result?.providerCost);
    const base = { requestId, generationId, gatewayCost, providerCost };
    if (result?.status === 'failed') return { ...base, status: 'failed', reason: 'gateway-refused' };
    if (!requestId || !generationId || result?.status !== 'measured' || typeof result.text !== 'string') {
      return { ...base, status: 'uncertain', reason: 'invalid-fixture-completion' };
    }
    const { promptTokens, outputTokens, cacheReadTokens = null, cacheWriteTokens = null } = result.usage ?? {};
    if (!isAmount(promptTokens) || !isAmount(outputTokens) ||
        ![cacheReadTokens, cacheWriteTokens].every(value => value === null || isAmount(value)) ||
        BigInt(cacheReadTokens ?? 0) + BigInt(cacheWriteTokens ?? 0) > BigInt(promptTokens)) {
      return { ...base, status: 'unmeasurable', reason: 'missing-or-invalid-usage' };
    }
    return { ...base, status: 'measured', usage: { promptTokens, outputTokens, cacheReadTokens, cacheWriteTokens }, text: result.text };
  }

  function claimRoomDispatch(attemptId) {
    if (platformPin === undefined || !isId(attemptId)) throw new TypeError('invalid sponsored dispatch');
    return atomic(() => {
      const { stop_reason } = current();
      // This increment can exhaust the budget, but Stop cannot be bypassed even
      // if the first stored fence reason happens to be exhaustion.
      if (stop_reason && (stop_reason !== 'exhausted' || explicitlyStopped)) return false;
      return statements.claimDispatch.run(attemptId, attemptId).changes === 1;
    });
  }

  function noteRoomDelivery(attemptId, note) {
    if (platformPin === undefined || !isId(attemptId) || !['late', 'invalid-choice', 'stopped'].includes(note)) {
      throw new TypeError('invalid sponsored delivery note');
    }
    if (statements.noteDelivery.run(note, attemptId).changes !== 1) throw new Error('No unset room delivery note.');
  }

  function platformEvidence() {
    if (platformPin === undefined) throw new TypeError('invalid platform meter');
    return atomic(() => {
      const state = current();
      return {
        settlementOnly, stopReason: state.stop_reason, heldStroops: state.held, authorizedStroops: state.authorized,
        rooms: statements.rooms.all().map(({ attempt_id, binding, dispatch_claimed, delivery_note, late_result }) =>
          ({ attemptId: attempt_id, binding: JSON.parse(binding), dispatchClaimed: Boolean(dispatch_claimed),
            deliveryNote: delivery_note, lateResult: Boolean(late_result) })),
        authorizations: statements.authorizations.all().map(({ id, attempt_id, increment, cumulative, status }) =>
          ({ authorizationId: id, attemptId: attempt_id, incrementStroops: increment, cumulativeStroops: cumulative, status })),
      };
    });
  }

  /** Claim the next measured increment once. Treat it as possibly signed as soon as returned. */
  function beginAuthorization(attemptId) {
    if (attemptId !== undefined && (platformPin === undefined || !isId(attemptId))) {
      throw new TypeError('invalid targeted authorization');
    }
    const result = atomic(() => {
      const state = current();
      if (state.stop_reason || statements.offered.get()) return null;
      const ready = attemptId === undefined ? statements.ready.get() : statements.readyAttempt.get(attemptId);
      if (!ready) return null;
      const authorizationId = id();
      const cumulativeStroops = String(BigInt(state.authorized) + BigInt(ready.charge));
      statements.insertAuthorization.run(authorizationId, ready.id, ready.charge, cumulativeStroops);
      statements.updateAttempt.run('offered', null, ready.id);
      return { authorizationId, incrementStroops: ready.charge, cumulativeStroops };
    });
    if (!result && statements.session.get().stop_reason) cancelRequests();
    return result;
  }

  /** Inspect the original offer for verification only; never ask the signer to issue it again. */
  function offeredAuthorization() {
    const row = statements.offered.get();
    return row ? { authorizationId: row.id, incrementStroops: row.increment, cumulativeStroops: row.cumulative } : null;
  }

  /** Recovery-only lookup after fencing new work. */
  function pendingAuthorization() {
    const result = atomic(() => {
      if (!current().stop_reason) return null;
      return offeredAuthorization();
    });
    if (statements.session.get().stop_reason) cancelRequests();
    return result;
  }

  function finishAuthorization({ authorizationId, cumulativeStroops }, signed) {
    if (!isId(authorizationId) || !isAmount(cumulativeStroops)) throw new TypeError('invalid authorization acknowledgment');
    const result = atomic(() => {
      const state = current();
      const existing = statements.authorization.get(authorizationId);
      if (!existing || existing.cumulative !== cumulativeStroops || (existing.status === 'unsigned' && signed) ||
          (existing.status === 'acknowledged' && !signed)) {
        fence('authorization-conflict');
        return 'conflict';
      }
      if (existing.status !== 'offered') return 'duplicate';
      if (!signed && !state.stop_reason) return 'not-stopped';
      const held = String(BigInt(state.held) - BigInt(existing.increment));
      statements.balances.run(held, signed ? cumulativeStroops : state.authorized);
      statements.updateAuthorization.run(signed ? 'acknowledged' : 'unsigned', authorizationId);
      statements.updateAttempt.run(signed ? 'measured' : 'failed', signed ? null : 'signer-confirmed-unsigned', existing.attempt_id);
      if (signed && cumulativeStroops === capStroops) fence('exhausted');
      return signed ? 'acknowledged' : 'released';
    });
    if (statements.session.get().stop_reason) cancelRequests();
    return result;
  }

  function snapshot() {
    const { state, pending } = atomic(() => ({ state: current(), pending: Boolean(statements.offered.get()) }));
    if (state.stop_reason) cancelRequests();
    return {
      capStroops, heldStroops: state.held, authorizedStroops: state.authorized,
      availableStroops: String(cap - BigInt(state.held) - BigInt(state.authorized)),
      stopReason: state.stop_reason, pendingAuthorization: pending,
    };
  }

  // The native acknowledgment can arrive after Stop. Never treat a charge as a game effect.
  function recordAction({ actionId, decisionId, receiptId }) {
    if (!isId(actionId) || actionId === '0'.repeat(32) || !isId(decisionId) || !isId(receiptId))
      throw new TypeError('Expected opaque action identifiers.');
    atomic(() => {
      if (statements.confirm.run(actionId, decisionId, receiptId).changes !== 1)
        throw new Error('Action requires an acknowledged receipt for this decision.');
    });
  }

  function finishMatch() {
    atomic(() => statements.finish.run());
  }

  function matchFinished() {
    return Boolean(statements.finished.get());
  }

  function evidence() {
    return atomic(() => {
      current();
      const measurements = [], attempts = [], receipts = [], authorizations = [];
      const accepted = new Map();
      for (const row of statements.authorizations.all()) {
        if (row.status !== 'acknowledged') continue;
        accepted.set(row.attempt_id, row.id);
        authorizations.push({ authorizationId: row.id, cumulativeStroops: row.cumulative });
      }
      for (const row of statements.attempts.all()) {
        const measured = row.status === 'measured';
        attempts.push({ attemptId: row.id, decisionId: row.decision_id,
          status: measured || row.status === 'failed' || row.status === 'unmeasurable' ? row.status : 'uncertain',
          reservationStroops: row.reservation, maximumTokens: { promptTokens: row.max_prompt, outputTokens: row.max_output },
          providerCost: JSON.parse(row.provider_cost) });
        if (row.usage) {
          const { promptTokens, outputTokens } = JSON.parse(row.usage);
          measurements.push({ attemptId: row.id, totals: { promptTokens, outputTokens } });
        }
        if (measured) receipts.push({ receiptId: row.receipt_id, attemptId: row.id,
          chargeStroops: row.charge, authorizationId: accepted.get(row.id) ?? null });
      }
      const decisions = statements.decisions.all().map(row => ({ decisionId: row.id, seatId: row.seat_id }));
      const actions = statements.actions.all().map(row => ({ ...row }));
      return { gateway: { measurements }, operator: { tariffVersion: TARIFF, actions, decisions, attempts, receipts, authorizations } };
    });
  }

  function diagnostics() {
    return atomic(() => {
      current();
      return statements.attempts.all().map(row => ({ attemptId: row.id, status: row.status, reason: row.reason,
        requestId: row.request_id, generationId: row.generation_id, usage: JSON.parse(row.usage),
        gatewayCost: JSON.parse(row.gateway_cost), providerCost: JSON.parse(row.provider_cost),
        provider: gateway.provider, servedModel: gateway.servedModel }));
    });
  }

  function stop() {
    explicitlyStopped = true;
    atomic(() => fence('operator-stop'));
    cancelRequests();
  }

  function close() {
    if (closed) return;
    const state = atomic(current);
    if (!state.stop_reason && state.held !== '0') stop();
    cancelRequests();
    clearTimeout(timer);
    closed = true;
    db.close();
  }

  return { sessionId, provider: gateway.provider, run, recordAction, finishMatch, matchFinished,
    beginAuthorization, acknowledgeAuthorization: pair => finishAuthorization(pair, true),
    // Only after the external signer is fenced and confirms this exact intent can never be claimed.
    abandonUnsignedAuthorization: pair => finishAuthorization(pair, false),
    offeredAuthorization, pendingAuthorization, snapshot, evidence, diagnostics, stop, close,
    ...(platformPin === undefined ? {} : { claimRoomDispatch, noteRoomDelivery, platformEvidence }) };
}
