import { createHash, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { routes } from '../treasury/index.mjs';

export const EXERCISE = 'contributor-share-preflight';
export const contributorRoles = Object.freeze(['owner', 'creator', 'participant', 'payee', 'fee-payer', 'signer', 'operator',
  'entitlement-observer', 'payee-observer', 'quote-observer', 'settlement-observer', 'auditor']);

const mode = 'offline-fixture';
const delivery = Object.freeze({ status: 'held', reason: 'no-qualified-rail' });
const denominations = Object.freeze({ arc: 'arc-native-usdc-18', stellar: 'xlm-stroops', sepolia: 'eth-wei' });
const networks = Object.keys(denominations);
const scopeKeys = ['project', 'artifact', 'exercise'];
const observationKeys = [...scopeKeys, 'obligation', 'at', 'expiresAt'];
const minute = 60_000;
const time = n => Number.isSafeInteger(n) && n >= 0;
const id = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(value);
const fixtureId = value => id(value) && value.startsWith('fixture-') && value.length > 8;
const exact = (value, keys) => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const actorToken = actor => actor !== null && typeof actor === 'object';

function requireThat(condition, message) {
  if (!condition) throw new Error(message);
}

function units(value) {
  requireThat(typeof value === 'string' && /^(0|[1-9][0-9]{0,35})$/.test(value), 'Use exact nonnegative subunits.');
  return BigInt(value);
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  }
  return value;
}

const encode = value => JSON.stringify(canonical(value));
const digest = value => createHash('sha256').update(encode(value)).digest('hex');
const same = (first, second) => encode(first) === encode(second);
const routeFor = lane => Object.hasOwn(routes, lane) ? routes[lane] : null;

function endpoints(lane, network) {
  const route = routeFor(lane);
  const forward = network === route?.target.network;
  requireThat(route && (forward || network === route.source.network), 'The chosen network has no matching fixture asset.');
  return forward ? [route.source, route.target] : [route.target, route.source];
}

function checkDestination(destination) {
  requireThat(exact(destination, ['network', 'epoch', 'account', 'asset']) && Object.hasOwn(denominations, destination.network) &&
    destination.epoch === `fixture-${destination.network}-1` && fixtureId(destination.account) && fixtureId(destination.asset),
  'A named synthetic destination, asset and network epoch are required.');
}

function readFees(lane, source, target, quoted) {
  const actions = routes[lane].fees.filter(fee => fee.network === source.network || fee.kind === `${target.network}-execution`);
  requireThat(exact(quoted, actions.map(fee => fee.kind)), 'The quote must include each exact fee action, including zero fees.');
  let overCap = false;
  const fees = actions.map(({ kind, network, cap }) => {
    const max = quoted[kind];
    if (units(max) > units(cap)) overCap = true;
    return { kind, network, denomination: denominations[network], max };
  });
  return { fees, overCap };
}

