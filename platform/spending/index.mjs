import { DatabaseSync } from 'node:sqlite';
import { DAY, MAX_DAILY_TRANSFERS, SOURCE, checkedPolicy, digest, exact, intentFor, isDigest, ledger,
  planFor, proposedLimits, requireCondition, scopeDigest, time } from './binding.mjs';

export { OFFLINE_NETWORK_ID, SOURCE } from './binding.mjs';
export { playerConsent } from './passkey.mjs';
const roles = ['administrator', 'coApprover', 'sponsor', 'player', 'operator', 'signer', 'feePayer', 'transactionSigner', 'auditor'];
const pin = policy => digest('bagle/spending/policy/v1', policy);
export function spendingPolicyDigest(policy) { return pin(checkedPolicy(policy)); }

/** Offline Node operator seam. Principals are distinct trusted host objects, not role labels or client claims.
 * The player principal represents fixture passkey consent only; no WebAuthn verification is claimed here.
 * A returned plan cannot sign or dispatch a transaction. Keep one durable book per policy across adapters.
 */
export function openSpendingPolicy({ path, policy: terms, approvedDigest }, principals, clock) {
  const policy = checkedPolicy(terms);
  requireCondition(isDigest(approvedDigest) && pin(policy) === approvedDigest && exact(principals, roles) &&
    roles.every(role => principals[role] !== null && typeof principals[role] === 'object') &&
    new Set(roles.map(role => principals[role])).size === roles.length && typeof clock === 'function',
    'Exact offline policy approval and separated principals required.');
  const actors = { ...principals };
  const scope = scopeDigest(policy);
  const db = new DatabaseSync(path, { timeout: 5000 });
  let closed = false;
  try {
    db.exec(`BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS fixture (
        id INTEGER PRIMARY KEY CHECK (id = 1), policy TEXT NOT NULL,
        at INTEGER NOT NULL, ledger INTEGER NOT NULL, stop TEXT,
        revision INTEGER NOT NULL, total TEXT NOT NULL, daily TEXT NOT NULL, proposal TEXT
      ) STRICT;
      CREATE TABLE IF NOT EXISTS obligation (
        id TEXT PRIMARY KEY, nonce TEXT NOT NULL UNIQUE, binding TEXT NOT NULL,
        amount TEXT NOT NULL, fees TEXT NOT NULL, expires_at INTEGER NOT NULL, expires_ledger INTEGER NOT NULL,
        passkey INTEGER NOT NULL DEFAULT 0, fee INTEGER NOT NULL DEFAULT 0, ordinary INTEGER NOT NULL DEFAULT 0,
        phase TEXT NOT NULL DEFAULT 'proposed', issued_at INTEGER, observation TEXT UNIQUE
      ) STRICT;
      CREATE INDEX IF NOT EXISTS exposure ON obligation (phase) WHERE phase IN ('reserved','unknown','applied','not-applied');`);
    db.prepare(`INSERT OR IGNORE INTO fixture (id, policy, at, ledger, revision, total, daily)
      VALUES (1, ?, 0, 0, 1, ?, ?)`).run(approvedDigest, policy.total, policy.daily);
    requireCondition(db.prepare('SELECT policy FROM fixture WHERE id = 1').get().policy === approvedDigest,
      'Book belongs to a different spending policy.');
    db.exec('COMMIT');
  } catch (error) {
    db.close();
    throw error;
  }

  const state = db.prepare('SELECT at, ledger, stop, revision, total, daily, proposal FROM fixture WHERE id = 1');
  const activePin = ({ revision, total, daily }) => revision === 1 ? approvedDigest :
    digest('bagle/spending/active-policy/v1', [approvedDigest, revision, total, daily]);
  const lookup = db.prepare('SELECT binding, passkey, fee, ordinary, phase, observation FROM obligation WHERE id = ?');
  const entries = db.prepare(`SELECT amount, fees, issued_at, phase FROM obligation
    WHERE phase IN ('reserved','unknown','applied','not-applied')`);

  function allowed(actor, ...permitted) {
    requireCondition(!closed && permitted.some(role => actors[role] === actor), 'Spending role required.');
  }

  function transaction(run) {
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

  function current(run) {
    // The clock is supplied by the trusted fixture host, never by an operation's request.
    const now = clock();
    requireCondition(exact(now, ['at', 'ledger']) && time(now.at) && ledger(now.ledger), 'Invalid fixture clock.');
    let denial;
    const value = transaction(() => {
      const previous = state.get();
      requireCondition(now.at >= previous.at && now.ledger >= previous.ledger, 'Fixture clock reset.');
      db.prepare('UPDATE fixture SET at = ?, ledger = ? WHERE id = 1').run(now.at, now.ledger);
      db.prepare(`UPDATE obligation SET phase = 'void' WHERE phase IN ('proposed','reserved') AND
        (expires_at <= ? OR expires_ledger <= ?)`).run(now.at, now.ledger);
      // Denials don't undo the clock checkpoint or permit a later rewind past a known expiry.
      db.exec('SAVEPOINT operation');
      try {
        const result = run(now, previous);
        db.exec('RELEASE operation');
        return result;
      } catch (error) {
        db.exec('ROLLBACK TO operation; RELEASE operation');
        denial = error;
      }
    });
    if (denial) throw denial;
    return value;
  }

  function active(now, currentPolicy, intent) {
    requireCondition(currentPolicy.stop === null, `Spending stopped: ${currentPolicy.stop}.`);
    requireCondition(!intent || currentPolicy.revision === intent.revision, 'Stale spending policy revision.');
    requireCondition(now.at < (intent?.expiresAt ?? policy.expiresAt) &&
      now.ledger < (intent?.expiresLedger ?? policy.expiresLedger), 'Spending authority expired.');
    requireCondition(!db.prepare("SELECT 1 FROM obligation WHERE phase = 'unknown' LIMIT 1").get(),
      'Unknown exposure requires independent reconciliation.');
  }

  function bound(value) {
    const intent = intentFor(policy, scope, value);
    return { intent, binding: digest('bagle/spending/intent/v1', intent) };
  }

  function exposure(now) {
    let reserved = 0n, issued = 0n, rolling = 0n, fees = 0n, count = 0, unknown = 0;
    for (const row of entries.iterate()) {
      const amount = BigInt(row.amount);
      if (row.phase === 'reserved') reserved += amount;
      else issued += amount;
      if (row.phase === 'unknown') unknown++;
      if (row.issued_at === null || now - row.issued_at < DAY) {
        rolling += amount;
        count++;
      }
      fees += BigInt(row.fees);
    }
    return { reserved, issued, rolling, fees, count, unknown };
  }

  function fits(currentPolicy, exposed, amount, fees, count) {
    requireCondition(exposed.reserved + exposed.issued + amount <= BigInt(currentPolicy.total) &&
      exposed.rolling + amount <= BigInt(currentPolicy.daily) && exposed.count + count <= MAX_DAILY_TRANSFERS,
    'Spending budget exceeded.');
    requireCondition(exposed.fees + fees <= BigInt(policy.totalFees), 'Cumulative fee limit exceeded.');
  }

  function approve(actor, role, column, request) {
    allowed(actor, role);
    const { intent, binding } = bound(request);
    return current((now, currentPolicy) => {
      active(now, currentPolicy, intent);
      const fees = BigInt(intent.resourceFee) + BigInt(intent.inclusionFee);
      db.prepare(`INSERT OR IGNORE INTO obligation (id, nonce, binding, amount, fees, expires_at, expires_ledger)
        VALUES (?, ?, ?, ?, ?, ?, ?)`).run(intent.obligation, intent.nonce, binding, intent.invocation.amount,
        String(fees), intent.expiresAt, intent.expiresLedger);
      const row = lookup.get(intent.obligation);
      requireCondition(row?.binding === binding && row.phase === 'proposed' && !row[column],
        'Consent replay or substituted obligation.');
      db.prepare(`UPDATE obligation SET ${column} = 1 WHERE id = ?`).run(intent.obligation);
      return binding;
    });
  }

  function reserve(actor, request) {
    allowed(actor, 'operator');
    const { intent, binding } = bound(request);
    return current((now, currentPolicy) => {
      active(now, currentPolicy, intent);
      const row = lookup.get(intent.obligation);
      requireCondition(row?.binding === binding && row.phase === 'proposed' && row.passkey && row.fee && row.ordinary,
        'Exact passkey consent, limited fee approval and transaction-source approval required.');
      fits(currentPolicy, exposure(now.at), BigInt(intent.invocation.amount), BigInt(intent.resourceFee) + BigInt(intent.inclusionFee), 1);
      db.prepare("UPDATE obligation SET phase = 'reserved' WHERE id = ?").run(intent.obligation);
      return { obligation: intent.obligation, binding, phase: 'reserved' };
    });
  }

  function authorize(actor, request) {
    allowed(actor, 'signer');
    const { intent, binding } = bound(request);
    return current((now, currentPolicy) => {
      active(now, currentPolicy, intent);
      const row = lookup.get(intent.obligation);
      requireCondition(row?.binding === binding && row.phase === 'reserved', 'No matching spend reservation or replay.');
      fits(currentPolicy, exposure(now.at), 0n, 0n, 0);
      const plan = planFor(policy, binding, intent);
      // Persist uncertainty before releasing a plan. A lost reply must not make it eligible to retry.
      db.prepare("UPDATE obligation SET phase = 'unknown', issued_at = ? WHERE id = ?").run(now.at, intent.obligation);
      return plan;
    });
  }

  function reconcile(actor, observation) {
    allowed(actor, 'auditor');
    requireCondition(exact(observation, ['obligation', 'binding', 'outcome', 'evidence']) &&
      isDigest(observation.binding) && isDigest(observation.evidence) &&
      ['applied', 'not-applied'].includes(observation.outcome), 'Independent fixture observation required.');
    return transaction(() => {
      const row = lookup.get(observation.obligation);
      requireCondition(row?.binding === observation.binding && row.phase === 'unknown' &&
        !db.prepare('SELECT 1 FROM obligation WHERE observation = ?').get(observation.evidence),
      'Observation is unbound, reused or already reconciled.');
      db.prepare('UPDATE obligation SET phase = ?, observation = ? WHERE id = ?').run(
        observation.outcome, observation.evidence, observation.obligation);
      // Neither outcome erases an issued authorization or makes the original obligation reusable.
      return observation.outcome;
    });
  }

  function stop(actor, permitted, reason) {
    allowed(actor, ...permitted);
    transaction(() => {
      db.prepare('UPDATE fixture SET stop = COALESCE(stop, ?), proposal = NULL WHERE id = 1').run(reason);
      db.exec("UPDATE obligation SET phase = 'void' WHERE phase IN ('proposed','reserved')");
    });
  }

  function snapshot(actor) {
    allowed(actor, 'operator', 'administrator', 'sponsor', 'auditor');
    // A read must not advance/rebase the authority clock or hide a stopped/unknown book.
    return transaction(() => {
      const currentPolicy = state.get();
      const { at, ledger: sequence, stop: reason, revision, total, daily } = currentPolicy;
      const { reserved, issued, rolling, fees, unknown } = exposure(at);
      return { source: SOURCE, scope, policyDigest: activePin(currentPolicy), revision, at, ledger: sequence,
        stop: reason, unknown, reserved: String(reserved), issued: String(issued), rolling: String(rolling), fees: String(fees),
        limits: { total, daily, totalFees: policy.totalFees } };
    });
  }

  function proposeBudget(actor, request) {
    allowed(actor, 'administrator');
    const limits = proposedLimits(request);
    return current((now, currentPolicy) => {
      active(now, currentPolicy);
      requireCondition(limits.expiresAt > now.at && limits.expiresAt <= policy.expiresAt &&
        currentPolicy.revision < 0xffff_ffff, 'Invalid proposal expiry or revision.');
      requireCondition(BigInt(limits.total) <= BigInt(policy.maximumTotal) &&
        BigInt(limits.daily) <= BigInt(policy.maximumDaily), 'Proposal exceeds sponsor ceilings.');
      const proposal = { networkId: policy.networkId, account: policy.account, scope, policyDigest: activePin(currentPolicy),
        revision: currentPolicy.revision + 1, ...limits };
      const pending = { ...proposal, digest: digest('bagle/spending/budget-proposal/v1', proposal),
        approvalMode: 'separate-fixture-principals-not-ml-dsa' };
      db.prepare('UPDATE fixture SET proposal = ? WHERE id = 1').run(JSON.stringify(pending));
      return pending;
    });
  }

  function approveBudget(actor, proposal) {
    allowed(actor, 'coApprover');
    return current((now, currentPolicy) => {
      active(now, currentPolicy);
      const pending = JSON.parse(currentPolicy.proposal);
      requireCondition(pending && exact(proposal, Object.keys(pending)) &&
        Object.keys(pending).every(key => proposal[key] === pending[key]) &&
        pending.policyDigest === activePin(currentPolicy) && pending.expiresAt > now.at, 'Stale or mismatched budget proposal.');
      db.prepare('UPDATE fixture SET total = ?, daily = ?, revision = ?, proposal = NULL WHERE id = 1').run(
        pending.total, pending.daily, pending.revision);
      db.exec("UPDATE obligation SET phase = 'void' WHERE phase IN ('proposed','reserved')");
      return { revision: pending.revision, total: pending.total, daily: pending.daily, approvalMode: pending.approvalMode };
    });
  }

  return Object.freeze({ scope,
    consent: (actor, request) => approve(actor, 'player', 'passkey', request),
    approveFee: (actor, request) => approve(actor, 'feePayer', 'fee', request),
    approveTransaction: (actor, request) => approve(actor, 'transactionSigner', 'ordinary', request),
    reserve, authorize, reconcile, snapshot, proposeBudget, approveBudget,
    stop: actor => stop(actor, ['operator', 'administrator', 'sponsor'], 'emergency-stop'),
    revoke: actor => stop(actor, ['administrator'], 'delegation-revoked'),
    withdraw: actor => stop(actor, ['player'], 'passkey-consent-withdrawn'),
    close() { if (!closed) { db.close(); closed = true; } },
  });
}
