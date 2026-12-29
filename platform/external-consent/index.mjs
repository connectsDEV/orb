import { randomBytes } from 'node:crypto';
import { actionFor, digest, exact, EXERCISE, externalActionText, externalLinkText, id, isDigest,
  linkFor, OFFLINE_NETWORK_ID, policyFor, policyPin, requireCondition, SOURCE, time, verifyConsent } from './binding.mjs';
import { openStore } from './registry.mjs';

export { EXERCISE, externalActionText, externalLinkText, OFFLINE_NETWORK_ID, SOURCE } from './binding.mjs';
const roles = ['owner', 'creator', 'walletOwner', 'feePayer', 'operator', 'auditor'];

export function externalConsentPolicyDigest(registry, policy) {
  return policyPin(registry, policyFor(policy).terms);
}

export function openExternalConsentRegistry(path) {
  const store = openStore(path);
  return Object.freeze({ id: store.id, close: store.close,
    openPolicy(approval, principals, clock) {
      requireCondition(!store.closed, 'External consent registry is closed.');
      return openPolicy(store, approval, principals, clock);
    },
  });
}

function openPolicy(store, approval, principals, clock) {
  requireCondition(exact(approval, ['policy', 'approvedDigest']) && exact(principals, roles) &&
    roles.every(role => principals[role] !== null && typeof principals[role] === 'object') &&
    new Set(roles.map(role => principals[role])).size === roles.length && typeof clock === 'function',
    'Exact policy approval and distinct trusted host principals required.');
  const { terms, key } = policyFor(approval.policy);
  const project = terms.projectId;
  const scope = policyPin(store.id, terms);
  requireCondition(approval.approvedDigest === scope, 'External consent policy approval does not match.');
  const { db, transact } = store;
  const actors = { ...principals };

  const policyState = db.prepare('SELECT scope, at, stopped FROM external_consent_policy WHERE project = ?');
  transact(() => {
    db.prepare(`INSERT OR IGNORE INTO external_consent_policy (project, scope, account, fee_payer)
      VALUES (?, ?, ?, ?)`).run(project, scope, terms.account, terms.feePayer);
    const saved = policyState.get(project);
    requireCondition(saved, 'Account or fee payer already belongs to another external consent project.');
    requireCondition(saved.scope === scope, 'Project already belongs to a different external consent policy.');
  });

  const links = db.prepare(`SELECT id AS challenge, session, binding, expires_at, linked
    FROM external_consent_link WHERE project = ? AND id = ?`);
  const grants = db.prepare(`SELECT binding, link_id, expires_at, consent, fee, obligation
    FROM external_consent_grant WHERE project = ? AND id = ?`);
  const claims = db.prepare('SELECT receipt, dispatched_at, reconciled FROM external_consent_claim WHERE project = ? AND grant_id = ?');
  const exposure = db.prepare(`SELECT count(*) AS claimed, count(receipt) AS dispatched,
    count(CASE WHEN receipt IS NOT NULL AND reconciled = 0 THEN 1 END) AS unknown
    FROM external_consent_claim WHERE project = ?`);
  const pending = db.prepare(`SELECT 1 FROM external_consent_claim
    WHERE project = ? AND receipt IS NOT NULL AND reconciled = 0 LIMIT 1`);
  const checkpoint = db.prepare('UPDATE external_consent_policy SET at = ? WHERE project = ?');

  function allowed(actor, ...permitted) {
    requireCondition(!store.closed && permitted.some(role => actors[role] === actor), 'External consent role required.');
  }

  function current(run) {
    let denial;
    const result = transact(() => {
      const saved = policyState.get(project);
      // Read time after acquiring the writer lock, including at dispatch.
      const now = clock();
      requireCondition(time(now) && now >= saved.at, 'Invalid or rewound external consent clock.');
      checkpoint.run(now, project);
      db.exec('SAVEPOINT operation');
      try {
        requireCondition(!saved.stopped, 'External consent stopped.');
        requireCondition(now < terms.expiresAt, 'External consent policy expired.');
        const value = run(now);
        db.exec('RELEASE operation');
        return value;
      } catch (error) {
        db.exec('ROLLBACK TO operation; RELEASE operation');
        denial = error;
      }
    });
    // A denial must not erase the observation of a newer time.
    if (denial) throw denial;
    return result;
  }

  function requireLiveLink(linkId, now) {
    const row = links.get(project, linkId);
    requireCondition(row?.linked, 'An independently verified session link is required.');
    requireCondition(now < row.expires_at, 'Exact session link expired.');
    return row;
  }

  function requireLiveGrant(grantId, binding, now) {
    const row = grants.get(project, grantId);
    requireCondition(row?.binding === binding, 'No exact approved external consent grant.');
    requireCondition(now < row.expires_at, 'External action grant expired.');
    requireLiveLink(row.link_id, now);
    return row;
  }

  function challenge(actor, session, expiresAt) {
    allowed(actor, 'walletOwner');
    requireCondition(id(session) && time(expiresAt), 'Invalid local session or challenge expiry.');
    return current(now => {
      requireCondition(now < expiresAt && expiresAt <= terms.expiresAt, 'Invalid local challenge lifetime.');
      const nonce = randomBytes(32).toString('hex');
      const request = linkFor(terms, scope, session, nonce, now, expiresAt);
      db.prepare('INSERT INTO external_consent_link (project, id, session, binding, expires_at) VALUES (?, ?, ?, ?, ?)').run(
        project, nonce, session, digest(externalLinkText(request)), expiresAt);
      return request;
    });
  }

  function link(actor, request, signature) {
    allowed(actor, 'walletOwner');
    const text = externalLinkText(request);
    const { challenge: challengeId } = request;
    return current(now => {
      const row = links.get(project, challengeId);
      requireCondition(row?.binding === digest(text) && !row.linked, 'No exact unused session challenge.');
      requireCondition(now < row.expires_at, 'Session challenge expired.');
      verifyConsent(key, text, signature);
      db.prepare('UPDATE external_consent_link SET linked = 1 WHERE project = ? AND id = ?').run(project, challengeId);
      return challengeId;
    });
  }

  function issueGrant(actor, request) {
    allowed(actor, 'owner');
    requireCondition(exact(request, ['grantId', 'obligation', 'linkId', 'expiresAt']) && id(request.grantId) &&
      id(request.obligation) && isDigest(request.linkId) && time(request.expiresAt), 'Invalid local grant request.');
    const { grantId, obligation, linkId, expiresAt } = request;
    return current(now => {
      requireCondition(now < expiresAt && expiresAt <= terms.expiresAt, 'Invalid local grant lifetime.');
      const link = requireLiveLink(linkId, now);
      const intent = actionFor(terms, scope, link, grantId, obligation, now, expiresAt);
      const inserted = db.prepare(`INSERT OR IGNORE INTO external_consent_grant
        (project, id, obligation, binding, link_id, expires_at) VALUES (?, ?, ?, ?, ?, ?)`).run(project, intent.grantId,
        intent.obligation, digest(externalActionText(intent)), intent.linkId, intent.expiresAt);
      requireCondition(inserted.changes === 1, 'External consent grant identity already used.');
      return intent;
    });
  }

  function consent(actor, intent, signature) {
    allowed(actor, 'walletOwner');
    const text = externalActionText(intent);
    const binding = digest(text);
    const { grantId } = intent;
    return current(now => {
      const row = requireLiveGrant(grantId, binding, now);
      requireCondition(!row.consent, 'Action consent already recorded.');
      verifyConsent(key, text, signature);
      db.prepare('UPDATE external_consent_grant SET consent = 1 WHERE project = ? AND id = ?').run(project, grantId);
      return binding;
    });
  }

  function approveFee(actor, intent) {
    allowed(actor, 'feePayer');
    const binding = digest(externalActionText(intent));
    const { grantId } = intent;
    return current(now => {
      const row = requireLiveGrant(grantId, binding, now);
      requireCondition(!row.fee, 'Fee approval already recorded.');
      db.prepare('UPDATE external_consent_grant SET fee = 1 WHERE project = ? AND id = ?').run(project, grantId);
      return binding;
    });
  }

  function requireReconciledExposure() {
    requireCondition(!pending.get(project), 'Unknown exposure requires independent reconciliation.');
  }

  function reserve(actor, intent) {
    allowed(actor, 'operator');
    const binding = digest(externalActionText(intent));
    const { grantId } = intent;
    return current(now => {
      const row = requireLiveGrant(grantId, binding, now);
      requireCondition(row.consent && row.fee, 'Exact separate action consent and fee approval required.');
      requireCondition(!db.prepare('SELECT 1 FROM external_consent_claim WHERE project = ? AND obligation = ?').get(
        project, row.obligation), 'Obligation already claimed.');
      const { claimed } = exposure.get(project);
      requireCondition(claimed < terms.assetLimit, 'Cumulative synthetic asset limit reached.');
      requireCondition(claimed < terms.feeLimit, 'Cumulative synthetic fee limit reached.');
      requireReconciledExposure();
      db.prepare('INSERT INTO external_consent_claim (project, obligation, grant_id) VALUES (?, ?, ?)').run(
        project, row.obligation, grantId);
      return { grantId, binding, status: 'reserved' };
    });
  }

  function dispatch(actor, intent) {
    allowed(actor, 'operator');
    const binding = digest(externalActionText(intent));
    const { grantId } = intent;
    return current(now => {
      const grant = requireLiveGrant(grantId, binding, now);
      const claim = claims.get(project, grantId);
      requireCondition(claim && claim.receipt === null, 'No unused exact reservation to dispatch.');
      requireReconciledExposure();
      const receipt = digest(`bagle/local-external-consent/receipt/v1\n${binding}`);
      // The local effect and its unacknowledged receipt commit together, before the caller can see either.
      db.prepare('UPDATE external_consent_claim SET receipt = ?, dispatched_at = ? WHERE project = ? AND grant_id = ?').run(
        receipt, now, project, grantId);
      return resultFor(grantId, grant, receipt, now);
    });
  }

  function resultFor(grantId, grant, receipt, dispatchedAt) {
    return { source: SOURCE, networkId: OFFLINE_NETWORK_ID, exercise: EXERCISE, projectId: project, artifact: terms.artifact,
      grantId, obligation: grant.obligation, binding: grant.binding, receipt, dispatchedAt, account: terms.account,
      recipient: terms.recipient, asset: terms.asset, units: 1, feePayer: terms.feePayer, feeUnits: 1, usdCents: 0 };
  }

  function reconcile(actor, observer, grantId, receipt) {
    allowed(actor, 'operator');
    allowed(observer, 'auditor');
    requireCondition(id(grantId) && isDigest(receipt), 'Exact local receipt required.');
    return transact(() => {
      const claim = claims.get(project, grantId);
      requireCondition(claim?.receipt === receipt && !claim.reconciled, 'Receipt does not match an unreconciled local effect.');
      db.prepare('UPDATE external_consent_claim SET reconciled = 1 WHERE project = ? AND grant_id = ?').run(project, grantId);
      return resultFor(grantId, grants.get(project, grantId), receipt, claim.dispatched_at);
    });
  }

  function stop(actor) {
    allowed(actor, 'owner', 'creator', 'walletOwner', 'feePayer', 'operator');
    transact(() => db.prepare('UPDATE external_consent_policy SET stopped = 1 WHERE project = ?').run(project));
  }

  function audit(actor, grantId) {
    allowed(actor, 'auditor');
    requireCondition(id(grantId), 'Invalid grant identity.');
    return transact(() => {
      const grant = grants.get(project, grantId);
      const claim = claims.get(project, grantId);
      const { claimed, dispatched, unknown } = exposure.get(project);
      const { stopped } = policyState.get(project);
      const status = claim?.receipt ? (claim.reconciled ? 'dispatched' : 'unknown') : claim ? 'reserved' : grant ? 'issued' : 'missing';
      return { source: SOURCE, scope, grantId, status, stopped: Boolean(stopped), unknown,
        claimedUnits: claimed, claimedFeeUnits: claimed, dispatchedUnits: dispatched, usdCents: 0,
        receipt: claim?.receipt ? resultFor(grantId, grant, claim.receipt, claim.dispatched_at) : null };
    });
  }

  return Object.freeze({ scope, challenge, link, issueGrant, consent, approveFee, reserve, dispatch, reconcile, stop, audit });
}
