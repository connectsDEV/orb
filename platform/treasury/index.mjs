import { ARTIFACT, BATCH, DAY, EXERCISE, GRANT_WINDOW, PROJECT, amount, digest, id, insist, keys,
  laneFor, proposalFor, readSnapshot, routes, same, time } from './policy.mjs';
import { dispatchEnvelope, evidenceContinuity, inspectSettlement } from './settlement.mjs';
import { dispatchFrom, openJournal } from './store.mjs';

export { ARTIFACT, EXERCISE, PROJECT, routes };
export const treasuryRoles = Object.freeze(['owner', 'proposer', 'operator', 'observer', 'auditor',
  ...Object.keys(routes).flatMap(lane => [`${lane}:sponsor`, `${lane}:recipient`]),
  ...Object.keys(BATCH).flatMap(network => [`${network}:asset-signer`, `${network}:fee-signer`])]);

const EXPOSURE_REFUSALS = Object.freeze({
  'rolling-debit-limit': 'Rolling 24-hour debit limit reached.',
  'gross-principal-cap': 'Gross principal cap exceeded.',
  'initial-dispatch-used': 'This fixture lane has already used its initial dispatch.',
  'gross-fee-cap': 'Gross fee cap exceeded.',
});

function bindPlan(proposal, operation) {
  return { ...proposal, operation, project: PROJECT, exercise: EXERCISE, artifact: ARTIFACT };
}

function laneStateConflicts(current, incoming) {
  const aligned = current.direction === incoming.direction;
  return current.sourceAvailable !== (aligned ? incoming.sourceAvailable : incoming.targetAvailable) ||
    current.targetAvailable !== (aligned ? incoming.targetAvailable : incoming.sourceAvailable) ||
    Object.entries(current.feeBalances).some(([purse, balance]) =>
      Object.hasOwn(incoming.feeBalances, purse) && incoming.feeBalances[purse] !== balance) ||
    (aligned && (current.ready !== incoming.ready || current.trustlineDigest !== incoming.trustlineDigest ||
      !same(current.fees, incoming.fees)));
}

function approvalsFor(plan) {
  return [`${plan.lane}:sponsor`, `${plan.lane}:recipient`, `${plan.source.network}:asset-signer`,
    ...new Set(plan.fees.map(fee => `${fee.network}:fee-signer`))];
}

