import { statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isHash, ledgerNumber, TESTNET, uint } from '../../../tools/stellar/routes-v2.mjs';
import { routeDigest, ROUTE_VERSION } from '../../routes/index.mjs';
import { first } from '../../service-evidence/exercise.mjs';

const source = 'synthetic-offline';
const mode = 'synthetic-not-mpp';

function insist(condition, message) {
  if (!condition) throw new Error(message);
}

function atomic(db, operation) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = operation();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

// Private preflight only. Both stores are synthetic. The route journal makes
// the claim durable before the meter changes and records completion afterward.
// Only this coordinator funds this fixture, so an exact intent plus the meter's
// funded flag can reconcile an interrupted reply without funding twice.
export function fundReleasedAllocation({ book, routeId, releaseId, releaseEvidenceSha256 }, f) {
  insist(uint(routeId, 64) && typeof releaseId === 'string' && /^[a-f0-9]{32}$/.test(releaseId) &&
    isHash(releaseEvidenceSha256), 'Invalid fixture release reference.');
  const { path, approval, approvedDigest, operator, sponsorFor } = book ?? {};
  const anchor = approval?.pins?.resetAnchor;
  insist(approval?.version === ROUTE_VERSION && approval.source === source && isHash(approvedDigest) &&
    ledgerNumber(anchor?.ledger) && isHash(anchor.ledgerHash) && Array.isArray(approval.routes) &&
    Array.isArray(approval.releases) && Array.isArray(approval.captures) && routeDigest(approval) === approvedDigest,
  'Invalid fixture route approval.');
  const { sponsor } = f.roles;
  const route = approval.routes.find(row => row?.routeId === routeId);
  const release = approval.releases.find(row => row?.releaseId === releaseId);
  const amount = release?.amountStroops;
  insist(route && release?.routeId === routeId && uint(amount, 127) && amount !== '0' &&
    approval.captures.includes(releaseEvidenceSha256), 'Release is not in the exact route approval.');
  insist(operator === f.roles.operator && sponsor && sponsor !== operator && typeof sponsorFor === 'function' &&
    sponsorFor(route.sponsorId) === sponsor, 'Wrong route principal for fixture funding.');
  insist(typeof path === 'string' && isAbsolute(path) && statSync(path, { throwIfNoEntry: false })?.isFile(),
    'Missing fixture route journal.');
  const epoch = JSON.stringify([TESTNET, anchor.ledger, anchor.ledgerHash]);
  using db = new DatabaseSync(path, { timeout: 5000 });
  db.exec('PRAGMA synchronous = FULL');
  const routeEpoch = db.prepare('SELECT approval, stopped FROM w_route_epoch_v2 WHERE epoch = ?');
  const confirmed = db.prepare(`SELECT w.retired, w.released, r.amount, e.event_id, e.tx_hash, e.evidence_digest
    FROM w_release_v2 r JOIN w_route_v2 w ON w.epoch = r.epoch AND w.tag = r.tag
    JOIN w_event_v2 e ON e.epoch = r.epoch AND e.event_id = r.event_id AND e.kind = 'release' AND e.owner = r.id
    WHERE r.epoch = ? AND r.tag = ? AND r.id = ?`);

  function verify() {
    const pinned = routeEpoch.get(epoch);
    insist(pinned?.approval === approvedDigest, 'Missing route epoch or changed approval in fixture journal.');
    insist(pinned.stopped === 0 && Date.now() < approval.expiresAt, 'Fixture route epoch is stopped or expired.');
    const event = confirmed.get(epoch, routeId, releaseId);
    insist(event, 'Fixture release is not confirmed in the route journal.');
    insist(event.retired === 0, 'Fixture route is retired.');
    insist(event.amount === amount && event.evidence_digest === releaseEvidenceSha256 && isHash(event.tx_hash) &&
      uint(event.released, 127) && BigInt(event.released) >= BigInt(amount), 'Changed fixture release binding in the route journal.');

    const report = f.service.read(operator);
    const offer = f.service.offer(operator, first.grantId);
    const { projectId, buildId, roomId, allocationId, fundingId, approvalDigest, charges } = report;
    insist(report.viewer === 'operator' && report.source === source && report.mode === mode && offer.mode === mode &&
      charges.live === false && !report.stopped && !offer.stopped && !offer.expired &&
      projectId === approval.projectId && projectId === offer.projectId && roomId === route.roomId && roomId === offer.roomId &&
      buildId === offer.buildId && allocationId === offer.route && isHash(approvalDigest) &&
      amount === charges.capStroops && amount === offer.capStroops, 'Wrong synthetic allocation binding for fixture release.');
    const funded = charges.fundedStroops === amount;
    insist(offer.funded === funded && (funded || charges.fundedStroops === '0'), 'Unexpected fixture meter funding state.');
    const funding = { projectId, buildId, roomId, routeId, releaseId, releaseEvidenceSha256,
      fixtureTreasury: route.treasury, allocationId, fundingId, approvalDigest, fundedStroops: amount };
    const binding = JSON.stringify({ epoch, approvedDigest, eventId: event.event_id, transactionHash: event.tx_hash,
      route, allocationEpoch: report.epoch, funding });
    return { binding, funding: { ...funding, allocationEpoch: report.epoch }, funded, transactionHash: event.tx_hash };
  }

  const original = atomic(db, () => {
    const { binding, funding, funded, transactionHash } = verify();
    db.exec(`CREATE TABLE IF NOT EXISTS preflight_funding_v1 (
      release_id TEXT PRIMARY KEY, evidence_digest TEXT NOT NULL UNIQUE, transaction_hash TEXT NOT NULL UNIQUE,
      allocation_id TEXT NOT NULL UNIQUE, funding_id TEXT NOT NULL UNIQUE, binding TEXT NOT NULL,
      completed INTEGER NOT NULL DEFAULT 0 CHECK (completed IN (0, 1))
    ) STRICT`);
    const claim = db.prepare(`SELECT binding, completed FROM preflight_funding_v1 WHERE release_id = ? OR evidence_digest = ?
      OR transaction_hash = ? OR allocation_id = ? OR funding_id = ?`)
      .get(releaseId, releaseEvidenceSha256, transactionHash, funding.allocationId, funding.fundingId);
    if (claim) {
      insist(claim.binding === binding, 'Fixture release or allocation is already bound to another handoff.');
      insist(claim.completed === 0 || funded, 'Completed fixture funding is missing from the meter.');
    } else {
      insist(!funded, 'Unexplained pre-existing fixture funding.');
      db.prepare(`INSERT INTO preflight_funding_v1 (release_id, evidence_digest, transaction_hash, allocation_id, funding_id, binding)
        VALUES (?, ?, ?, ?, ?, ?)`).run(releaseId, releaseEvidenceSha256, transactionHash, funding.allocationId, funding.fundingId, binding);
    }
    return binding;
  });

  // Recheck Stop and the exact bindings under the same writer lock that fences
  // route changes. The meter operation is synchronous and uses its own store.
  return atomic(db, () => {
    const { binding, funded, funding } = verify();
    const claim = db.prepare('SELECT binding, completed FROM preflight_funding_v1 WHERE release_id = ?').get(releaseId);
    insist(claim?.binding === original && claim.binding === binding, 'Missing or changed fixture funding intent.');
    if (claim.completed === 1) {
      insist(funded, 'Completed fixture funding is missing from the meter.');
    } else {
      if (!funded) {
        f.meter.fund(sponsor);
        const recorded = verify();
        insist(recorded.binding === binding && recorded.funded, 'Fixture meter did not record the exact funding.');
      }
      db.prepare('UPDATE preflight_funding_v1 SET completed = 1 WHERE release_id = ?').run(releaseId);
    }
    return funding;
  });
}
