import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { isDeepStrictEqual as same } from 'node:util';
import { openJournal } from './store.mjs';
import { treasuryRoles } from './index.mjs';
import { ARTIFACT, PROJECT, amount, digest, id, insist, keys, proposalFor, readSnapshot, time } from './policy.mjs';
import { readFixtureOftObservation } from './oft/evidence.mjs';

const hash = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value) && !/^0+$/.test(value);
const identityFields = ['operation', 'direction', 'planId', 'sourceEpoch', 'destinationEpoch'];
const identity = terms => Object.fromEntries(identityFields.map(field => [field, terms[field]]));
const inert = { externallyVerified: false, transferPass: false };
const require = createRequire(import.meta.url);

function conflictsWithItsCut(current, incoming, sameLeg) {
  if (sameLeg) return !same(current, incoming);
  const aligned = current.direction === incoming.direction;
  return current.sourceAvailable !== (aligned ? incoming.sourceAvailable : incoming.targetAvailable) ||
    current.targetAvailable !== (aligned ? incoming.targetAvailable : incoming.sourceAvailable) ||
    Object.entries(current.feeBalances).some(([purse, balance]) =>
      Object.hasOwn(incoming.feeBalances, purse) && incoming.feeBalances[purse] !== balance) ||
    (aligned && (current.ready !== incoming.ready || !same(current.fees, incoming.fees)));
}