/** Offline host boundary. Role capabilities and the clock come from the trusted host, not a request or agent message. */
export function openTreasury({ path, principals, clock }) {
  insist(keys(principals, treasuryRoles) && treasuryRoles.every(role =>
    principals[role] !== null && typeof principals[role] === 'object') && new Set(Object.values(principals)).size === treasuryRoles.length &&
    typeof clock === 'function', 'Distinct treasury principals and a trusted clock are required.');
  const roleOf = new Map(treasuryRoles.map(role => [principals[role], role]));
  const journal = openJournal(path);
  const { db, transact } = journal;
  const state = db.prepare('SELECT at, stopped FROM treasury');
  const needFor = db.prepare('SELECT root, lane FROM need WHERE obligation = ?');
  const legFor = db.prepare('SELECT * FROM leg WHERE root = ? AND leg = ?');
  const byPlan = db.prepare('SELECT * FROM leg WHERE plan_id = ?');
  const evidenceFor = db.prepare('SELECT * FROM snapshot WHERE root = ? AND leg = ?');
  const laneObservation = db.prepare(`SELECT root, leg, observed_at, evidence, ambiguous FROM lane_observation
    JOIN snapshot USING(root, leg) WHERE lane = ?`);
  const sameTimeEvidence = db.prepare(`SELECT snapshot.root, snapshot.leg, snapshot.evidence
    FROM snapshot JOIN need USING(root) WHERE need.lane = ? AND snapshot.observed_at = ?`);
  const grantFor = db.prepare('SELECT * FROM permission WHERE id = ?');
  const pending = db.prepare("SELECT 1 FROM leg WHERE status IN ('reserved', 'unknown', 'held') LIMIT 1");
  let closed = false;

  function allowed(actor, ...roles) {
    insist(!closed && roles.includes(roleOf.get(actor)), 'Treasury role required.');
  }

  function run(action, onRefusal) {
    const result = transact(() => {
      const { at, stopped } = state.get();
      const now = clock();
      insist(time(now) && now >= at, 'Treasury clock cannot go backwards.');
      db.prepare('UPDATE treasury SET at = ?').run(now);
      db.exec('SAVEPOINT instruction');
      try {
        return { value: action(now, stopped) };
      } catch (error) {
        db.exec('ROLLBACK TO instruction');
        onRefusal?.(now);
        return { error };
      } finally {
        db.exec('RELEASE instruction');
      }
    });
    if (result.error) throw result.error;
    return result.value;
  }

  // A failed preflight must supersede even a still-fresh positive snapshot.
  // Never store the rejected fee or route as approved evidence.
  function fence(lane, at, now) {
    if (!time(at) || at > now) at = now;
    db.prepare(`INSERT INTO lane_refusal VALUES (?, ?) ON CONFLICT(lane)
      DO UPDATE SET at = max(at, excluded.at)`).run(lane, at);
  }

  function refuseLane(actor, lane, at) {
    allowed(actor, 'observer');
    laneFor(lane);
    run(now => fence(lane, at, now));
  }

  function observe(actor, evidence, reviewedLane) {
    allowed(actor, 'observer');
    if (reviewedLane !== undefined) laneFor(reviewedLane);
    return run(now => {
      insist(reviewedLane === undefined || reviewedLane === evidence.lane, 'Wrong preflight lane.');
      readSnapshot(evidence, now);
      const old = needFor.get(evidence.obligation);
      const root = digest(ARTIFACT, PROJECT, evidence.obligation);
      insist(!old || old.lane === evidence.lane, 'Obligation is already bound to a different adapter.');
      if (evidence.direction === 'reverse') insist(legFor.get(root, 'forward')?.status === 'credited',
        'Only a reconciled original credit can support a return.');
      if (!old) db.prepare('INSERT INTO need VALUES (?, ?, ?)').run(evidence.obligation, root, evidence.lane);
      const latest = laneObservation.get(evidence.lane);
      insist(!latest || latest.observed_at <= evidence.at, 'Treasury evidence must advance.');
      let ambiguous = false;
      if (latest?.observed_at === evidence.at) {
        ambiguous = !!latest.ambiguous;
        if (!ambiguous) {
          for (const row of sameTimeEvidence.iterate(evidence.lane, evidence.at)) {
            const current = JSON.parse(row.evidence);
            const sameNeedAndDirection = row.root === root && row.leg === evidence.direction;
            if (sameNeedAndDirection ? !same(current, evidence) : laneStateConflicts(current, evidence)) {
              ambiguous = true;
              break;
            }
          }
        }
      }
      db.prepare(`INSERT INTO snapshot VALUES (?, ?, ?, ?) ON CONFLICT(root, leg)
        DO UPDATE SET observed_at = excluded.observed_at, evidence = excluded.evidence`)
        .run(root, evidence.direction, evidence.at, JSON.stringify(evidence));
      db.prepare(`INSERT INTO lane_observation VALUES (?, ?, ?, ?) ON CONFLICT(lane)
        DO UPDATE SET root = excluded.root, leg = excluded.leg, ambiguous = excluded.ambiguous`)
        .run(evidence.lane, root, evidence.direction, Number(ambiguous));
      return root;
    }, reviewedLane === undefined ? undefined : now => fence(reviewedLane, evidence.at, now));
  }

  function assess(root, direction, lane, now) {
    const latest = laneObservation.get(lane);
    if (db.prepare('SELECT 1 FROM lane_refusal WHERE lane = ? AND at >= ?').get(lane, latest.observed_at)) {
      return { status: 'abstain', reason: 'failed-preflight' };
    }
    if (latest.ambiguous) return { status: 'abstain', reason: 'ambiguous-lane-evidence' };
    if (latest.root !== root || latest.leg !== direction) {
      insist(evidenceFor.get(root, direction), 'No independent evidence for this direction.');
      return { status: 'abstain', reason: 'superseded-lane-evidence' };
    }
    return proposalFor(JSON.parse(latest.evidence), now);
  }

  function propose(actor, request) {
    allowed(actor, 'proposer');
    insist(keys(request, ['obligation', 'lane', 'direction']) && id(request.obligation) &&
      ['forward', 'reverse'].includes(request.direction), 'Use a recorded obligation and exact route, not instructions in text.');
    laneFor(request.lane);
    return run((now, stopped) => {
      if (stopped) return { status: 'abstain', reason: 'stopped' };
      const need = needFor.get(request.obligation);
      insist(need && need.lane === request.lane, 'No independent evidence for this obligation and adapter.');
      const { root } = need;
      const { direction } = request;
      const previous = legFor.get(root, direction);
      if (pending.get()) return { status: 'abstain', reason: 'prior-delivery-unresolved', operation: root };
      if (previous && previous.status !== 'proposed') return { status: 'abstain', reason: 'obligation-already-used', operation: root };
      const proposal = assess(root, direction, need.lane, now);
      if (proposal.status === 'abstain') return proposal;
      const plan = bindPlan(proposal, root);
      const exposure = exposureRefusal(plan, now);
      if (exposure) return { status: 'abstain', reason: exposure };
      const planId = digest(journal.id, plan);
      db.prepare(`INSERT INTO leg (root, leg, plan_id, plan, status) VALUES (?, ?, ?, ?, 'proposed')
        ON CONFLICT(root, leg) DO UPDATE SET plan_id = excluded.plan_id, plan = excluded.plan`)
        .run(root, direction, planId, JSON.stringify(plan));
      return { ...plan, planId };
    });
  }

  function grant(actor, terms) {
    allowed(actor, 'owner');
    insist(keys(terms, ['id', 'project', 'exercise', 'artifact', 'planId', 'issuedAt', 'expiresAt', 'fixtureEndsAt']) &&
      id(terms.id) && id(terms.planId) && terms.project === PROJECT && terms.exercise === EXERCISE && terms.artifact === ARTIFACT,
      'Grant must name the exact treasury exercise, artifact, project and proposal.');
    return run((now, stopped) => {
      const entry = byPlan.get(terms.planId);
      insist(!stopped && entry?.status === 'proposed' && time(terms.issuedAt) && terms.issuedAt <= now &&
        time(terms.expiresAt) && time(terms.fixtureEndsAt) && terms.expiresAt > now &&
        terms.expiresAt - terms.issuedAt <= GRANT_WINDOW && terms.expiresAt <= terms.fixtureEndsAt &&
        terms.expiresAt <= JSON.parse(entry.plan).dueAt, 'Grant is stopped, expired or outside its fixture window.');
      insist(!grantFor.get(terms.id), 'Grant identity already used.');
      const plan = currentPlan(entry, now);
      checkExposure(plan, now);
      db.prepare('INSERT INTO permission VALUES (?, ?, ?, ?)')
        .run(terms.id, terms.planId, terms.expiresAt, JSON.stringify(approvalsFor(plan)));
      return terms.id;
    });
  }

  function consent(actor, grantId, planId) {
    insist(!closed && id(grantId) && id(planId), 'Exact grant and proposal required.');
    return run((now, stopped) => {
      const terms = grantFor.get(grantId);
      const entry = byPlan.get(planId);
      insist(!stopped && terms?.plan_id === planId && terms.expires > now && entry?.status === 'proposed',
        'No active grant for this proposal.');
      const role = roleOf.get(actor);
      insist(JSON.parse(terms.roles).includes(role), 'This principal cannot consent to that grant.');
      currentPlan(entry, now);
      const prior = db.prepare('SELECT withdrawn FROM consent WHERE permission = ? AND role = ?').get(grantId, role);
      insist(!prior?.withdrawn, 'Consent was withdrawn for this grant.');
      db.prepare('INSERT OR IGNORE INTO consent VALUES (?, ?, 0)').run(grantId, role);
    });
  }

  function withdraw(actor, grantId, planId) {
    insist(!closed && id(grantId) && id(planId), 'Exact grant and proposal required.');
    return run(() => {
      const grant = grantFor.get(grantId);
      const dispatched = db.prepare('SELECT 1 FROM leg WHERE grant_id = ? AND dispatch_at IS NOT NULL').get(grantId);
      insist(grant?.plan_id === planId && !dispatched, 'No undispatched grant for this proposal.');
      const role = roleOf.get(actor);
      insist(JSON.parse(grant.roles).includes(role), 'This principal cannot withdraw consent to that grant.');
      db.prepare(`INSERT INTO consent VALUES (?, ?, 1) ON CONFLICT(permission, role)
        DO UPDATE SET withdrawn = 1`).run(grantId, role);
    });
  }

  function currentPlan(entry, now) {
    const plan = JSON.parse(entry.plan);
    const fresh = assess(entry.root, entry.leg, plan.lane, now);
    insist(fresh.status === 'proposed' && digest(journal.id, bindPlan(fresh, entry.root)) === entry.plan_id,
      'Proposal no longer matches fresh treasury evidence.');
    if (entry.leg === 'reverse') insist(legFor.get(entry.root, 'forward')?.status === 'credited',
      'Original credit has not been independently reconciled.');
    return plan;
  }

  function activeGrant(grantId, entry, now) {
    const grant = grantFor.get(grantId);
    insist(grant?.plan_id === entry.plan_id && grant.expires > now, 'Fresh exact grant required.');
    const consents = new Set(db.prepare('SELECT role FROM consent WHERE permission = ? AND withdrawn = 0')
      .all(grantId).map(row => row.role));
    insist(JSON.parse(grant.roles).every(role => consents.has(role)), 'Sponsor, recipient and independent signers must consent.');
    return grant;
  }

  function exposureRefusal(plan, now) {
    const lane = laneFor(plan.lane);
    const batch = new Map();
    const perAction = new Map();
    let principal = amount(plan.canonical);
    let initialUsed = false;
    const saveFee = (laneId, network, kind, units) => {
      const fee = amount(units);
      batch.set(network, (batch.get(network) ?? 0n) + fee);
      if (laneId === plan.lane) perAction.set(kind, (perAction.get(kind) ?? 0n) + fee);
    };
    for (const fee of plan.fees) saveFee(plan.lane, fee.network, fee.kind, fee.max);
    for (const row of db.prepare("SELECT plan, status, dispatch_at, outcome FROM leg WHERE dispatch_at IS NOT NULL").iterate()) {
      const prior = JSON.parse(row.plan);
      const final = row.status === 'credited' || row.status === 'not-applied';
      if (prior.lane === plan.lane) {
        if (now - row.dispatch_at < DAY) return 'rolling-debit-limit';
        if (prior.direction === 'forward') initialUsed = true;
        if (row.status !== 'not-applied') principal += amount(prior.canonical);
      }
      const fees = final ? JSON.parse(row.outcome).fees : prior.fees;
      for (const fee of fees) saveFee(prior.lane, fee.network, fee.kind, final ? fee.amount : fee.max);
    }
    if (principal > 2n * amount(lane.sharedUnit)) return 'gross-principal-cap';
    if (initialUsed && plan.direction === 'forward') return 'initial-dispatch-used';
    if (lane.fees.some(fee => (perAction.get(fee.kind) ?? 0n) > 2n * amount(fee.cap)) ||
      Object.entries(BATCH).some(([network, cap]) => (batch.get(network) ?? 0n) > amount(cap))) return 'gross-fee-cap';
    return null;
  }

  function checkExposure(plan, now) {
    const refusal = exposureRefusal(plan, now);
    insist(!refusal, EXPOSURE_REFUSALS[refusal]);
  }

  function reserve(actor, planId, grantId) {
    allowed(actor, 'operator');
    insist(id(planId) && id(grantId), 'Exact proposal and grant required.');
    return run((now, stopped) => {
      insist(!stopped && !pending.get(), 'Treasury is stopped or a prior reservation or delivery remains unresolved.');
      const entry = byPlan.get(planId);
      insist(entry?.status === 'proposed', 'Only one reservation is permitted per operation leg.');
      const plan = currentPlan(entry, now);
      activeGrant(grantId, entry, now);
      checkExposure(plan, now);
      db.prepare("UPDATE leg SET status = 'reserved', grant_id = ? WHERE plan_id = ?").run(grantId, planId);
      return { operation: entry.root, leg: entry.leg, status: 'reserved' };
    });
  }

  function dispatch(actor, planId, grantId) {
    allowed(actor, 'operator');
    insist(id(planId) && id(grantId), 'Exact reserved proposal and grant required.');
    return run((now, stopped) => {
      const entry = byPlan.get(planId);
      insist(!stopped && entry?.status === 'reserved' && entry.grant_id === grantId,
        'Treasury is stopped or this exact reservation is not dispatchable.');
      const plan = currentPlan(entry, now);
      const grant = activeGrant(grantId, entry, now);
      checkExposure(plan, now);
      const envelope = dispatchEnvelope(journal.id, planId, plan, grantId, grant.expires, now);
      db.prepare("UPDATE leg SET status = 'unknown', dispatch_at = ?, envelope = ? WHERE plan_id = ?")
        .run(now, JSON.stringify(envelope), planId);
      return envelope;
    });
  }

  function cancel(actor, operation, direction) {
    allowed(actor, 'operator');
    return run(() => {
      const entry = legFor.get(operation, direction);
      insist(entry?.status === 'reserved', 'Only a never-dispatched reservation can be cancelled.');
      db.prepare("UPDATE leg SET status = 'cancelled' WHERE root = ? AND leg = ?").run(operation, direction);
    });
  }

  function stop(actor) {
    allowed(actor, 'owner', 'operator');
    return run(() => { db.prepare('UPDATE treasury SET stopped = 1').run(); });
  }

  const inputFor = db.prepare('SELECT id, evidence FROM settlement_input WHERE root = ? AND leg = ?');

  function recordSettlement(actor, operation, direction, evidence) {
    allowed(actor, 'observer');
    return run(now => {
      const { envelope, previous, published } = dispatchFrom(db, operation, direction);
      const report = inspectSettlement(envelope, evidence);
      insist(evidence.observedAt <= now, 'Observation is in the future.');
      const audit = evidenceContinuity(evidence, report, published ?? previous);
      if (published?.evidenceId === audit.evidenceId) return audit.evidenceId;
      db.prepare(`INSERT INTO settlement_input VALUES (?, ?, ?, ?, ?) ON CONFLICT(root, leg)
        DO UPDATE SET id = excluded.id, evidence = excluded.evidence, audit = excluded.audit`)
        .run(operation, direction, audit.evidenceId, JSON.stringify(evidence), JSON.stringify({ ...report, ...audit }));
      return audit.evidenceId;
    });
  }

  function inspectInput(operation, direction, observationId) {
    const { envelope, previous } = dispatchFrom(db, operation, direction);
    const input = inputFor.get(operation, direction);
    insist(id(observationId) && input?.id === observationId, 'Current independent observation required.');
    const evidence = JSON.parse(input.evidence);
    const report = inspectSettlement(envelope, evidence);
    const audit = evidenceContinuity(evidence, report, previous);
    return { report, audit, previous };
  }

  function audit(actor, operation, direction, observationId) {
    allowed(actor, 'auditor');
    return inspectInput(operation, direction, observationId).report;
  }

  function reconcile(actor, operation, direction, observationId) {
    allowed(actor, 'operator');
    return run(() => {
      const { report, audit, previous } = inspectInput(operation, direction, observationId);
      if (previous?.evidenceId === audit.evidenceId) return report;
      const claim = db.prepare('SELECT dispatch FROM receipt WHERE coordinate = ?');
      const record = db.prepare('INSERT OR IGNORE INTO receipt VALUES (?, ?)');
      for (const coordinate of report.coordinates) {
        const old = claim.get(coordinate);
        insist(!old || old.dispatch === report.dispatch, 'Receipt already belongs to another dispatch.');
        record.run(coordinate, report.dispatch);
      }
      db.prepare('UPDATE leg SET status = ?, outcome = ? WHERE root = ? AND leg = ?')
        .run(report.status, JSON.stringify({ ...report, ...audit }), operation, direction);
      return report;
    });
  }

  function status(actor, operation) {
    allowed(actor, 'owner', 'operator', 'auditor');
    return { stopped: !!state.get().stopped, legs: db.prepare(`SELECT leg, status FROM leg WHERE root = ?
      ORDER BY leg`).all(operation).map(row => ({ ...row })) };
  }

  return Object.freeze({ observe, refuseLane, propose, grant, consent, withdraw, reserve, dispatch, cancel, stop,
    recordSettlement, reconcile, audit, status,
    close() { if (!closed) { journal.close(); closed = true; } } });
}
