import { isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { routeDigest } from './index.mjs';
import { isHash, uint } from '../../tools/stellar/routes-v2.mjs';

export const ROUTE_DISPATCH_VERSION = 'bagle/sponsor-routes/dispatch/v1';
const roles = ['owner', 'creator', 'operator', 'signer', 'feePayer', 'auditor'];
const dimensions = ['assetStroops', 'feeStroops', 'usdMicros'];
const exact = (value, keys) => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const token = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(value);
const fixture = value => typeof value === 'string' && value.startsWith('fixture:') && token(value.slice(8));
const time = value => Number.isSafeInteger(value) && value > 0;
const releaseId = value => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);
const costs = value => exact(value, dimensions) && dimensions.every(key => uint(value[key], 127));

function requireDispatch(condition, reason) {
  if (!condition) throw new Error(`Offline W dispatch: ${reason}`);
}

function checked(value, digest) {
  const encoded = JSON.stringify(value);
  requireDispatch(typeof encoded === 'string' && isHash(digest), 'missing exact approval');
  const decoded = JSON.parse(encoded);
  requireDispatch(routeDigest(decoded) === digest, 'approval bytes changed');
  return { encoded, decoded };
}

function actionValid(action, policy) {
  return exact(action, ['obligation', 'operation', 'routeId', 'sponsorId', 'account', 'feeAccount', 'recipient', 'adapterId', 'costs']) &&
    ((action.operation === 'deposit' && isHash(action.obligation)) ||
      (action.operation === 'release' && releaseId(action.obligation))) && uint(action.routeId, 64) &&
    fixture(action.sponsorId) && fixture(action.account) && fixture(action.feeAccount) && fixture(action.recipient) &&
    action.account !== action.feeAccount && action.account !== action.recipient && action.feeAccount !== action.recipient &&
    policy.adapters.includes(action.adapterId) && costs(action.costs) && action.costs.assetStroops !== '0';
}

