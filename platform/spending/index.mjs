import { DAY, MAX_DAILY_TRANSFERS, SOURCE, checkedPolicy, digest, exact, intentFor, isDigest, ledger,
  obligationDigest, planFor, proposedLimits, requireCondition, scopeDigest, time } from './binding.mjs';
import { openSpendingStore } from './registry.mjs';
import { canonicalProposal, checkedKey, fingerprint, hybridPolicyDigest, hybridScope, matchesProposal, verifyApproval } from './hybrid.mjs';

export { OFFLINE_NETWORK_ID, SOURCE } from './binding.mjs';
export { playerConsent } from './passkey.mjs';
const roles = ['administrator', 'coApprover', 'sponsor', 'player', 'operator', 'signer', 'feePayer', 'transactionSigner', 'auditor'];
const pin = (registry, policy) => digest('bagle/spending/policy/v1', [registry, policy]);
export function spendingPolicyDigest(registry, policy) {
  requireCondition(isDigest(registry), 'A pinned spending registry is required.');
  return pin(registry, checkedTerms(policy));
}

function checkedTerms(value) {
  const policy = checkedPolicy(value);
  if (Object.hasOwn(policy, 'hybridPublicKey')) checkedKey(policy.hybridPublicKey);
  return policy;
}

export function openSpendingRegistry(path) {
  const store = openSpendingStore(path);
  return Object.freeze({ id: store.id, close: store.close,
    openPolicy(approval, principals, clock) {
      requireCondition(!store.closed, 'Spending registry is closed.');
      return openSpendingPolicy(store, approval, principals, clock);
    },
  });
}

/** Offline Node operator seam. Principals are distinct trusted host objects, not role labels or client claims.
 * The player principal represents fixture passkey consent only; no WebAuthn verification is claimed here.
 * A returned plan cannot sign or dispatch a transaction. All grants use the authoritative shared registry.
 */
