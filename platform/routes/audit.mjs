import { routeDigest, ROUTE_VERSION, ROUTE_FIXTURE_SOURCE, ROUTE_EXPORT_SOURCE } from './index.mjs';
import { isAccount, isContract, isHash, ledgerNumber, readRouteBalances, readRouteDeposit, readRouteRelease,
  uint, XLM_SAC } from '../../tools/stellar/routes-v2.mjs';

export const ROUTE_AUDIT_VERSION = 'bagle/sponsor-routes/audit/v1';
const scope = ['projectId', 'gameId', 'campaignId', 'roomId'];
const totals = ['creditedStroops', 'availableStroops', 'reservedStroops', 'releasedStroops'];
const eventKeys = ['eventId', 'transactionHash', 'digest'];
const releaseKeys = ['releaseId', 'amountStroops', ...eventKeys];
const eventId = value => typeof value === 'string' && /^[0-9]{19}-[0-9]{10}$/.test(value);
const releaseId = value => typeof value === 'string' && /^[0-9a-f]{32}$/.test(value);
const id = text => typeof text === 'string' && text.length > 0 && text.length <= 256 && text.trim() === text && !text.includes('\0');
const units = text => uint(text, 127) && text !== '0';

function requireAudit(condition, reason) {
  if (!condition) throw new Error(`Route audit: ${reason}`);
}

const pick = (row, keys) => Object.fromEntries(keys.map(key => [key, row[key]]));
const sameFields = (expected, observed) => Object.keys(expected).every(key => expected[key] === observed[key]);

function compareRecords(expected, observed, key) {
  const actual = new Map(observed.map(record => [record[key], record]));
  return actual.size === observed.length && expected.length === observed.length &&
    expected.every(record => actual.has(record[key]) && sameFields(record, actual.get(record[key])));
}

const validEvent = record => record && eventId(record.eventId) && isHash(record.transactionHash) && isHash(record.digest);
const validRelease = record => record && releaseId(record.releaseId) && units(record.amountStroops) &&
  (eventKeys.every(key => record[key] === null) || validEvent(record));

function pinned(value, digest) {
  const text = JSON.stringify(value);
  requireAudit(typeof text === 'string' && isHash(digest), 'missing evidence pin');
  const snapshot = JSON.parse(text);
  requireAudit(routeDigest(snapshot) === digest, 'evidence differs from the independent pin');
  return snapshot;
}