function installReview(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS transfer_selection_v1 (
    plan_id TEXT PRIMARY KEY REFERENCES leg(plan_id) ON UPDATE CASCADE,
    selection TEXT NOT NULL, selected_at INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS transfer_retired_v1 (commitment TEXT PRIMARY KEY) STRICT;
  CREATE TRIGGER IF NOT EXISTS transfer_retire_v1 BEFORE UPDATE OF audit ON settlement_input
  BEGIN
    INSERT OR IGNORE INTO transfer_retired_v1 VALUES (OLD.id), (json_extract(OLD.audit, '$.sourceId'));
  END;
  CREATE TABLE IF NOT EXISTS transfer_review_v1 (
    plan_id TEXT PRIMARY KEY REFERENCES transfer_selection_v1(plan_id), review_digest TEXT NOT NULL UNIQUE,
    terms TEXT NOT NULL, observation TEXT, observed_at INTEGER
  ) STRICT;
  CREATE TABLE IF NOT EXISTS transfer_identity_v1 (
    coordinate TEXT PRIMARY KEY, plan_id TEXT NOT NULL REFERENCES transfer_review_v1(plan_id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS transfer_its_publication_v1 (
    root TEXT NOT NULL, leg TEXT NOT NULL, publication TEXT NOT NULL, lane_digest TEXT NOT NULL, artifact_digest TEXT NOT NULL,
    PRIMARY KEY(root, leg), FOREIGN KEY(root, leg) REFERENCES snapshot(root, leg)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS transfer_its_selection_v1 (
    plan_id TEXT PRIMARY KEY REFERENCES leg(plan_id) ON UPDATE CASCADE, publication TEXT NOT NULL
  ) STRICT;
  -- V1 did not bind deployment entries. Never infer a new state digest from
  -- the old hash or its timestamp; retain original pins for verified replay.
  DROP TABLE IF EXISTS transfer_its_observation_v1;
  CREATE TABLE IF NOT EXISTS transfer_its_observation_v2 (
    singleton INTEGER PRIMARY KEY CHECK(singleton = 1), at INTEGER NOT NULL,
    state_digest TEXT NOT NULL, publication TEXT NOT NULL
  ) STRICT;
  CREATE VIEW IF NOT EXISTS transfer_its_current_v2 AS
    SELECT p.*, o.at FROM transfer_its_publication_v1 p JOIN transfer_its_observation_v2 o USING(publication);
  -- A previous draft invalidated only changed balance bytes. Replace it in
  -- the installation transaction, even for a journal opened by a second host.
  DROP TRIGGER IF EXISTS transfer_its_clear_v1;
  CREATE TRIGGER transfer_its_clear_v1 AFTER UPDATE OF evidence ON snapshot
  BEGIN
    DELETE FROM transfer_its_publication_v1 WHERE root=OLD.root AND leg=OLD.leg;
  END;
  DROP TRIGGER IF EXISTS transfer_dispatch_v1;
  CREATE TRIGGER transfer_dispatch_v1 BEFORE UPDATE OF envelope ON leg
    WHEN OLD.status='reserved' AND NEW.envelope IS NOT NULL
      AND EXISTS (SELECT 1 FROM transfer_review_v1 WHERE plan_id=OLD.plan_id)
      AND NOT EXISTS (
        SELECT 1 FROM transfer_selection_v1 cut JOIN snapshot s
          ON s.root=OLD.root AND s.leg=OLD.leg AND s.evidence=cut.selection
        WHERE cut.plan_id=OLD.plan_id AND (json_extract(OLD.plan, '$.lane') <> 'its' OR EXISTS (
          SELECT 1 FROM transfer_its_selection_v1 i JOIN transfer_its_current_v2 p USING(publication)
          WHERE i.plan_id=OLD.plan_id AND p.root=OLD.root AND p.leg=OLD.leg AND p.at=s.observed_at)))
  BEGIN
    SELECT RAISE(ABORT, 'Bound transfer selection has been superseded.');
  END;`);
  // Proposals can be replaced before reservation, even with the same terms.
  // Pin the exact cut, trusted time and any reviewed ITS publication at proposal.
  for (const [name, event] of [['publish', 'INSERT'], ['replace', 'UPDATE OF plan']]) {
    db.exec(`CREATE TRIGGER IF NOT EXISTS transfer_${name}_v1 AFTER ${event} ON leg
      WHEN NEW.status='proposed'
      BEGIN
        INSERT INTO transfer_selection_v1
          SELECT NEW.plan_id, evidence, treasury.at FROM snapshot CROSS JOIN treasury
          WHERE snapshot.root=NEW.root AND snapshot.leg=NEW.leg
          ON CONFLICT(plan_id) DO UPDATE SET selection=excluded.selection, selected_at=excluded.selected_at;
      END;
    CREATE TRIGGER IF NOT EXISTS transfer_its_${name}_v1 AFTER ${event} ON leg
      WHEN NEW.status='proposed'
      BEGIN
        DELETE FROM transfer_its_selection_v1 WHERE plan_id=NEW.plan_id;
        INSERT INTO transfer_its_selection_v1
          SELECT NEW.plan_id, publication FROM transfer_its_publication_v1 WHERE root=NEW.root AND leg=NEW.leg;
      END;`);
  }
}

function checkReferenceFees(plan, terms, incoming, prior) {
  const { fees, destinationTx } = incoming;
  const expected = plan.fees.filter(fee => fee.max !== '0' && (fee.network === plan.source.network || destinationTx));
  insist(keys(fees, expected.map(fee => fee.kind)), 'Complete fee references required.');
  for (const { kind, network, payer, max } of expected) {
    const source = network === plan.source.network;
    const transaction = kind.endsWith('-approval') ? terms.approvalTx : source ? terms.sourceTx : destinationTx;
    const fee = fees[kind];
    insist(keys(fee, ['network', 'epoch', 'payer', 'transaction', 'amount', 'final']) &&
      fee.network === network && fee.epoch === (source ? terms.sourceEpoch : terms.destinationEpoch) &&
      fee.payer === payer && fee.transaction === transaction && fee.final === true && amount(fee.amount) <= amount(max) &&
      (!source || !prior || same(fee, prior.fees[kind])), 'Changed or invalid fee reference.');
  }
}

// This is an evidence attachment to the original private operator journal.
// No signing, transport, grant creation, simulated transaction or settlement.
export function openTransferReview({ path, principals, clock }) {
  insist(keys(principals, treasuryRoles) && treasuryRoles.every(role => principals[role] && typeof principals[role] === 'object') &&
    new Set(Object.values(principals)).size === treasuryRoles.length &&
    typeof clock === 'function', 'Distinct review roles and trusted clock required.');
  const { owner, observer, auditor } = principals;
  const journal = openJournal(path);
  const { db, transact } = journal;
  try {
    transact(() => installReview(db));
  } catch (error) {
    journal.close();
    throw error;
  }
  const selected = db.prepare(`SELECT l.root, l.leg, l.status, l.plan, l.grant_id, l.dispatch_at, l.envelope,
      p.expires, p.roles, t.stopped, s.observed_at, s.evidence, n.lane,
      r.terms, cut.selection, cut.selected_at, r.review_digest, r.observation, r.observed_at AS last_seen,
      pub.lane_digest, pub.artifact_digest
    FROM leg l JOIN need n ON l.root=n.root JOIN permission p ON p.id=l.grant_id AND p.plan_id=l.plan_id
    JOIN snapshot s ON s.root=l.root AND s.leg=l.leg CROSS JOIN treasury t
    LEFT JOIN transfer_selection_v1 cut ON cut.plan_id=l.plan_id
    LEFT JOIN transfer_its_selection_v1 its ON its.plan_id=l.plan_id
    LEFT JOIN transfer_its_current_v2 pub ON pub.root=l.root AND pub.leg=l.leg AND pub.publication=its.publication AND pub.at=s.observed_at
    LEFT JOIN transfer_review_v1 r ON r.plan_id=l.plan_id WHERE l.plan_id=?`);
  const clockState = db.prepare('SELECT at FROM treasury WHERE singleton = 1');
  const dispatches = db.prepare('SELECT envelope FROM leg WHERE envelope IS NOT NULL');
  const settlement = db.prepare(`SELECT commitment FROM transfer_retired_v1
    UNION ALL SELECT id FROM settlement_input
    UNION ALL SELECT json_extract(audit, '$.sourceId') FROM settlement_input
    UNION ALL SELECT json_extract(outcome, '$.evidenceId') FROM leg WHERE outcome IS NOT NULL
    UNION ALL SELECT json_extract(outcome, '$.sourceId') FROM leg WHERE outcome IS NOT NULL`);
  function excludeSimulated(values) {
    for (const { commitment } of settlement.iterate()) {
      insist(!values.includes(commitment), 'Substituted or simulated settlement commitment.');
    }
    for (const row of dispatches.iterate()) {
      const { dispatch, sourceTx, message, destinationTx, plan } = JSON.parse(row.envelope);
      const simulated = [dispatch, sourceTx, message, destinationTx];
      for (const { kind } of plan.fees) {
        if (kind.endsWith('-approval')) simulated.push(digest(dispatch, kind));
      }
      insist(values.every(value => !simulated.includes(value)), 'Substituted or simulated transfer coordinates.');
    }
  }
  const consent = db.prepare('SELECT role FROM consent WHERE permission = ? AND withdrawn = 0');
  const current = db.prepare(`SELECT 1 FROM lane_observation o WHERE lane=? AND root=? AND leg=? AND ambiguous=0
    AND NOT EXISTS (SELECT 1 FROM lane_refusal f WHERE f.lane=o.lane AND f.at >= ?)`);
  const claim = db.prepare('INSERT OR IGNORE INTO transfer_identity_v1 VALUES (?,?)');
  const used = db.prepare('SELECT plan_id FROM transfer_identity_v1 WHERE coordinate=?');
  const reserveCoordinate = (planId, ...parts) => {
    const key = JSON.stringify(parts);
    claim.run(key, planId);
    insist(used.get(key).plan_id === planId, 'Transfer identity already belongs to another operation.');
  };

  function load(planId) {
    const row = hash(planId) && selected.get(planId);
    insist(row && !['proposed','cancelled'].includes(row.status), 'Original treasury reservation required.');
    return row;
  }
  // As in the operator, roll back the instruction, never the trusted clock.
  function instruction(action, onRefusal) {
    const result = transact(() => {
      const now = clock();
      insist(time(now) && now >= clockState.get().at, 'Review clock has moved backwards.');
      db.prepare('UPDATE treasury SET at = ? WHERE singleton = 1').run(now);
      db.exec('SAVEPOINT review_action');
      try {
        return { value: action(now) };
      } catch (error) {
        db.exec('ROLLBACK TO review_action');
        onRefusal?.(now);
        return { error };
      } finally {
        db.exec('RELEASE review_action');
      }
    });
    if (result.error) throw result.error;
    return result.value;
  }

  function publishItsPreflight(actor, input, evidence) {
    insist(actor === observer, 'Independent observer required.');
    insist(input?.lane === 'its' && ['forward', 'reverse'].includes(input.direction), 'An exact controlled ITS direction is required.');
    const snapshot = structuredClone(input);
    const fence = now => {
      const at = time(snapshot.at) && snapshot.at <= now ? snapshot.at : now;
      db.prepare(`INSERT INTO lane_refusal VALUES ('its', ?) ON CONFLICT(lane)
        DO UPDATE SET at=max(at, excluded.at)`).run(at);
    };
    return instruction(now => {
      // Load the ITS SDK only for ITS publication; OFT and generic readers remain independent.
      const { checkReviewedItsPreflight } = require('./its/preflight.mjs');
      const checked = checkReviewedItsPreflight(snapshot, structuredClone(evidence), now);
      if (!checked.ready) {
        fence(now);
        return checked;
      }
      const { snapshot: bounded, laneDigest, artifactDigest, stateDigest, ...status } = checked;
      readSnapshot(bounded, now);
      const { obligation, direction, at } = bounded;
      const operation = digest(ARTIFACT, PROJECT, obligation);
      const need = db.prepare('SELECT lane FROM need WHERE obligation=?').get(obligation);
      insist(!need || need.lane === 'its', 'Obligation is already bound to a different adapter.');
      if (direction === 'reverse') {
        insist(db.prepare("SELECT 1 FROM leg WHERE root=? AND leg='forward' AND status='credited'").get(operation),
          'Only a reconciled original credit can support a return.');
      }

      // Apply the original observer's ordering and ambiguity rules to the same
      // snapshot tables, so the verified commitment and its snapshot commit together.
      const latest = db.prepare(`SELECT observed_at, ambiguous FROM lane_observation JOIN snapshot USING(root, leg)
        WHERE lane='its'`).get();
      insist(!latest || latest.observed_at <= at, 'Treasury evidence must advance.');
      const prior = db.prepare('SELECT at, state_digest FROM transfer_its_observation_v2 WHERE singleton=1').get();
      let ambiguous = prior?.at === at && prior.state_digest !== stateDigest;
      if (latest?.observed_at === at) {
        ambiguous ||= !!latest.ambiguous;
        if (!ambiguous) {
          const contemporaries = db.prepare(`SELECT root, leg, evidence FROM snapshot JOIN need USING(root)
            WHERE lane='its' AND observed_at=?`);
          for (const row of contemporaries.iterate(at)) {
            if (conflictsWithItsCut(JSON.parse(row.evidence), bounded, row.root === operation && row.leg === direction)) {
              ambiguous = true;
              break;
            }
          }
        }
      }
      if (!need) db.prepare("INSERT INTO need VALUES (?, ?, 'its')").run(obligation, operation);
      // A standalone observation has no independently reviewed capture. The
      // trigger always revokes its predecessor, even for identical balances.
      // Only this transaction may restore an unchanged reviewed publication.
      const previous = db.prepare(`SELECT publication FROM transfer_its_publication_v1
        WHERE root=? AND leg=? AND lane_digest=? AND artifact_digest=?`).get(operation, direction, laneDigest, artifactDigest);
      const publication = previous?.publication ?? randomUUID();
      db.prepare(`INSERT INTO transfer_its_observation_v2 VALUES (1, ?, ?, ?) ON CONFLICT(singleton)
        DO UPDATE SET publication=excluded.publication, at=excluded.at, state_digest=excluded.state_digest`)
        .run(at, stateDigest, publication);
      db.prepare(`INSERT INTO snapshot VALUES (?, ?, ?, ?) ON CONFLICT(root, leg)
        DO UPDATE SET observed_at=excluded.observed_at, evidence=excluded.evidence`)
        .run(operation, direction, at, JSON.stringify(bounded));
      db.prepare(`INSERT INTO lane_observation VALUES ('its', ?, ?, ?) ON CONFLICT(lane)
        DO UPDATE SET root=excluded.root, leg=excluded.leg, ambiguous=excluded.ambiguous`)
        .run(operation, direction, Number(ambiguous));
      db.prepare('INSERT INTO transfer_its_publication_v1 VALUES (?, ?, ?, ?, ?)')
        .run(operation, direction, publication, laneDigest, artifactDigest);
      return { ...status, operation, laneDigest, artifactDigest };
    }, fence);
  }

  // The owner authenticates the review bytes independently. Hashes identify
  // an approved artifact and lane, not the authenticity of an outside event.
  function bind(actor, terms, reviewDigest) {
    insist(actor === owner, 'Owner approval required.');
    return instruction(now => {
      const pinned = structuredClone(terms);
      insist(keys(pinned, [...identityFields, 'grantId', 'lane', 'artifactDigest', 'laneDigest', 'selectedAt',
        'envelopeDigest', 'sourceTx', 'approvalTx', 'provenance']) && digest(pinned) === reviewDigest &&
        pinned.provenance === 'synthetic' &&
        [pinned.sourceEpoch, pinned.destinationEpoch].every(id) &&
        [pinned.artifactDigest, pinned.laneDigest, pinned.envelopeDigest, pinned.sourceTx].every(hash) && time(pinned.selectedAt),
      'Exact approved transfer identity required.');
      const { planId } = pinned;
      const row = load(planId);
      insist(row.root === pinned.operation && row.leg === pinned.direction && row.grant_id === pinned.grantId &&
        row.lane === pinned.lane && row.status === 'reserved' && !row.stopped && !row.terms && now < row.expires &&
        row.selection === row.evidence && row.selected_at === pinned.selectedAt &&
        current.get(row.lane, row.root, row.leg, row.observed_at), 'Review must match a current, unspent reservation.');
      if (row.lane === 'its') {
        insist(row.lane_digest === pinned.laneDigest && row.artifact_digest === pinned.artifactDigest,
          'Original reviewed ITS publication with matching lane and artifact digests required.');
      }
      const roles = new Set(consent.all(row.grant_id).map(record => record.role));
      insist(JSON.parse(row.roles).every(name => roles.has(name)), 'Missing or withdrawn treasury consent.');
      const plan = JSON.parse(row.plan);
      const epoch = endpoint => row.lane === 'oft' ? `synthetic-${endpoint.network}-cut` : endpoint.epoch;
      insist(pinned.sourceEpoch === epoch(plan.source) && pinned.destinationEpoch === epoch(plan.target),
        'Unexpected fixture epoch.');
      const available = proposalFor(JSON.parse(row.evidence), now);
      insist(same(plan, { ...available, artifact: plan.artifact, exercise: plan.exercise,
        project: plan.project, operation: row.root }) && digest(journal.id, plan) === planId,
      'Selection has been superseded or is no longer ready.');
      const approval = plan.fees.find(fee => fee.kind.endsWith('-approval'));
      insist(approval && approval.max !== '0'
        ? hash(pinned.approvalTx) && pinned.approvalTx !== pinned.sourceTx
        : pinned.approvalTx === null, 'Unexpected or missing approval transaction.');
      excludeSimulated([pinned.sourceTx, pinned.approvalTx, pinned.artifactDigest, pinned.laneDigest, pinned.envelopeDigest]);
      db.prepare('INSERT INTO transfer_review_v1 (plan_id,review_digest,terms) VALUES(?,?,?)')
        .run(planId, reviewDigest, JSON.stringify(pinned));
      reserveCoordinate(planId, 'envelope', pinned.envelopeDigest);
      reserveCoordinate(planId, 'transaction', plan.source.network, pinned.sourceEpoch, pinned.sourceTx);
      if (pinned.approvalTx) reserveCoordinate(planId, 'transaction', plan.source.network, pinned.sourceEpoch, pinned.approvalTx);
      return { planId, reviewDigest, state: 'bound', ...inert };
    });
  }

  function observe(actor, planId, reviewDigest, readObservation) {
    insist(actor === observer, 'Independent observer required.');
    return instruction(now => {
      const row = load(planId);
      insist(row.envelope && row.terms && row.review_digest === reviewDigest, 'No matching dispatched review.');
      const terms = JSON.parse(row.terms), plan = JSON.parse(row.plan);
      const incoming = readObservation(row, terms, plan);
      const prior = row.observation && JSON.parse(row.observation);
      insist(keys(incoming, [...identityFields, 'sourceTx', 'packetId', 'destinationTx', 'status', 'evidenceDigest',
        'provenance', 'externallyVerified', 'transferPass', 'sourceAt', 'destinationAt',
        'sourceDigest', row.lane === 'oft' ? 'receiptDigest' : 'fees']) && same(identity(incoming), identity(terms)) &&
        incoming.provenance === terms.provenance && incoming.sourceTx === terms.sourceTx && hash(incoming.packetId) &&
        hash(incoming.evidenceDigest) && incoming.externallyVerified === false && incoming.transferPass === false &&
        ['observed', 'pending', 'held'].includes(incoming.status) &&
        (incoming.status === 'pending' ? incoming.destinationTx === null : hash(incoming.destinationTx)) &&
        hash(incoming.sourceDigest), 'Substituted or simulated transfer coordinates.');
      const references = [terms.approvalTx, terms.sourceTx, incoming.packetId, incoming.destinationTx].filter(Boolean);
      insist(new Set(references).size === references.length, 'Substituted or simulated transfer coordinates.');
      excludeSimulated([...references, terms.artifactDigest, terms.laneDigest, terms.envelopeDigest,
        incoming.sourceDigest, incoming.evidenceDigest, incoming.receiptDigest]);
      insist(time(incoming.sourceAt) && incoming.sourceAt >= row.dispatch_at && incoming.sourceAt < row.expires &&
        incoming.sourceAt < plan.dueAt && incoming.sourceAt <= now &&
        (incoming.destinationTx === null ? incoming.destinationAt === null :
          time(incoming.destinationAt) && incoming.destinationAt >= incoming.sourceAt && incoming.destinationAt <= now),
      'Receipt outside dispatch or observation window.');
      if (row.lane !== 'oft') checkReferenceFees(plan, terms, incoming, prior);
      if (prior && same(prior, incoming)) return prior;
      insist(!prior || (prior.status === 'pending' && incoming.status !== 'pending' && prior.packetId === incoming.packetId &&
        prior.sourceAt === incoming.sourceAt && prior.sourceDigest === incoming.sourceDigest &&
        prior.evidenceDigest !== incoming.evidenceDigest && now > row.last_seen), 'Changed previously observed evidence.');
      reserveCoordinate(planId, 'packet', row.lane, terms.sourceEpoch, incoming.packetId);
      reserveCoordinate(planId, 'source', incoming.sourceDigest);
      reserveCoordinate(planId, 'capture', incoming.evidenceDigest);
      if (incoming.destinationTx) reserveCoordinate(planId, 'transaction', plan.target.network, terms.destinationEpoch, incoming.destinationTx);
      db.prepare('UPDATE transfer_review_v1 SET observation=?, observed_at=? WHERE plan_id=?')
        .run(JSON.stringify(incoming), now, planId);
      return incoming;
    });
  }

  function readOft(row, terms, plan, review, bytes) {
    insist(row.lane === 'oft', 'No matching OFT reservation.');
    insist(digest(review.networks, review.channels) === terms.laneDigest, 'Unreviewed OFT path.');
    const selection = { proposal: { ...plan, planId: terms.planId }, selectedAt: terms.selectedAt };
    const publication = review.selections?.at(-1);
    insist(publication && same(publication.snapshot, JSON.parse(row.selection)), 'Changed OFT snapshot.');
    let original;
    if (row.leg === 'reverse') {
      const forward = db.prepare("SELECT plan_id FROM leg WHERE root=? AND leg='forward' AND status='credited'").get(row.root);
      insist(forward, 'Original OFT credit missing.');
      const prior = load(forward.plan_id);
      const receipt = JSON.parse(prior.observation);
      insist(receipt?.status === 'observed', 'Original OFT receipt missing.');
      const { selectedAt, laneDigest } = JSON.parse(prior.terms);
      original = { laneDigest, receiptDigest: receipt.receiptDigest, selection: {
        snapshot: JSON.parse(prior.selection), selectedAt, proposal: { ...JSON.parse(prior.plan), planId: forward.plan_id } } };
    }
    return readFixtureOftObservation(review, bytes, selection, original, excludeSimulated);
  }

  function inspect(actor, planId, reviewDigest) {
    insist(actor === auditor, 'Independent auditor required.');
    const row = load(planId);
    insist(row.terms && row.review_digest === reviewDigest, 'No matching review.');
    return { operation: row.root, direction: row.leg, lane: row.lane, planId, reviewDigest, terms: JSON.parse(row.terms),
      journalStatus: row.status, evidence: row.observation && JSON.parse(row.observation), ...inert };
  }

  return Object.freeze({ bind, inspect, publishItsPreflight, close: journal.close,
    observeOft(actor, planId, reviewDigest, review, bytes) {
      return observe(actor, planId, reviewDigest, (row, terms, plan) => readOft(row, terms, plan, review, bytes));
    },
    observeReference(actor, planId, reviewDigest, observation) {
      return observe(actor, planId, reviewDigest, row => {
        insist(row.lane !== 'oft', 'OFT requires its pinned packet and balance reader.');
        return structuredClone(observation);
      });
    } });
}
