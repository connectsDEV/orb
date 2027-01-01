import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { isAbsolute } from 'node:path';
import { ROUTE_VERSION, TESTNET, XLM_SAC, isAccount, isContract, isHash, ledgerNumber,
  readRouteBalances, readRouteDeposit, readRouteRelease, uint, wAddress } from '../../tools/stellar/routes-v2.mjs';

export { ROUTE_VERSION };
const digest = text => createHash('sha256').update(text).digest('hex');
export const routeDigest = value => digest(JSON.stringify(value));
export const ROUTE_FIXTURE_SOURCE = 'synthetic-offline';
export const ROUTE_EXPORT_SOURCE = 'exported-testnet-rpc';
const capability = value => value !== null && typeof value === 'object';
const opaque = value => typeof value === 'string' && value.length > 0 && value.length <= 256 &&
  value === value.trim() && !value.includes('\0');
const exact = (value, keys) => capability(value) && Object.keys(value).length === keys.length &&
  keys.every(key => Object.hasOwn(value, key));
const amount = value => uint(value, 127) && value !== '0';
const validReleaseId = value => typeof value === 'string' && /^[0-9a-f]{32}$/.test(value);
const releaseKeys = ['routeId', 'releaseId', 'amountStroops'];
const scopeKeys = ['projectId', 'gameId', 'campaignId', 'roomId'];
const scopeOf = ({ projectId, gameId, campaignId, roomId }) => ({ projectId, gameId, campaignId, roomId });

function insist(condition, message) {
  if (!condition) throw new Error(message);
}

/**
 * Server-only, unaudited offline sponsor/operator SDK. Keep one durable book per fixture, and
 * provision distinct capability objects from authenticated server context, never participant JSON.
 * The reviewed approval fixes the W route and exact amount for each release ID before any
 * reservation. Only each sponsor can issue its own W reference. Keep the original approved
 * fixture and absolute book path through restart.
 * None of these methods creates a transaction, requests a signature or moves XLM.
 */
export function openSponsorRoutes({ path, approval, approvedDigest }, principals) {
  insist(isAbsolute(path), 'Expected an exact offline route approval');
  return openAllocationBook(path, approval, approvedDigest, principals, false);
}

/** Historical reconstruction only. No persistent book, signing authority or dispatch surface. */
export function replaySponsorRoutes({ approval, approvedDigest }, principals) {
  return openAllocationBook(':memory:', approval, approvedDigest, principals, true);
}