function openSpendingPolicy(store, { policy: terms, approvedDigest }, principals, clock) {
  const { db, transact } = store;
  const policy = checkedTerms(terms);
  requireCondition(isDigest(approvedDigest) && pin(store.id, policy) === approvedDigest && exact(principals, roles) &&
    roles.every(role => principals[role] !== null && typeof principals[role] === 'object') &&
    new Set(roles.map(role => principals[role])).size === roles.length && typeof clock === 'function',
    'Exact offline policy approval and separated principals required.');
  const actors = { ...principals };
  const hybrid = Object.hasOwn(policy, 'hybridPublicKey');
  const scope = hybrid ? hybridScope(policy) : scopeDigest(store.id, policy);
  let closed = false;
  transact(() => {
    const created = db.prepare(`INSERT OR IGNORE INTO policy (id, account, at, ledger, revision, total, daily)
      VALUES (?, ?, 0, 0, 1, ?, ?)`).run(approvedDigest, policy.account, policy.total, policy.daily);
    requireCondition(db.prepare('SELECT id FROM policy WHERE account = ?').get(policy.account).id === approvedDigest,
      'Account belongs to a different spending policy.');
    if (hybrid && created.changes === 1) {
      db.prepare('INSERT INTO hybrid_key (policy, active) VALUES (?, ?)').run(approvedDigest, policy.hybridPublicKey);
    }
  });

  const state = db.prepare(`SELECT at, ledger, stop, revision, total, daily, proposal, active AS active_key
    FROM policy LEFT JOIN hybrid_key ON hybrid_key.policy = policy.id WHERE policy.id = ?`);
  const activePin = current => current.revision === 1 ? approvedDigest :
      digest('bagle/spending/active-policy/v1', [approvedDigest, current.revision, current.total, current.daily]);
  const lookup = db.prepare('SELECT binding, passkey, fee, ordinary, phase FROM obligation WHERE policy = ? AND id = ?');
  const entries = db.prepare(`SELECT amount, fees, issued_at, phase FROM obligation
    WHERE policy = ? AND phase IN ('reserved','unknown','applied','not-applied')`);

  function allowed(actor, ...permitted) {
    requireCondition(!closed && !store.closed && permitted.some(role => actors[role] === actor), 'Spending role required.');
  }

  function current(run) {
    let denial;
    const value = transact(() => {
      // Sample the trusted host clock only after the SQLite writer lock has been acquired.
      const now = clock();
      requireCondition(exact(now, ['at', 'ledger']) && time(now.at) && ledger(now.ledger), 'Invalid fixture clock.');
      const previous = state.get(approvedDigest);
      requireCondition(now.at >= previous.at && now.ledger >= previous.ledger, 'Fixture clock reset.');
      db.prepare('UPDATE policy SET at = ?, ledger = ? WHERE id = ?').run(now.at, now.ledger, approvedDigest);
      db.prepare(`UPDATE obligation SET phase = 'void' WHERE policy = ? AND phase IN ('proposed','reserved') AND
        (expires_at <= ? OR expires_ledger <= ?)`).run(approvedDigest, now.at, now.ledger);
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
    requireCondition(!db.prepare("SELECT 1 FROM obligation WHERE policy = ? AND phase = 'unknown' LIMIT 1").get(approvedDigest),
      'Unknown exposure requires independent reconciliation.');
  }

  function bound(value) {
    const intent = intentFor(policy, scope, value);
    return { intent, binding: digest('bagle/spending/intent/v1', intent) };
  }

  function exposure(now) {
    let reserved = 0n, issued = 0n, rolling = 0n, fees = 0n, count = 0, unknown = 0;
    for (const row of entries.iterate(approvedDigest)) {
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
      db.prepare(`INSERT OR IGNORE INTO obligation (policy, id, nonce, binding, amount, fees, expires_at, expires_ledger)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(approvedDigest, intent.obligation, intent.nonce, binding, intent.invocation.amount,
        String(fees), intent.expiresAt, intent.expiresLedger);
      const row = lookup.get(approvedDigest, intent.obligation);
      requireCondition(row?.binding === binding && row.phase === 'proposed' && !row[column],
        'Consent replay or substituted obligation.');
      db.prepare(`UPDATE obligation SET ${column} = 1 WHERE policy = ? AND id = ?`).run(approvedDigest, intent.obligation);
      return binding;
    });
  }

  function reserve(actor, request) {
    allowed(actor, 'operator');
    const { intent, binding } = bound(request);
    return current((now, currentPolicy) => {
      active(now, currentPolicy, intent);
      const row = lookup.get(approvedDigest, intent.obligation);
      requireCondition(row?.binding === binding && row.phase === 'proposed' && row.passkey && row.fee && row.ordinary,
        'Exact passkey consent, limited fee approval and transaction-source approval required.');
      fits(currentPolicy, exposure(now.at), BigInt(intent.invocation.amount), BigInt(intent.resourceFee) + BigInt(intent.inclusionFee), 1);
      const claim = db.prepare('INSERT OR IGNORE INTO claim (id, policy, obligation) VALUES (?, ?, ?)').run(
        obligationDigest(policy, intent.obligation), approvedDigest, intent.obligation);
      requireCondition(claim.changes === 1, 'Obligation already claimed.');
      db.prepare("UPDATE obligation SET phase = 'reserved' WHERE policy = ? AND id = ?").run(approvedDigest, intent.obligation);
      return { obligation: intent.obligation, binding, phase: 'reserved' };
    });
  }

  function authorize(actor, request) {
    allowed(actor, 'signer');
    const { intent, binding } = bound(request);
    return current((now, currentPolicy) => {
      active(now, currentPolicy, intent);
      const row = lookup.get(approvedDigest, intent.obligation);
      requireCondition(row?.binding === binding && row.phase === 'reserved', 'No matching spend reservation or replay.');
      fits(currentPolicy, exposure(now.at), 0n, 0n, 0);
      const plan = planFor(policy, binding, intent);
      // Persist uncertainty before releasing a plan. A lost reply must not make it eligible to retry.
      db.prepare("UPDATE obligation SET phase = 'unknown', issued_at = ? WHERE policy = ? AND id = ?").run(
        now.at, approvedDigest, intent.obligation);
      return plan;
    });
  }

  function reconcile(actor, observation) {
    allowed(actor, 'auditor');
    requireCondition(exact(observation, ['obligation', 'binding', 'outcome', 'evidence']) &&
      isDigest(observation.binding) && isDigest(observation.evidence) &&
      ['applied', 'not-applied'].includes(observation.outcome), 'Independent fixture observation required.');
    return transact(() => {
      const row = lookup.get(approvedDigest, observation.obligation);
      requireCondition(row?.binding === observation.binding && row.phase === 'unknown' &&
        !db.prepare('SELECT 1 FROM obligation WHERE observation = ?').get(observation.evidence),
      'Observation is unbound, reused or already reconciled.');
      db.prepare('UPDATE obligation SET phase = ?, observation = ? WHERE policy = ? AND id = ?').run(
        observation.outcome, observation.evidence, approvedDigest, observation.obligation);
      // Neither outcome erases an issued authorization or makes the original obligation reusable.
      return observation.outcome;
    });
  }

  function stop(actor, permitted, reason) {
    allowed(actor, ...permitted);
    transact(() => {
      db.prepare('UPDATE policy SET stop = COALESCE(stop, ?), proposal = NULL WHERE id = ?').run(reason, approvedDigest);
      db.prepare("UPDATE obligation SET phase = 'void' WHERE policy = ? AND phase IN ('proposed','reserved')").run(approvedDigest);
    });
  }

  function snapshot(actor) {
    allowed(actor, 'operator', 'administrator', 'sponsor', 'auditor');
    // A read must not advance/rebase the authority clock or hide a stopped/unknown book.
    return transact(() => {
      const currentPolicy = state.get(approvedDigest);
      const { at, ledger: sequence, stop: reason, revision, total, daily } = currentPolicy;
      const { reserved, issued, rolling, fees, unknown } = exposure(at);
      const keyDigest = hybrid ? fingerprint(currentPolicy.active_key) : undefined;
      const policyDigest = hybrid ? hybridPolicyDigest(policy, scope, currentPolicy, keyDigest) : activePin(currentPolicy);
      return { source: SOURCE, scope, policyDigest, revision, at, ledger: sequence,
        stop: reason, unknown, reserved: String(reserved), issued: String(issued), rolling: String(rolling), fees: String(fees),
        limits: { total, daily, totalFees: policy.totalFees },
        ...(hybrid ? { registryPolicyDigest: approvedDigest, keyDigest } : {}) };
    });
  }

  function proposeBudget(actor, request) {
    allowed(actor, 'administrator');
    requireCondition(!hybrid, 'Hybrid policy requires an exact ML-DSA-65 proposal.');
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
      db.prepare('UPDATE policy SET proposal = ? WHERE id = ?').run(JSON.stringify(pending), approvedDigest);
      return pending;
    });
  }

  function approveBudget(actor, proposal) {
    allowed(actor, 'coApprover');
    requireCondition(!hybrid, 'Hybrid policy requires ML-DSA-65 approval.');
    return current((now, currentPolicy) => {
      active(now, currentPolicy);
      const pending = JSON.parse(currentPolicy.proposal);
      requireCondition(pending && exact(proposal, Object.keys(pending)) &&
        Object.keys(pending).every(key => proposal[key] === pending[key]) &&
        pending.policyDigest === activePin(currentPolicy) && pending.expiresAt > now.at, 'Stale or mismatched budget proposal.');
      advance(pending.total, pending.daily, pending.revision);
      return { revision: pending.revision, total: pending.total, daily: pending.daily, approvalMode: pending.approvalMode };
    });
  }

  function advance(total, daily, revision) {
    db.prepare('UPDATE policy SET total = ?, daily = ?, revision = ?, proposal = NULL WHERE id = ?').run(total, daily, revision, approvedDigest);
    db.prepare("UPDATE obligation SET phase = 'void' WHERE policy = ? AND phase IN ('proposed','reserved')").run(approvedDigest);
  }

  function proposeHybridChange(actor, request) {
    allowed(actor, 'administrator');
    requireCondition(hybrid, 'No pinned hybrid policy.');
    return current((now, currentPolicy) => {
      active(now, currentPolicy);
      const proposal = canonicalProposal(policy, scope, currentPolicy, now, request);
      db.prepare('UPDATE policy SET proposal = ? WHERE id = ?').run(JSON.stringify(proposal), approvedDigest);
      return proposal;
    });
  }

  function approveHybridChange(actor, proposal, proofs) {
    allowed(actor, 'administrator');
    requireCondition(hybrid, 'No pinned hybrid policy.');
    return current((now, currentPolicy) => {
      active(now, currentPolicy);
      const pending = JSON.parse(currentPolicy.proposal);
      requireCondition(pending && matchesProposal(proposal, pending), 'Stale or mismatched hybrid proposal.');
      const { action, expiresAt, expiresLedger } = pending;
      const canonical = canonicalProposal(policy, scope, currentPolicy, now, { action, expiresAt, expiresLedger });
      requireCondition(matchesProposal(pending, canonical), 'Stale or mismatched hybrid proposal.');
      verifyApproval(currentPolicy.active_key, canonical, proofs);

      if (action.kind === 'rotate') {
        db.prepare('UPDATE hybrid_key SET active = ? WHERE policy = ?').run(action.publicKey, approvedDigest);
      }
      const total = action.kind === 'budget' ? action.total : currentPolicy.total;
      const daily = action.kind === 'budget' ? action.daily : currentPolicy.daily;
      advance(total, daily, pending.revision);
      return { revision: pending.revision, total, daily, approvalMode: 'administrator-and-ml-dsa-65' };
    });
  }

  return Object.freeze({ scope,
    consent: (actor, request) => approve(actor, 'player', 'passkey', request),
    approveFee: (actor, request) => approve(actor, 'feePayer', 'fee', request),
    approveTransaction: (actor, request) => approve(actor, 'transactionSigner', 'ordinary', request),
    reserve, authorize, reconcile, snapshot, proposeBudget, approveBudget, proposeHybridChange, approveHybridChange,
    stop: actor => stop(actor, ['operator', 'administrator', 'sponsor'], 'emergency-stop'),
    revoke: actor => stop(actor, ['administrator'], 'delegation-revoked'),
    withdraw: actor => stop(actor, ['player'], 'passkey-consent-withdrawn'),
    close() { closed = true; },
  });
}