export function openContributors({ path, policy, principals, clock }) {
  requireThat(typeof path === 'string' && path.length > 0 && path !== ':memory:' && typeof clock === 'function' &&
    exact(principals, contributorRoles) && contributorRoles.every(role => actorToken(principals[role])) &&
    new Set(Object.values(principals)).size === contributorRoles.length, 'A durable path, trusted clock and separate contributor roles are required.');
  requireThat(exact(policy, ['project', 'artifact', 'participant', 'payee', 'fixtureEndsAt', 'feeCaps']) &&
    id(policy.project) && typeof policy.artifact === 'string' && /^[0-9a-f]{64}$/.test(policy.artifact) &&
    fixtureId(policy.participant) && fixtureId(policy.payee) && policy.participant !== policy.payee && time(policy.fixtureEndsAt) &&
    exact(policy.feeCaps, networks), 'An exact offline contributor policy is required.');
  const feeCaps = new Map(networks.map(network => [network, units(policy.feeCaps[network])]));
  const policyBytes = encode(policy);
  const { project, artifact, participant, payee, fixtureEndsAt } = policy;
  const scope = { project, artifact, exercise: EXERCISE };
  const roleOf = new Map(contributorRoles.map(role => [principals[role], role]));
  const db = new DatabaseSync(resolve(path), { timeout: 5000 });
  const sql = statement => db.prepare(statement);
  const transaction = action => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  };
  let journal;
  try {
    const location = realpathSync.native(path);
    journal = transaction(() => {
      db.exec(`CREATE TABLE IF NOT EXISTS contributor_book (
        singleton INTEGER PRIMARY KEY CHECK(singleton = 1), id TEXT NOT NULL, location TEXT NOT NULL,
        policy TEXT NOT NULL, at INTEGER NOT NULL DEFAULT 0, stopped INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE TABLE IF NOT EXISTS contributor_job (
        obligation TEXT PRIMARY KEY, work TEXT NOT NULL UNIQUE, lane TEXT NOT NULL, preview TEXT
      ) STRICT;
      CREATE TABLE IF NOT EXISTS contributor_input (
        id TEXT PRIMARY KEY, obligation TEXT NOT NULL REFERENCES contributor_job(obligation), kind TEXT NOT NULL,
        network TEXT NOT NULL, at INTEGER NOT NULL, ambiguous INTEGER NOT NULL, data TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS contributor_input_latest ON contributor_input(obligation, kind, network, at DESC);
      CREATE TABLE IF NOT EXISTS contributor_preview (
        id TEXT PRIMARY KEY, obligation TEXT NOT NULL REFERENCES contributor_job(obligation), data TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS contributor_grant (
        id TEXT PRIMARY KEY, preview TEXT NOT NULL REFERENCES contributor_preview(id),
        issued_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS contributor_consent (
        preview TEXT NOT NULL REFERENCES contributor_preview(id), role TEXT NOT NULL, withdrawn INTEGER NOT NULL,
        PRIMARY KEY(preview, role)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS contributor_attempt (
        id TEXT PRIMARY KEY, obligation TEXT NOT NULL REFERENCES contributor_job(obligation),
        preview TEXT NOT NULL UNIQUE REFERENCES contributor_preview(id), grant_id TEXT NOT NULL UNIQUE REFERENCES contributor_grant(id),
        state TEXT NOT NULL, reserved_at INTEGER NOT NULL, started_at INTEGER, latest TEXT, latest_at INTEGER,
        applied TEXT, outcome_conflict INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS contributor_one_attempt ON contributor_attempt(obligation) WHERE state <> 'cancelled';
      CREATE TABLE IF NOT EXISTS contributor_observed_outcome (
        id TEXT PRIMARY KEY, attempt TEXT NOT NULL REFERENCES contributor_attempt(id), data TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS contributor_receipt (
        receipt TEXT PRIMARY KEY, attempt TEXT NOT NULL REFERENCES contributor_attempt(id)
      ) STRICT;`);
      sql('INSERT OR IGNORE INTO contributor_book (singleton, id, location, policy) VALUES (1, ?, ?, ?)')
        .run(randomUUID(), location, policyBytes);
      const stored = sql('SELECT * FROM contributor_book WHERE singleton = 1').get();
      requireThat(stored.location === location && stored.policy === policyBytes, 'Journal does not match the pinned contributor scope or path.');
      return stored.id;
    });
  } catch (error) {
    db.close();
    throw error;
  }

  const state = sql('SELECT at, stopped FROM contributor_book WHERE singleton = 1');
  const job = sql('SELECT * FROM contributor_job WHERE obligation = ?');
  const previewFor = sql('SELECT obligation, data FROM contributor_preview WHERE id = ?');
  const grantFor = sql('SELECT preview, issued_at, expires_at FROM contributor_grant WHERE id = ?');
  const attemptFor = sql('SELECT * FROM contributor_attempt WHERE id = ?');
  const activeFor = sql("SELECT * FROM contributor_attempt WHERE obligation = ? AND state <> 'cancelled'");
  const consentFor = sql('SELECT withdrawn FROM contributor_consent WHERE preview = ? AND role = ?');
  const outcomeFor = sql('SELECT data FROM contributor_observed_outcome WHERE id = ?');
  const latestInput = sql(`SELECT id, at, ambiguous, data FROM contributor_input
    WHERE obligation = ? AND kind = ? AND network = ? ORDER BY at DESC, rowid DESC LIMIT 1`);
  const consentingRoles = ['participant', 'payee', 'fee-payer', 'signer'];
  let closed = false;

  function role(actor, ...allowed) {
    const current = roleOf.get(actor);
    requireThat(!closed && allowed.includes(current), 'Contributor role required.');
    return current;
  }

  function run(action) {
    const result = transaction(() => {
      const { at, stopped } = state.get();
      const now = clock();
      requireThat(time(now) && now >= at, 'Contributor clock cannot go backwards.');
      sql('UPDATE contributor_book SET at = ? WHERE singleton = 1').run(now);
      db.exec('SAVEPOINT contributor_action');
      try {
        return { value: action(now, stopped) };
      } catch (error) {
        db.exec('ROLLBACK TO contributor_action');
        return { error };
      } finally {
        db.exec('RELEASE contributor_action');
      }
    });
    if (result.error) throw result.error;
    return result.value;
  }

  function inScope(value) {
    requireThat(scopeKeys.every(key => value[key] === scope[key]), 'Evidence or approval is outside this contributor scope.');
  }

  function observation(value, fields, now, age) {
    requireThat(exact(value, [...observationKeys, ...fields]) && id(value.obligation) && time(value.at) && time(value.expiresAt) &&
      value.at <= now && value.expiresAt > now && value.expiresAt <= fixtureEndsAt && value.expiresAt - value.at <= age,
    'Fresh, exact offline evidence is required.');
    inScope(value);
  }

  function appendInput(kind, network, value) {
    const last = latestInput.get(value.obligation, kind, network);
    requireThat(!last || value.at >= last.at, 'Observation is older than current evidence.');
    const data = encode(value);
    if (last?.at === value.at && last.data === data) return last.id;
    const ambiguous = last?.at === value.at;
    const input = digest([journal, kind, network, data]);
    sql(`INSERT OR IGNORE INTO contributor_input VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(input, value.obligation, kind, network, value.at, Number(ambiguous), data);
    return input;
  }

  function recordEntitlement(actor, value) {
    role(actor, 'entitlement-observer');
    return run(now => {
      observation(value, ['participant', 'work', 'lane', 'sharedAmount', 'eligible'], now, 15 * minute);
      requireThat(value.participant === participant && fixtureId(value.work) && typeof value.eligible === 'boolean' &&
        routeFor(value.lane) && value.sharedAmount === routes[value.lane].sharedUnit,
      'Entitlement must name the participant, independently earned work and exact approved fixture asset and amount.');
      const previous = job.get(value.obligation);
      if (previous) {
        requireThat(previous.work === value.work && previous.lane === value.lane, 'An obligation cannot change earned work or asset.');
      } else {
        requireThat(!sql('SELECT 1 FROM contributor_job WHERE work = ?').get(value.work), 'Earned work already has an obligation.');
        sql('INSERT INTO contributor_job (obligation, work, lane) VALUES (?, ?, ?)').run(value.obligation, value.work, value.lane);
      }
      return appendInput('entitlement', '', value);
    });
  }

  function recordPayee(actor, value) {
    role(actor, 'payee-observer');
    return run(now => {
      observation(value, ['payee', 'destination', 'eligible'], now, 15 * minute);
      requireThat(job.get(value.obligation) && value.payee === payee && typeof value.eligible === 'boolean',
        'Payee evidence must match the named payee and obligation.');
      checkDestination(value.destination);
      return appendInput('payee', value.destination.network, value);
    });
  }

  function recordQuote(actor, value) {
    role(actor, 'quote-observer');
    const { input, overCap } = run(now => {
      observation(value, ['lane', 'destination', 'source', 'fees'], now, minute);
      requireThat(job.get(value.obligation)?.lane === value.lane && fixtureId(value.source), 'Quote must match the earned fixture asset and name a synthetic payer.');
      checkDestination(value.destination);
      const [source, target] = endpoints(value.lane, value.destination.network);
      requireThat(target.asset === value.destination.asset && value.source !== value.destination.account, 'Quote cannot substitute the asset or payer.');
      const { overCap } = readFees(value.lane, source, target, value.fees);
      return { input: appendInput('quote', value.destination.network, value), overCap };
    });
    // Commit adverse evidence before refusing it; older terms must not become current again.
    requireThat(!overCap, 'Quoted fee exceeds the fixture action cap.');
    return input;
  }

  function fresh(obligation, kind, network, now) {
    const entry = latestInput.get(obligation, kind, network);
    requireThat(entry && !entry.ambiguous, `Missing or conflicting ${kind} evidence.`);
    const value = JSON.parse(entry.data);
    requireThat(now < value.expiresAt, `Expired ${kind} evidence.`);
    return { id: entry.id, value };
  }

  function preview(actor, obligation, destination) {
    role(actor, 'participant');
    checkDestination(destination);
    requireThat(id(obligation), 'A recorded obligation is required.');
    return run((now, stopped) => {
      requireThat(!stopped && now < fixtureEndsAt, 'Contributor fixture is stopped or expired.');
      requireThat(!activeFor.get(obligation), 'Obligation already has an attempt.');
      const earned = fresh(obligation, 'entitlement', '', now);
      const beneficiary = fresh(obligation, 'payee', destination.network, now);
      requireThat(earned.value.eligible && beneficiary.value.eligible && same(beneficiary.value.destination, destination),
        'Chosen destination is not independently verified for this eligible payee and obligation.');
      const quote = fresh(obligation, 'quote', destination.network, now);
      requireThat(same(quote.value.destination, destination), 'Quote does not match the chosen destination.');
      const { lane, work, sharedAmount } = earned.value;
      const [source, target] = endpoints(lane, destination.network);
      const { fees, overCap } = readFees(lane, source, target, quote.value.fees);
      requireThat(!overCap, 'Quoted fee exceeds the fixture action cap.');
      const terms = { ...scope, mode, obligation, participant, payee, work, lane, sharedAmount,
        source: { network: source.network, epoch: source.epoch, asset: source.asset, account: quote.value.source },
        destination: canonical(destination), sourceAmount: source.unit, amount: target.unit, fees,
        inputs: { entitlement: earned.id, payee: beneficiary.id, quote: quote.id },
        expiresAt: Math.min(earned.value.expiresAt, beneficiary.value.expiresAt, quote.value.expiresAt) };
      const selection = job.get(obligation).preview;
      const current = selection && knownPreview(selection);
      if (current && same(current, { ...terms, id: selection, delivery })) return current;
      const value = { ...terms, id: digest([journal, selection, terms]), delivery };
      sql('INSERT INTO contributor_preview VALUES (?, ?, ?)').run(value.id, obligation, JSON.stringify(value));
      sql('UPDATE contributor_job SET preview = ? WHERE obligation = ?').run(value.id, obligation);
      return value;
    });
  }

  function knownPreview(previewId) {
    requireThat(id(previewId), 'Invalid preview ID.');
    const row = previewFor.get(previewId);
    requireThat(row, 'Unknown contributor preview.');
    return JSON.parse(row.data);
  }

  function currentPreview(previewId, now, stopped) {
    const p = knownPreview(previewId);
    requireThat(!stopped && now < fixtureEndsAt && now < p.expiresAt, 'Contributor fixture or preview is stopped or expired.');
    requireThat(job.get(p.obligation).preview === previewId, 'Consent and approval must name the current preview.');
    for (const kind of Object.keys(p.inputs)) {
      requireThat(fresh(p.obligation, kind, kind === 'entitlement' ? '' : p.destination.network, now).id === p.inputs[kind],
        'Contributor evidence was superseded; obtain a new preview.');
    }
    return p;
  }

  function approve(actor, value) {
    role(actor, 'owner');
    return run((now, stopped) => {
      requireThat(exact(value, [...scopeKeys, 'id', 'preview', 'issuedAt', 'expiresAt']) && id(value.id) &&
        time(value.issuedAt) && value.issuedAt <= now && time(value.expiresAt) && value.expiresAt > now &&
        value.expiresAt - value.issuedAt <= 15 * minute, 'Exact time-bounded offline approval required.');
      inScope(value);
      const p = currentPreview(value.preview, now, stopped);
      requireThat(value.expiresAt <= p.expiresAt && !grantFor.get(value.id), 'Grant already used or outlasts the preview.');
      sql('INSERT INTO contributor_grant VALUES (?, ?, ?, ?)').run(value.id, p.id, value.issuedAt, value.expiresAt);
      return value.id;
    });
  }

  function consent(actor, previewId) {
    const who = role(actor, ...consentingRoles);
    return run((now, stopped) => {
      currentPreview(previewId, now, stopped);
      requireThat(!consentFor.get(previewId, who)?.withdrawn, 'Consent was withdrawn for this preview.');
      sql('INSERT OR IGNORE INTO contributor_consent VALUES (?, ?, 0)').run(previewId, who);
    });
  }

  function withdraw(actor, previewId) {
    const who = role(actor, ...consentingRoles);
    return run(() => {
      const p = knownPreview(previewId);
      const attempt = activeFor.get(p.obligation);
      requireThat(attempt?.preview !== previewId || attempt.state === 'reserved', 'Consent cannot undo a started fixture attempt.');
      sql(`INSERT INTO contributor_consent VALUES (?, ?, 1)
        ON CONFLICT(preview, role) DO UPDATE SET withdrawn = 1`).run(previewId, who);
    });
  }

  function authorized(previewId, grantId, now, stopped) {
    const p = currentPreview(previewId, now, stopped);
    const grant = grantFor.get(grantId);
    requireThat(grant?.preview === previewId && now < grant.expires_at, 'Matching unexpired contributor grant required.');
    for (const who of consentingRoles) {
      requireThat(consentFor.get(previewId, who)?.withdrawn === 0, `Missing or withdrawn ${who} consent.`);
    }
    return p;
  }

  function exposure(p) {
    const fees = new Map(networks.map(network => [network, 0n]));
    const addFees = (actions, actual) => {
      for (const fee of actions) fees.set(fee.network, fees.get(fee.network) + units(actual ? actual[fee.kind] : fee.max));
    };
    addFees(p.fees);
    let principal = units(p.sharedAmount);
    for (const row of sql(`SELECT a.state, p.data AS preview, o.data AS outcome FROM contributor_attempt a
      JOIN contributor_preview p ON p.id = a.preview LEFT JOIN contributor_observed_outcome o ON o.id = a.applied
      WHERE a.state <> 'cancelled'`).iterate()) {
      const previous = JSON.parse(row.preview);
      if (previous.lane === p.lane && row.state !== 'fixture-not-applied') principal += units(previous.sharedAmount);
      const actual = ['fixture-received', 'fixture-not-applied'].includes(row.state) ? JSON.parse(row.outcome).fees : null;
      addFees(previous.fees, actual);
    }
    requireThat(networks.every(network => fees.get(network) <= feeCaps.get(network)), 'Aggregate offline fee cap exceeded.');
    requireThat(principal <= 2n * units(routes[p.lane].sharedUnit), 'Aggregate offline principal cap exceeded.');
  }

  function view(attempt) {
    return { mode, obligation: attempt.obligation, attempt: attempt.id, preview: attempt.preview, grant: attempt.grant_id,
      state: attempt.state, reservedAt: attempt.reserved_at, startedAt: attempt.started_at,
      observation: attempt.applied, delivery };
  }

  function reserve(actor, previewId, grantId) {
    role(actor, 'operator');
    requireThat(id(grantId), 'Invalid contributor grant ID.');
    return run((now, stopped) => {
      const p = authorized(previewId, grantId, now, stopped);
      requireThat(!activeFor.get(p.obligation) && !sql('SELECT 1 FROM contributor_attempt WHERE preview = ? OR grant_id = ?')
        .get(previewId, grantId), 'Contributor obligation, preview or grant already used.');
      exposure(p);
      const attempt = `fixture-attempt-${randomUUID()}`;
      sql(`INSERT INTO contributor_attempt (id, obligation, preview, grant_id, reserved_at, state)
        VALUES (?, ?, ?, ?, ?, 'reserved')`).run(attempt, p.obligation, previewId, grantId, now);
      return view(attemptFor.get(attempt));
    });
  }

  function reserved(attemptId) {
    requireThat(id(attemptId), 'Invalid contributor attempt ID.');
    const attempt = attemptFor.get(attemptId);
    requireThat(attempt?.state === 'reserved', 'Only a reserved and never-started fixture attempt can be changed.');
    return attempt;
  }

  function begin(actor, attemptId) {
    role(actor, 'operator');
    return run((now, stopped) => {
      const attempt = reserved(attemptId);
      authorized(attempt.preview, attempt.grant_id, now, stopped);
      // Record a local interruption before accepting any outcome. There is no executor or dispatch.
      sql("UPDATE contributor_attempt SET state = 'interrupted', started_at = ? WHERE id = ?").run(now, attemptId);
      return view(attemptFor.get(attemptId));
    });
  }

  function cancel(actor, attemptId) {
    role(actor, 'operator');
    return run(() => {
      reserved(attemptId);
      sql("UPDATE contributor_attempt SET state = 'cancelled' WHERE id = ?").run(attemptId);
      return view(attemptFor.get(attemptId));
    });
  }

  function unresolved(attemptId) {
    requireThat(id(attemptId), 'Invalid contributor attempt ID.');
    const attempt = attemptFor.get(attemptId);
    requireThat(attempt && ['interrupted', 'pending'].includes(attempt.state), 'Only unresolved fixture attempts can be reconciled.');
    return attempt;
  }

  function recordOutcome(actor, value) {
    role(actor, 'settlement-observer');
    return run(now => {
      const common = [...scopeKeys, 'attempt', 'outcome', 'at'];
      const final = value?.outcome === 'received' || value?.outcome === 'not-applied';
      requireThat(final ? exact(value, [...common, 'preview', 'source', 'destination', 'sourceBefore', 'sourceAfter', 'before', 'after',
        'final', 'spendable', 'receipt', 'fees']) : exact(value, common) && value.outcome === 'pending',
      'Supply a structured pending or final offline observation.');
      inScope(value);
      const attempt = unresolved(value.attempt);
      requireThat(time(value.at) && value.at >= attempt.started_at && value.at <= now, 'Observation must follow the original fixture attempt.');
      const data = encode(value);
      const observationId = digest([journal, data]);
      if (attempt.latest === observationId) return observationId;
      const previousData = attempt.latest && outcomeFor.get(attempt.latest).data;
      const previous = previousData && JSON.parse(previousData);
      requireThat(!previous || value.at >= attempt.latest_at, 'Outcome is older than the latest observation.');
      if (final && previous?.outcome === value.outcome && encode({ ...value, at: previous.at }) === previousData) {
        sql('UPDATE contributor_attempt SET latest_at = ? WHERE id = ?').run(value.at, value.attempt);
        return attempt.latest;
      }
      if (final) {
        const p = knownPreview(attempt.preview);
        requireThat(value.preview === p.id && same(value.source, p.source), 'Observed attempt or source does not match the approved preview.');
        requireThat(same(value.destination, p.destination), 'Observed destination does not match the approved preview.');
        const received = value.outcome === 'received';
        requireThat(value.final === true && value.spendable === received && fixtureId(value.receipt) &&
          units(value.sourceBefore) - units(value.sourceAfter) === (received ? units(p.sourceAmount) : 0n) &&
          units(value.after) - units(value.before) === (received ? units(p.amount) : 0n),
        'Exact final debit and spendable credit (or no effect) must be independently observed.');
        requireThat(exact(value.fees, p.fees.map(fee => fee.kind)) &&
          p.fees.every(fee => units(value.fees[fee.kind]) <= units(fee.max)), 'Observed fee is missing or exceeds the preview.');
        const used = sql('SELECT attempt FROM contributor_receipt WHERE receipt = ?').get(value.receipt);
        requireThat(!used || used.attempt === value.attempt, 'Fixture receipt was already used.');
        if (!used) sql('INSERT INTO contributor_receipt VALUES (?, ?)').run(value.receipt, value.attempt);
      }
      const conflict = previous && (previous.outcome !== 'pending' || value.at === attempt.latest_at);
      sql('INSERT OR IGNORE INTO contributor_observed_outcome VALUES (?, ?, ?)').run(observationId, value.attempt, data);
      sql(`UPDATE contributor_attempt SET latest = ?, latest_at = ?, outcome_conflict = MAX(outcome_conflict, ?) WHERE id = ?`)
        .run(observationId, value.at, Number(!!conflict), value.attempt);
      return observationId;
    });
  }

  function reconcile(actor, attemptId, observationId) {
    role(actor, 'operator');
    return run(() => {
      const attempt = unresolved(attemptId);
      requireThat(!attempt.outcome_conflict, 'Conflicting outcome evidence holds this obligation.');
      requireThat(id(observationId) && attempt.latest === observationId && attempt.applied !== observationId,
        'Use the latest unapplied independent outcome for this attempt.');
      const evidence = JSON.parse(outcomeFor.get(observationId).data);
      const phase = evidence.outcome === 'pending' ? 'pending' : `fixture-${evidence.outcome}`;
      sql('UPDATE contributor_attempt SET state = ?, applied = ? WHERE id = ?').run(phase, observationId, attemptId);
      return view(attemptFor.get(attemptId));
    });
  }

  function inspect(actor, obligation) {
    role(actor, 'auditor', 'operator', 'owner', ...consentingRoles);
    requireThat(id(obligation), 'A recorded obligation is required.');
    const row = sql(`SELECT p.data, a.* FROM contributor_job j LEFT JOIN contributor_preview p ON p.id = j.preview
      LEFT JOIN contributor_attempt a ON a.preview = p.id WHERE j.obligation = ?`).get(obligation);
    requireThat(row, 'Unknown contributor obligation.');
    const snapshot = row.data ? JSON.parse(row.data) : null;
    const attempts = row.id ? view(row) : { mode, obligation, state: snapshot ? 'previewed' : 'unplanned', delivery };
    const grant = row.grant_id && grantFor.get(row.grant_id);
    return { ...attempts, terms: snapshot, approval: grant ? { id: row.grant_id, issuedAt: grant.issued_at, expiresAt: grant.expires_at } : null,
      latestObservation: row.latest ? { id: row.latest, evidence: JSON.parse(outcomeFor.get(row.latest).data),
        checkedAt: row.latest_at, conflicting: !!row.outcome_conflict } : null,
      outcome: row.applied ? JSON.parse(outcomeFor.get(row.applied).data) : null };
  }

  function stop(actor) {
    role(actor, 'owner', 'creator', 'operator');
    run(() => sql('UPDATE contributor_book SET stopped = 1 WHERE singleton = 1').run());
  }

  return Object.freeze({ recordEntitlement, recordPayee, recordQuote, preview, approve, consent, withdraw,
    reserve, begin, cancel, recordOutcome, reconcile, inspect, stop, close() { closed = true; db.close(); } });
}