function openAllocationBook(path, approval, approvedDigest, { creator, operator, sponsors }, replay) {
  const encoded = JSON.stringify(approval);
  insist(isHash(approvedDigest) && typeof encoded === 'string' && digest(encoded) === approvedDigest,
    'Expected an exact offline route approval');
  const pinned = JSON.parse(encoded);
  const approvalKeys = ['version', 'source', 'projectId', 'expiresAt', 'pins', 'routes', 'releases', 'captures', 'opening'];
  if (replay) approvalKeys.push('openingKeys');
  insist(exact(pinned, approvalKeys) && pinned.version === ROUTE_VERSION &&
    pinned.source === (replay ? ROUTE_EXPORT_SOURCE : ROUTE_FIXTURE_SOURCE) && opaque(pinned.projectId) &&
    Number.isSafeInteger(pinned.expiresAt) && pinned.expiresAt > 0, 'Invalid offline route approval');
  const { projectId, expiresAt, pins, routes, releases, captures, opening, openingKeys } = pinned;
  insist(exact(pins, ['receivingContract', 'authority', 'receiverCodeHash', 'resetAnchor']) &&
    isContract(pins.receivingContract) && pins.receivingContract !== XLM_SAC && isAccount(pins.authority) &&
    isHash(pins.receiverCodeHash) && exact(pins.resetAnchor, ['ledger', 'ledgerHash']) &&
    ledgerNumber(pins.resetAnchor.ledger) && isHash(pins.resetAnchor.ledgerHash) &&
    Array.isArray(captures) && captures.every(isHash) && isHash(opening) && (!replay || Array.isArray(openingKeys)) &&
    capability(creator) && capability(operator) && creator !== operator && sponsors instanceof Map &&
    Array.isArray(routes) && routes.length > 0 && Array.isArray(releases), 'Invalid offline route configuration');
  const actors = new Map(sponsors);
  const principals = new Set([creator, operator, ...actors.values()]);
  insist(principals.size === actors.size + 2 && [...principals].every(capability), 'Separate route principals required');
  const byTag = new Map(), fundingSources = new Map(), releaseRoutes = new Map(), treasuries = new Map(), campaigns = new Map();
  for (const route of routes) {
    insist(exact(route, ['routeId', 'sponsorId', 'source', 'gameId', 'campaignId', 'roomId', 'treasury',
      'treasuryRouteId', 'limitStroops']) && uint(route.routeId, 64) && uint(route.treasuryRouteId, 64) &&
      ['sponsorId', 'gameId', 'campaignId', 'roomId'].every(key => opaque(route[key])) && actors.has(route.sponsorId) &&
      (isAccount(route.source) || isContract(route.source)) && ![pins.receivingContract, XLM_SAC].includes(route.source) &&
      isAccount(route.treasury) && route.treasury !== pins.authority && amount(route.limitStroops) && !byTag.has(route.routeId),
    'Invalid or reused sponsor deposit route');
    const campaign = JSON.stringify([route.gameId, route.campaignId]);
    insist((fundingSources.get(route.source) ?? route.sponsorId) === route.sponsorId &&
      (replay || (campaigns.get(campaign) ?? route.treasury) === route.treasury) &&
      (releaseRoutes.get(route.treasuryRouteId) ?? route.treasury) === route.treasury &&
      (treasuries.get(route.treasury) ?? route.treasuryRouteId) === route.treasuryRouteId, 'Ambiguous sponsor or treasury binding');
    fundingSources.set(route.source, route.sponsorId);
    if (!replay) campaigns.set(campaign, route.treasury);
    releaseRoutes.set(route.treasuryRouteId, route.treasury);
    treasuries.set(route.treasury, route.treasuryRouteId);
    byTag.set(route.routeId, { ...route, projectId });
  }
  for (const treasury of treasuries.keys()) {
    insist(!fundingSources.has(treasury), 'Treasury cannot also be a sponsor source');
  }

  const approvedReleases = new Map();
  for (const release of releases) {
    insist(exact(release, releaseKeys) && validReleaseId(release.releaseId) && byTag.has(release.routeId) &&
      amount(release.amountStroops) && !approvedReleases.has(release.releaseId), 'Invalid or reused approved release');
    approvedReleases.set(release.releaseId, release);
  }

  const approvedCaptures = new Set(captures);
  const epoch = JSON.stringify([TESTNET, pins.resetAnchor.ledger, pins.resetAnchor.ledgerHash]);
  const db = new DatabaseSync(path);
  const sql = statement => db.prepare(statement);
  function atomic(action) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  try {
    db.exec(`
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS w_route_epoch_v2 (
        epoch TEXT PRIMARY KEY, approval TEXT NOT NULL, stopped INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE TABLE IF NOT EXISTS w_route_v2 (
        epoch TEXT NOT NULL, tag TEXT NOT NULL, retired INTEGER NOT NULL DEFAULT 0,
        credited TEXT NOT NULL DEFAULT '0', reserved TEXT NOT NULL DEFAULT '0', released TEXT NOT NULL DEFAULT '0',
        PRIMARY KEY (epoch, tag), FOREIGN KEY (epoch) REFERENCES w_route_epoch_v2(epoch)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS w_release_v2 (
        epoch TEXT NOT NULL, id TEXT NOT NULL, tag TEXT NOT NULL, amount TEXT NOT NULL,
        after_event TEXT NOT NULL, event_id TEXT,
        PRIMARY KEY (epoch, id), FOREIGN KEY (epoch, tag) REFERENCES w_route_v2(epoch, tag)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS w_event_v2 (
        epoch TEXT NOT NULL, event_id TEXT NOT NULL, tx_hash TEXT NOT NULL,
        operation_index INTEGER NOT NULL, event_index INTEGER NOT NULL, ledger INTEGER NOT NULL,
        evidence_digest TEXT NOT NULL, kind TEXT NOT NULL, owner TEXT NOT NULL,
        PRIMARY KEY (epoch, event_id), UNIQUE (epoch, tx_hash),
        FOREIGN KEY (epoch) REFERENCES w_route_epoch_v2(epoch)
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS w_event_position_v2
        ON w_event_v2 (epoch, substr(event_id, 1, 19));
    `);
    atomic(() => {
      const pinned = sql('SELECT approval FROM w_route_epoch_v2 WHERE epoch = ?').get(epoch);
      if (pinned) insist(pinned.approval === approvedDigest, 'Route approval differs from the pinned epoch');
      else sql('INSERT INTO w_route_epoch_v2 (epoch, approval) VALUES (?, ?)').run(epoch, approvedDigest);
    });
  } catch (error) {
    db.close();
    throw error;
  }

  const routeRow = tag => sql('SELECT * FROM w_route_v2 WHERE epoch = ? AND tag = ?').get(epoch, tag);
  const releaseRow = id => sql('SELECT * FROM w_release_v2 WHERE epoch = ? AND id = ?').get(epoch, id);
  const ownRoute = (actor, tag) => {
    const route = byTag.get(tag);
    insist(route && (actor === operator || actor === creator || actor === actors.get(route.sponsorId)), 'Route authority required');
    return route;
  };
  const operating = actor => insist(actor === operator, 'Route operator authority required');
  function running() {
    insist((replay || Date.now() < expiresAt) && !sql('SELECT stopped FROM w_route_epoch_v2 WHERE epoch = ?').get(epoch).stopped,
      'Route fixture is stopped or expired');
  }
  function requireIssued(tag, active = true) {
    const row = routeRow(tag);
    insist(row && (!active || !row.retired), 'Route is not issued or is retired');
    return row;
  }
  function available(row) {
    return BigInt(row.credited) - BigInt(row.reserved) - BigInt(row.released);
  }
  function evidence(capture, matches = hash => approvedCaptures.has(hash)) {
    const encoded = JSON.stringify(capture);
    const hash = typeof encoded === 'string' ? digest(encoded) : null;
    insist(hash && matches(hash), replay ? 'Capture is not independently pinned' : 'Capture is not an approved offline fixture');
    return { hash, capture: JSON.parse(encoded) };
  }
  function record(transfer, evidenceDigest, kind, owner) {
    const { transactionHash, eventId, operationIndex, eventIndex, ledger } = transfer;
    // Each one-operation envelope yields one accepted transfer. The validated TOID prefix
    // identifies its ledger and application order independently of the transfer event index.
    insist(!sql(`SELECT 1 FROM w_event_v2 WHERE epoch = ? AND
      (tx_hash = ? OR substr(event_id, 1, 19) = ?)`)
      .get(epoch, transactionHash, eventId.slice(0, 19)), 'Replayed transaction or event coordinates');
    sql('INSERT INTO w_event_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(epoch, eventId, transactionHash, operationIndex, eventIndex, Number(ledger), evidenceDigest, kind, owner);
  }
  function releaseView(route, row, applied) {
    return { ...scopeOf(route), routeId: route.routeId, releaseId: row.id, amountStroops: row.amount,
      treasury: route.treasury, asset: XLM_SAC, state: row.event_id ? 'released' : 'reserved', applied };
  }
  function totals(row) {
    return { creditedStroops: row.credited, availableStroops: String(available(row)),
      reservedStroops: row.reserved, releasedStroops: row.released };
  }

  return Object.freeze({
    issue(actor, routeId) {
      const route = byTag.get(routeId);
      insist(route && actor === actors.get(route.sponsorId), 'Sponsor consent required to issue a route');
      return atomic(() => {
        running();
        const existing = routeRow(routeId);
        insist(!existing?.retired, 'Route is retired');
        if (!existing) sql('INSERT INTO w_route_v2 (epoch, tag) VALUES (?, ?)').run(epoch, routeId);
        return { version: ROUTE_VERSION, ...scopeOf(route), routeId, source: route.source,
          address: wAddress(pins.receivingContract, routeId), kind: 'deposit-reference', applied: !existing };
      });
    },
    retire(actor, routeId) {
      ownRoute(actor, routeId);
      return atomic(() => {
        const row = requireIssued(routeId, false);
        if (!row.retired) sql('UPDATE w_route_v2 SET retired = 1 WHERE epoch = ? AND tag = ?').run(epoch, routeId);
        return { retired: true, applied: !row.retired };
      });
    },
    stop(actor) {
      insist(actor === creator || actor === operator, 'Route stop authority required');
      sql('UPDATE w_route_epoch_v2 SET stopped = 1 WHERE epoch = ?').run(epoch);
    },
    credit(actor, scope, capture) {
      operating(actor);
      insist(exact(scope, scopeKeys) && scope.projectId === projectId, 'Wrong deposit scope');
      const pinnedCapture = evidence(capture);
      const transfer = readRouteDeposit(pins, pinnedCapture.capture);
      const route = byTag.get(transfer.routeId);
      insist(route && scopeKeys.every(key => scope[key] === route[key]) && transfer.from === route.source,
        'Deposit does not match the approved tag, source or room scope');
      insist(BigInt(transfer.ledger) > BigInt(pins.resetAnchor.ledger), 'Deposit does not follow the opening ledger');
      return atomic(() => {
        running();
        const row = requireIssued(route.routeId);
        record(transfer, pinnedCapture.hash, 'deposit', route.routeId);
        const total = BigInt(row.credited) + BigInt(transfer.amountStroops);
        insist(total <= BigInt(route.limitStroops), 'Deposit exceeds the approved route allocation');
        sql('UPDATE w_route_v2 SET credited = ? WHERE epoch = ? AND tag = ?').run(String(total), epoch, route.routeId);
        return { ...scopeOf(route), routeId: route.routeId, amountStroops: transfer.amountStroops, eventId: transfer.eventId };
      });
    },
    read(actor, routeId) {
      const route = ownRoute(actor, routeId);
      const row = requireIssued(routeId, false);
      return { ...scopeOf(route), routeId, retired: row.retired === 1, ...totals(row) };
    },
    auditCut(actor) {
      operating(actor);
      return atomic(() => {
        const snapshot = new Map();
        for (const row of sql('SELECT * FROM w_route_v2 WHERE epoch = ? ORDER BY tag').iterate(epoch)) {
          const route = byTag.get(row.tag);
          snapshot.set(row.tag, { ...scopeOf(route), routeId: row.tag, sponsorId: route.sponsorId, source: route.source,
            treasury: route.treasury, treasuryRouteId: route.treasuryRouteId, retired: row.retired === 1,
            ...totals(row), deposits: [], releases: [] });
        }
        for (const row of sql(`SELECT owner, event_id AS eventId, tx_hash AS transactionHash, evidence_digest AS digest
          FROM w_event_v2 WHERE epoch = ? AND kind = 'deposit' ORDER BY event_id`).iterate(epoch)) {
          const { owner, ...deposit } = row;
          snapshot.get(owner).deposits.push(deposit);
        }
        for (const row of sql(`SELECT r.tag, r.id AS releaseId, r.amount AS amountStroops,
            r.event_id AS eventId, e.tx_hash AS transactionHash, e.evidence_digest AS digest
          FROM w_release_v2 r LEFT JOIN w_event_v2 e ON e.epoch = r.epoch AND e.event_id = r.event_id
          WHERE r.epoch = ? ORDER BY r.id`).iterate(epoch)) {
          const { tag, ...release } = row;
          snapshot.get(tag).releases.push(release);
        }
        return [...snapshot.values()];
      });
    },
    reserveRelease(actor, request) {
      operating(actor);
      insist(exact(request, releaseKeys), 'Invalid release reservation');
      const { routeId, releaseId, amountStroops } = request;
      insist(validReleaseId(releaseId) && amount(amountStroops), 'Invalid release reservation');
      const approved = approvedReleases.get(releaseId);
      insist(approved && approved.routeId === routeId && approved.amountStroops === amountStroops,
        'Conflicting release reservation: ID, route and amount must match an approved release');
      const route = byTag.get(routeId);
      return atomic(() => {
        const prior = releaseRow(releaseId);
        if (prior) return releaseView(route, prior, false);
        running();
        const row = requireIssued(routeId);
        const units = BigInt(amountStroops);
        insist(available(row) >= units, 'Insufficient available credit for this route');
        const { tip } = sql('SELECT MAX(event_id) AS tip FROM w_event_v2 WHERE epoch = ?').get(epoch);
        sql('INSERT INTO w_release_v2 (epoch, id, tag, amount, after_event) VALUES (?, ?, ?, ?, ?)')
          .run(epoch, releaseId, routeId, amountStroops, tip);
        sql('UPDATE w_route_v2 SET reserved = ? WHERE epoch = ? AND tag = ?')
          .run(String(BigInt(row.reserved) + units), epoch, routeId);
        return releaseView(route, { id: releaseId, amount: amountStroops }, true);
      });
    },
    confirmRelease(actor, releaseId, capture) {
      operating(actor);
      insist(validReleaseId(releaseId), 'Invalid release ID');
      const pinnedCapture = evidence(capture);
      return atomic(() => {
        const release = releaseRow(releaseId);
        insist(release && !release.event_id, 'Release is not reserved or is already confirmed');
        const route = byTag.get(release.tag);
        const transfer = readRouteRelease(pins, pinnedCapture.capture, { releaseId, treasury: route.treasury,
          treasuryRouteId: route.treasuryRouteId, amountStroops: release.amount });
        insist(transfer.eventId.slice(0, 19) > release.after_event.slice(0, 19), 'Release predates its reservation evidence');
        record(transfer, pinnedCapture.hash, 'release', releaseId);
        const row = requireIssued(release.tag, false);
        const units = BigInt(release.amount);
        sql('UPDATE w_release_v2 SET event_id = ? WHERE epoch = ? AND id = ?').run(transfer.eventId, epoch, releaseId);
        sql('UPDATE w_route_v2 SET reserved = ?, released = ? WHERE epoch = ? AND tag = ?')
          .run(String(BigInt(row.reserved) - units), String(BigInt(row.released) + units), epoch, release.tag);
        return releaseView(route, { ...release, event_id: transfer.eventId }, true);
      });
    },
    // A ledger cut is not inferred from routed credits. Compare pool coverage and classic
    // treasury XLM independently; unmatched surplus stays unattributed. A deficit/mismatch
    // stops new work but preserves uncertain reservations for later confirmation.
    reconcile(actor, baseline, snapshot) {
      operating(actor);
      const start = readRouteBalances(pins, evidence(baseline, hash => hash === opening).capture, treasuries.keys(), { openingKeys });
      const current = readRouteBalances(pins, evidence(snapshot).capture, treasuries.keys());
      insist(replay ? BigInt(start.ledger) > BigInt(pins.resetAnchor.ledger) &&
        BigInt(current.ledger) > BigInt(start.ledger) : start.ledger === pins.resetAnchor.ledger,
      'Opening balance does not match the reset anchor');
      return atomic(() => {
        const { first, tip } = sql('SELECT MIN(ledger) AS first, MAX(ledger) AS tip FROM w_event_v2 WHERE epoch = ?').get(epoch);
        insist(Number(current.ledger) >= (tip ?? 0), 'Balance snapshot predates recorded transfers');
        insist(!replay || first === null || first > Number(start.ledger), 'Opening balance snapshot follows a recorded transfer');
        const received = new Map();
        let unreserved = 0n, reserved = 0n;
        for (const row of sql('SELECT * FROM w_route_v2 WHERE epoch = ?').iterate(epoch)) {
          unreserved += available(row);
          reserved += BigInt(row.reserved);
          const { treasury } = byTag.get(row.tag);
          received.set(treasury, (received.get(treasury) ?? 0n) + BigInt(row.released));
        }
        const residual = current.pool - unreserved - reserved;
        const recipients = [...current.treasuries].map(([treasury, observed]) => {
          const openingBalance = start.treasuries.get(treasury);
          const released = received.get(treasury) ?? 0n;
          return { treasury, openingStroops: String(openingBalance), observedStroops: String(observed),
            releasedStroops: String(released), matches: observed - openingBalance === released };
        });
        const holds = residual < start.pool || recipients.some(recipient => !recipient.matches);
        if (holds) sql('UPDATE w_route_epoch_v2 SET stopped = 1 WHERE epoch = ?').run(epoch);
        return { ledger: current.ledger, pool: { openingStroops: String(start.pool), observedStroops: String(current.pool),
          availableStroops: String(unreserved), reservedStroops: String(reserved),
          unattributedStroops: String(residual - start.pool), matches: residual >= start.pool }, recipients };
      });
    },
    close() { db.close(); },
    [Symbol.dispose]() { db.close(); },
  });
}