/** Compare one complete SDK allocation cut to an independently pinned offline manifest and ledger evidence. */
export function auditSponsorRoutes({ manifest, approvedDigest, opening, closing, captures, allocations }) {
  const plan = pinned(manifest, approvedDigest);
  const { projectId, pins, routes, deposits, releases, openingKeys } = plan;
  const live = plan.source === ROUTE_EXPORT_SOURCE;
  requireAudit(plan.version === ROUTE_AUDIT_VERSION &&
    (live ? Array.isArray(openingKeys) : plan.source === ROUTE_FIXTURE_SOURCE && openingKeys === undefined) &&
    plan.routeVersion === ROUTE_VERSION && id(projectId) && isContract(pins?.receivingContract) &&
    pins.receivingContract !== XLM_SAC && isAccount(pins.authority) && isHash(pins.receiverCodeHash) &&
    ledgerNumber(pins.resetAnchor?.ledger) && isHash(pins.resetAnchor.ledgerHash) &&
    Array.isArray(routes) && routes.length > 0 && Array.isArray(deposits) && Array.isArray(releases) &&
    Array.isArray(captures) && Array.isArray(allocations), 'invalid offline audit manifest or cut');

  const byRoute = new Map(), treasuries = new Map();
  for (const route of routes) {
    requireAudit(route && uint(route.routeId, 64) && !byRoute.has(route.routeId) &&
      ['sponsorId', ...scope.slice(1)].every(key => id(route[key])) && (isAccount(route.source) || isContract(route.source)) &&
      ![pins.receivingContract, XLM_SAC].includes(route.source) && isAccount(route.treasury) && uint(route.treasuryRouteId, 64) &&
      typeof route.retired === 'boolean', 'invalid or repeated expected route');
    byRoute.set(route.routeId, { route, credited: 0n, reserved: 0n, released: 0n, deposits: [], releases: [] });
    treasuries.set(route.treasury, 0n);
  }

  const openingCapture = pinned(opening, plan.openingDigest);
  const start = readRouteBalances(pins, openingCapture, treasuries.keys(), { openingKeys });
  const closingCapture = pinned(closing, plan.closingDigest);
  const end = readRouteBalances(pins, closingCapture, treasuries.keys());
  requireAudit(live ? Number(start.ledger) > Number(pins.resetAnchor.ledger) && Number(end.ledger) > Number(start.ledger) :
    start.ledger === pins.resetAnchor.ledger, 'opening cut does not match the reset anchor');
  const ledgerHashes = new Map([[start.ledger, openingCapture.chain.evidenceLedgerHash], [end.ledger, closingCapture.chain.evidenceLedgerHash]]);

  const expectedCaptures = new Map(), releaseIds = new Set();
  for (const deposit of deposits) {
    const row = byRoute.get(deposit?.routeId);
    requireAudit(row && units(deposit.amountStroops) && isHash(deposit.digest) && !expectedCaptures.has(deposit.digest),
      'invalid or repeated expected deposit');
    expectedCaptures.set(deposit.digest, { row, entry: deposit, deposit: true });
  }
  for (const release of releases) {
    const row = byRoute.get(release?.routeId);
    requireAudit(row && releaseId(release.releaseId) &&
      !releaseIds.has(release.releaseId) && units(release.amountStroops) &&
      (release.digest === null || (isHash(release.digest) && !expectedCaptures.has(release.digest))),
    'invalid or repeated expected release');
    releaseIds.add(release.releaseId);
    if (release.digest === null) {
      row.reserved += BigInt(release.amountStroops);
      row.releases.push({ releaseId: release.releaseId, amountStroops: release.amountStroops,
        eventId: null, transactionHash: null, digest: null });
    } else expectedCaptures.set(release.digest, { row, entry: release, deposit: false });
  }
  requireAudit(captures.length === expectedCaptures.size, 'incomplete or unexpected transfer evidence');

  const transfers = [], transactions = new Set(), positions = new Set();
  for (const raw of captures) {
    const text = JSON.stringify(raw);
    requireAudit(typeof text === 'string', 'missing transfer evidence');
    const capture = JSON.parse(text);
    const digest = routeDigest(capture);
    const expected = expectedCaptures.get(digest);
    requireAudit(expected, 'unexpected or repeated transfer evidence');
    expectedCaptures.delete(digest);
    const { row, entry, deposit } = expected;
    const { route } = row;
    const transfer = deposit ? readRouteDeposit(pins, capture) : readRouteRelease(pins, capture, {
      releaseId: entry.releaseId, treasury: route.treasury, treasuryRouteId: route.treasuryRouteId, amountStroops: entry.amountStroops,
    });
    const position = transfer.eventId.slice(0, 19);
    requireAudit(transfer.amountStroops === entry.amountStroops && (!deposit ||
      (transfer.routeId === route.routeId && transfer.from === route.source)), 'transfer does not match its expected allocation');
    const { evidenceLedger, evidenceLedgerHash } = capture.chain;
    requireAudit(Number(transfer.ledger) > Number(start.ledger) && Number(transfer.ledger) <= Number(end.ledger) &&
      Number(evidenceLedger) <= Number(end.ledger), 'transfer evidence is outside the reviewed ledger cut');
    const knownHash = ledgerHashes.get(evidenceLedger);
    requireAudit(knownHash === undefined || knownHash === evidenceLedgerHash, 'conflicting hashes for one evidence ledger');
    ledgerHashes.set(evidenceLedger, evidenceLedgerHash);
    requireAudit(!transactions.has(transfer.transactionHash) && !positions.has(position), 'transfer transaction or position replay');
    transactions.add(transfer.transactionHash);
    positions.add(position);
    transfers.push({ row, entry, deposit, digest, transfer });
  }

  const evidence = [];
  transfers.sort((a, b) => a.transfer.eventId < b.transfer.eventId ? -1 : 1);
  for (const { row, entry, deposit, digest, transfer } of transfers) {
    const amount = BigInt(entry.amountStroops);
    const verified = { eventId: transfer.eventId, transactionHash: transfer.transactionHash, digest };
    if (deposit) {
      row.credited += amount;
      row.deposits.push(verified);
    } else {
      row.releases.push({ releaseId: entry.releaseId, amountStroops: entry.amountStroops, ...verified });
      row.released += amount;
      requireAudit(row.released <= row.credited, 'release exceeds preceding expected deposits');
      const { treasury } = row.route;
      treasuries.set(treasury, treasuries.get(treasury) + amount);
    }
    evidence.push({ kind: deposit ? 'deposit' : 'release', routeId: entry.routeId, amountStroops: entry.amountStroops,
      ...(deposit ? {} : { releaseId: entry.releaseId }), ...verified });
  }

  const observedRoutes = new Map();
  for (const row of allocations) {
    requireAudit(row && byRoute.has(row.routeId) && !observedRoutes.has(row.routeId) &&
      scope.every(key => id(row[key])) && totals.every(key => uint(row[key], 127)) && typeof row.retired === 'boolean' &&
      id(row.sponsorId) && (isAccount(row.source) || isContract(row.source)) && isAccount(row.treasury) && uint(row.treasuryRouteId, 64) &&
      Array.isArray(row.deposits) && row.deposits.every(validEvent) && Array.isArray(row.releases) && row.releases.every(validRelease),
    'invalid, unexpected or repeated SDK route snapshot');
    observedRoutes.set(row.routeId, row);
  }
  let allocated = 0n, reservedTotal = 0n;
  const allocationChecks = [];
  for (const { route, credited, reserved, released, deposits, releases } of byRoute.values()) {
    const available = credited - reserved - released;
    requireAudit(available >= 0n, 'expected reservations exceed routed credit');
    allocated += available;
    reservedTotal += reserved;
    const expected = { projectId, gameId: route.gameId, campaignId: route.campaignId, roomId: route.roomId, retired: route.retired,
      sponsorId: route.sponsorId, source: route.source, treasury: route.treasury, treasuryRouteId: route.treasuryRouteId,
      creditedStroops: String(credited), availableStroops: String(available), reservedStroops: String(reserved), releasedStroops: String(released) };
    const row = observedRoutes.get(route.routeId);
    const observed = row ? pick(row, Object.keys(expected)) : null;
    const observedDeposits = row ? row.deposits.map(record => pick(record, eventKeys)) : [];
    const observedReleases = row ? row.releases.map(record => pick(record, releaseKeys)) : [];
    const depositCheck = { expected: deposits, observed: observedDeposits, matches: compareRecords(deposits, observedDeposits, 'eventId') };
    const releaseCheck = { expected: releases, observed: observedReleases, matches: compareRecords(releases, observedReleases, 'releaseId') };
    const matches = observed !== null && sameFields(expected, observed) && depositCheck.matches && releaseCheck.matches;
    allocationChecks.push({ routeId: route.routeId, sponsorId: route.sponsorId, expected, observed, deposits: depositCheck,
      releases: releaseCheck, matches });
  }
  const surplus = end.pool - start.pool - allocated - reservedTotal;
  const pool = { openingStroops: String(start.pool), observedStroops: String(end.pool), availableStroops: String(allocated),
    reservedStroops: String(reservedTotal), unattributedStroops: String(surplus), matches: surplus >= 0n };
  const recipients = [...treasuries].map(([treasury, released]) => {
    const initial = start.treasuries.get(treasury), balance = end.treasuries.get(treasury);
    return { treasury, openingStroops: String(initial), observedStroops: String(balance), releasedStroops: String(released),
      matches: balance - initial === released };
  });
  return { matches: pool.matches && recipients.every(row => row.matches) && allocationChecks.every(row => row.matches),
    manifestDigest: approvedDigest, ledger: end.ledger, pool, recipients, allocations: allocationChecks, evidence };
}