/** One authoritative absolute SQLite path for offline dispatch; clock is trusted host time in milliseconds. */
export function openSponsorRouteDispatch({ path, policy: terms, policyDigest, adapterId }, principals, clock = Date.now) {
  const { decoded: policy } = checked(terms, policyDigest);
  requireDispatch(isAbsolute(path) && exact(policy, ['version', 'source', 'exercise', 'network', 'projectId', 'poolId', 'epochId',
    'asset', 'adapters', 'ceilings']) && policy.version === ROUTE_DISPATCH_VERSION && policy.source === 'synthetic-offline' &&
    policy.exercise === 'w-routing' && policy.network === 'offline' &&
    ['projectId', 'poolId', 'epochId'].every(key => fixture(policy[key])) && policy.asset === 'fixture:native-sac' && costs(policy.ceilings) &&
    Array.isArray(policy.adapters) && policy.adapters.every(token) && new Set(policy.adapters).size === policy.adapters.length &&
    policy.adapters.includes(adapterId), 'invalid offline dispatch policy or adapter');
  requireDispatch(typeof clock === 'function', 'trusted fixture clock required');
  requireDispatch(exact(principals, [...roles, 'sponsors']) && principals.sponsors instanceof Map &&
    principals.sponsors.size > 0 && [...principals.sponsors.keys()].every(fixture), 'separate trusted host principals required');
  const actors = { ...principals, sponsors: new Map(principals.sponsors) };
  const identities = [...roles.map(role => actors[role]), ...actors.sponsors.values()];
  requireDispatch(identities.every(actor => actor !== null && typeof actor === 'object') &&
    new Set(identities).size === identities.length, 'separate trusted host principals required');

  const db = new DatabaseSync(path);
  const sql = statement => db.prepare(statement);
  function wallTime() {
    const now = clock();
    requireDispatch(time(now), 'invalid fixture clock');
    return now;
  }
  function atomic(run) {
    db.exec('BEGIN IMMEDIATE');
    try {
      // Persist the time floor even when a request is denied, so expiry is not rewound on restart.
      const { now } = sql('UPDATE w_dispatch_policy SET seen_at = max(seen_at, ?) RETURNING seen_at AS now').get(wallTime());
      db.exec('SAVEPOINT request');
      let result, denied;
      try { result = run(now); }
      catch (error) {
        db.exec('ROLLBACK TO request');
        denied = error;
      }
      db.exec('COMMIT');
      if (denied) throw denied;
      return result;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  }

  try {
    db.exec(`
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS w_dispatch_policy (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1), digest TEXT NOT NULL,
        stopped INTEGER NOT NULL DEFAULT 0, seen_at INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE TABLE IF NOT EXISTS w_dispatch_stopped_sponsor (sponsor TEXT PRIMARY KEY) STRICT;
      CREATE TABLE IF NOT EXISTS w_dispatch_grant (
        digest TEXT PRIMARY KEY, id TEXT NOT NULL UNIQUE, approved TEXT NOT NULL, used INTEGER NOT NULL DEFAULT 0,
        revoked INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE TABLE IF NOT EXISTS w_dispatch_consent (
        binding TEXT NOT NULL, role TEXT NOT NULL, PRIMARY KEY (binding, role)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS w_dispatch_claim (
        obligation TEXT PRIMARY KEY, dispatch_id TEXT NOT NULL UNIQUE, grant_digest TEXT NOT NULL,
        sponsor TEXT NOT NULL, expires_at INTEGER NOT NULL, phase TEXT NOT NULL,
        asset TEXT NOT NULL, fee TEXT NOT NULL, usd TEXT NOT NULL, evidence TEXT UNIQUE,
        FOREIGN KEY (grant_digest) REFERENCES w_dispatch_grant(digest)
      ) STRICT;
    `);
    sql('INSERT OR IGNORE INTO w_dispatch_policy (singleton, digest) VALUES (1, ?)').run(policyDigest);
    requireDispatch(sql('SELECT digest FROM w_dispatch_policy').get().digest === policyDigest, 'registry belongs to a different policy');
  } catch (error) {
    db.close();
    throw error;
  }

  const authorize = (actor, ...allowed) => requireDispatch(allowed.some(role => actor === actors[role]), 'wrong principal');
  const grantRow = digest => sql('SELECT approved, used, revoked FROM w_dispatch_grant WHERE digest = ?').get(digest);
  const claimRow = obligation => sql('SELECT * FROM w_dispatch_claim WHERE obligation = ?').get(obligation);
  const attestations = new WeakMap();

  function active(now, grant, action) {
    requireDispatch(now >= grant.issuedAt && now < grant.expiresAt, 'approval is not current');
    requireDispatch(!sql('SELECT stopped FROM w_dispatch_policy').get().stopped &&
      !sql('SELECT 1 FROM w_dispatch_stopped_sponsor WHERE sponsor = ?').get(action.sponsorId), 'fixture or sponsor stopped');
  }

  function requestFor(request, now) {
    requireDispatch(exact(request, ['grantDigest', 'revision', 'executableHash', 'parameterHash', 'action']) &&
      isHash(request.grantDigest), 'missing exact dispatch request');
    const row = grantRow(request.grantDigest);
    requireDispatch(row && !row.revoked, 'no current owner approval for this fixture');
    const grant = JSON.parse(row.approved);
    requireDispatch(request.revision === grant.revision && request.executableHash === grant.executableHash &&
      request.parameterHash === grant.parameterHash, 'reviewed candidate has changed');
    const action = grant.actions.find(action => action.obligation === request.action?.obligation);
    requireDispatch(action && action.adapterId === adapterId && routeDigest(request.action) === routeDigest(action),
      'dispatch request does not match its reviewed adapter, account, recipient or obligation');
    active(now, grant, action);
    const binding = routeDigest([ROUTE_DISPATCH_VERSION, policyDigest, request.grantDigest, action]);
    return { row, grant, action, binding };
  }

  function withinLimits(now, extra) {
    const total = dimensions.map(key => extra ? BigInt(extra[key]) : 0n);
    const outstanding = sql(`SELECT asset, fee, usd FROM w_dispatch_claim WHERE
      (phase = 'reserved' AND expires_at > ?) OR phase IN ('unknown', 'confirmed', 'not-applied')`);
    for (const { asset, fee, usd } of outstanding.iterate(now)) {
      total[0] += BigInt(asset);
      total[1] += BigInt(fee);
      total[2] += BigInt(usd);
    }
    requireDispatch(dimensions.every((key, i) => total[i] <= BigInt(policy.ceilings[key])), 'aggregate asset, fee or USD limit exceeded');
  }

  function status(row) {
    return { obligation: row.obligation, dispatchId: row.dispatch_id, grantDigest: row.grant_digest, phase: row.phase,
      costs: { assetStroops: row.asset, feeStroops: row.fee, usdMicros: row.usd }, evidenceDigest: row.evidence };
  }

  function recoveryStatus(row, now) {
    if (!row) return null;
    return status(row.phase === 'reserved' && row.expires_at <= now ? { ...row, phase: 'expired' } : row);
  }

  function close() { db.close(); }
  return Object.freeze({
    approve(actor, { grant: terms, approvedDigest }) {
      authorize(actor, 'owner');
      const { encoded, decoded: grant } = checked(terms, approvedDigest);
      const keys = ['version', 'policyDigest', 'grantId', 'ownerDecision', 'issuedAt', 'expiresAt', 'revision',
        'executableHash', 'parameterHash', 'actions'];
      const explicitRuns = grant !== null && Object.hasOwn(grant, 'runCount');
      if (explicitRuns) keys.push('runCount');
      const runCount = explicitRuns ? grant.runCount : 1;
      requireDispatch(exact(grant, keys) && grant.version === ROUTE_DISPATCH_VERSION && grant.policyDigest === policyDigest &&
        token(grant.grantId) && fixture(grant.ownerDecision) && time(grant.issuedAt) && time(grant.expiresAt) &&
        grant.issuedAt < grant.expiresAt && token(grant.revision) && isHash(grant.executableHash) && isHash(grant.parameterHash) &&
        Array.isArray(grant.actions) && grant.actions.every(action => actionValid(action, policy) && actors.sponsors.has(action.sponsorId)) &&
        time(runCount) && runCount <= grant.actions.length && new Set(grant.actions.map(action => action.obligation)).size === grant.actions.length,
      'invalid fixture grant');
      return atomic(now => {
        requireDispatch(now >= grant.issuedAt && now < grant.expiresAt, 'approval is not current');
        requireDispatch(sql('INSERT OR IGNORE INTO w_dispatch_grant (digest, id, approved) VALUES (?, ?, ?)')
          .run(approvedDigest, grant.grantId, encoded).changes === 1, 'grant identity or bytes already registered');
        return approvedDigest;
      });
    },
    revoke(actor, approvedDigest) {
      authorize(actor, 'owner');
      atomic(() => {
        requireDispatch(sql('UPDATE w_dispatch_grant SET revoked = 1 WHERE digest = ?').run(approvedDigest).changes === 1,
          'no owner approval for this fixture');
        sql("UPDATE w_dispatch_claim SET phase = 'revoked' WHERE grant_digest = ? AND phase = 'reserved'").run(approvedDigest);
      });
    },
    consent(actor, request) {
      requireDispatch(actor === actors.signer || actor === actors.feePayer ||
        [...actors.sponsors.values()].includes(actor), 'wrong consent principal');
      return atomic(now => {
        const { action, binding } = requestFor(request, now);
        const role = actor === actors.sponsors.get(action.sponsorId) ? 'sponsor' : actor === actors.signer ? 'signer' :
          actor === actors.feePayer ? 'feePayer' : null;
        requireDispatch(role !== null, 'wrong consent principal');
        requireDispatch(sql('INSERT OR IGNORE INTO w_dispatch_consent VALUES (?, ?)').run(binding, role).changes === 1, 'consent replay');
        return binding;
      });
    },
    reserve(actor, request) {
      authorize(actor, 'operator');
      return atomic(now => {
        const { action, binding, grant, row } = requestFor(request, now);
        requireDispatch(!claimRow(action.obligation), 'obligation already claimed');
        requireDispatch(row.used < (grant.runCount ?? 1), 'grant run count exhausted');
        requireDispatch(sql('SELECT count(*) AS count FROM w_dispatch_consent WHERE binding = ?').get(binding).count === 3,
          'separate exact sponsor, signer and fee payer consent required');
        withinLimits(now, action.costs);
        const { assetStroops, feeStroops, usdMicros } = action.costs;
        sql(`INSERT INTO w_dispatch_claim (obligation, dispatch_id, grant_digest, sponsor, expires_at, phase, asset, fee, usd)
          VALUES (?, ?, ?, ?, ?, 'reserved', ?, ?, ?)`).run(action.obligation, binding, request.grantDigest, action.sponsorId,
          grant.expiresAt, assetStroops, feeStroops, usdMicros);
        sql('UPDATE w_dispatch_grant SET used = used + 1 WHERE digest = ?').run(request.grantDigest);
        return status(claimRow(action.obligation));
      });
    },
    dispatch(actor, request) {
      authorize(actor, 'operator');
      return atomic(now => {
        const { action, binding } = requestFor(request, now);
        const row = claimRow(action.obligation);
        requireDispatch(row?.phase === 'reserved' && row.dispatch_id === binding, 'no matching reservation or replay');
        withinLimits(now);
        // This commit is the simulated send, not permission to send a real transaction. A lost reply stays unknown.
        sql("UPDATE w_dispatch_claim SET phase = 'unknown' WHERE obligation = ?").run(action.obligation);
        return status({ ...row, phase: 'unknown' });
      });
    },
    stop(actor) {
      const sponsor = [...actors.sponsors].find(([, identity]) => identity === actor)?.[0];
      // All actions in this fixture require the one fee payer's consent.
      if (!sponsor) authorize(actor, 'owner', 'creator', 'operator', 'feePayer');
      atomic(() => {
        if (sponsor) {
          sql('INSERT OR IGNORE INTO w_dispatch_stopped_sponsor VALUES (?)').run(sponsor);
          sql("UPDATE w_dispatch_claim SET phase = 'stopped' WHERE sponsor = ? AND phase = 'reserved'").run(sponsor);
        } else {
          sql('UPDATE w_dispatch_policy SET stopped = 1').run();
          sql("UPDATE w_dispatch_claim SET phase = 'stopped' WHERE phase = 'reserved'").run();
        }
      });
    },
    attest(actor, report) {
      authorize(actor, 'auditor');
      const observation = JSON.parse(JSON.stringify(report ?? null));
      requireDispatch(exact(observation, ['obligation', 'dispatchId', 'outcome', 'evidenceDigest', 'actual']) &&
        (isHash(observation.obligation) || releaseId(observation.obligation)) &&
        isHash(observation.dispatchId) && isHash(observation.evidenceDigest) && ['confirmed', 'not-applied'].includes(observation.outcome) &&
        costs(observation.actual), 'exact independent observation required');
      const attestation = Object.freeze({});
      attestations.set(attestation, observation);
      return attestation;
    },
    reconcile(actor, attestation) {
      authorize(actor, 'operator');
      const observation = attestations.get(attestation);
      requireDispatch(observation, 'exact independent attestation required on this handle');
      return atomic(() => {
        const row = claimRow(observation.obligation);
        requireDispatch(row?.phase === 'unknown' && row.dispatch_id === observation.dispatchId &&
          !sql('SELECT 1 FROM w_dispatch_claim WHERE evidence = ?').get(observation.evidenceDigest),
        'observation does not match one unknown dispatch or is reused');
        const { assetStroops, feeStroops, usdMicros } = observation.actual;
        requireDispatch(assetStroops === (observation.outcome === 'confirmed' ? row.asset : '0') &&
          BigInt(feeStroops) <= BigInt(row.fee) && BigInt(usdMicros) <= BigInt(row.usd), 'observation exceeds the reviewed exposure');
        sql('UPDATE w_dispatch_claim SET phase = ?, asset = ?, fee = ?, usd = ?, evidence = ? WHERE obligation = ?')
          .run(observation.outcome, assetStroops, feeStroops, usdMicros, observation.evidenceDigest, row.obligation);
        return status(claimRow(row.obligation));
      });
    },
    read(actor, obligation) {
      authorize(actor, 'operator', 'auditor');
      if (actor === actors.operator) return atomic(now => recoveryStatus(claimRow(obligation), now));
      const row = sql(`SELECT claim.*, max(policy.seen_at, ?) AS observed_at FROM w_dispatch_claim claim
        CROSS JOIN w_dispatch_policy policy WHERE claim.obligation = ?`).get(wallTime(), obligation);
      return recoveryStatus(row, row?.observed_at);
    },
    close,
    [Symbol.dispose]: close,
  });
}
