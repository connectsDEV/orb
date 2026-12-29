import { routeDigest, ROUTE_VERSION } from './index.mjs';
import { isAccount, isContract, isHash, ledgerNumber, readRouteBalances, readRouteDeposit, readRouteRelease,
  uint, XLM_SAC } from '../../tools/stellar/routes-v2.mjs';

export const ROUTE_AUDIT_VERSION = 'bagle/sponsor-routes/audit/v1';
const scope = ['projectId', 'gameId', 'campaignId', 'roomId'];
const totals = ['creditedStroops', 'availableStroops', 'reservedStroops', 'releasedStroops'];
const id = text => typeof text === 'string' && text.length > 0 && text.length <= 256 && text.trim() === text && !text.includes('\0');
const units = text => uint(text, 127) && text !== '0';

function requireAudit(condition, reason) {
  if (!condition) throw new Error(`Route audit: ${reason}`);
}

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
  const { projectId, pins, routes, deposits, releases } = plan;
  requireAudit(plan.version === ROUTE_AUDIT_VERSION && plan.source === 'synthetic-offline' &&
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
    byRoute.set(route.routeId, { route, credited: 0n, reserved: 0n, released: 0n });
    treasuries.set(route.treasury, 0n);
  }

  const start = readRouteBalances(pins, pinned(opening, plan.openingDigest), treasuries.keys());
  const closingCapture = pinned(closing, plan.closingDigest);
  const end = readRouteBalances(pins, closingCapture, treasuries.keys());
  requireAudit(start.ledger === pins.resetAnchor.ledger, 'opening cut does not match the reset anchor');

  const expectedCaptures = new Map(), releaseIds = new Set();
  for (const deposit of deposits) {
    const row = byRoute.get(deposit?.routeId);
    requireAudit(row && units(deposit.amountStroops) && isHash(deposit.digest) && !expectedCaptures.has(deposit.digest),
      'invalid or repeated expected deposit');
    expectedCaptures.set(deposit.digest, { row, entry: deposit, deposit: true });
  }
  for (const release of releases) {
    const row = byRoute.get(release?.routeId);
    requireAudit(row && typeof release.releaseId === 'string' && /^[a-f0-9]{32}$/.test(release.releaseId) &&
      !releaseIds.has(release.releaseId) && units(release.amountStroops) &&
      (release.digest === null || (isHash(release.digest) && !expectedCaptures.has(release.digest))),
    'invalid or repeated expected release');
    releaseIds.add(release.releaseId);
    if (release.digest === null) row.reserved += BigInt(release.amountStroops);
    else expectedCaptures.set(release.digest, { row, entry: release, deposit: false });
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
    requireAudit(Number(transfer.ledger) > Number(start.ledger) && Number(transfer.ledger) <= Number(end.ledger) &&
      Number(capture.chain.evidenceLedger) <= Number(end.ledger) && (capture.chain.evidenceLedger !== end.ledger ||
        capture.chain.evidenceLedgerHash === closingCapture.chain.evidenceLedgerHash),
    'transfer evidence is outside the reviewed ledger cut');
    requireAudit(!transactions.has(transfer.transactionHash) && !positions.has(position), 'transfer transaction or position replay');
    transactions.add(transfer.transactionHash);
    positions.add(position);
    transfers.push({ row, entry, deposit, digest, transfer });
  }

  const evidence = [];
  transfers.sort((a, b) => a.transfer.eventId < b.transfer.eventId ? -1 : 1);
  for (const { row, entry, deposit, digest, transfer } of transfers) {
    const amount = BigInt(entry.amountStroops);
    if (deposit) row.credited += amount;
    else {
      row.released += amount;
      requireAudit(row.released <= row.credited, 'release exceeds preceding expected deposits');
      const { treasury } = row.route;
      treasuries.set(treasury, treasuries.get(treasury) + amount);
    }
    evidence.push({ kind: deposit ? 'deposit' : 'release', routeId: entry.routeId, amountStroops: entry.amountStroops,
      ...(deposit ? {} : { releaseId: entry.releaseId }), digest, transactionHash: transfer.transactionHash, eventId: transfer.eventId });
  }

  const observedRoutes = new Map();
  for (const row of allocations) {
    requireAudit(row && byRoute.has(row.routeId) && !observedRoutes.has(row.routeId) &&
      scope.every(key => id(row[key])) && totals.every(key => uint(row[key], 127)) && typeof row.retired === 'boolean',
    'invalid, unexpected or repeated SDK route snapshot');
    observedRoutes.set(row.routeId, row);
  }
  let allocated = 0n, reservedTotal = 0n;
  const allocationChecks = [];
  for (const { route, credited, reserved, released } of byRoute.values()) {
    const available = credited - reserved - released;
    requireAudit(available >= 0n, 'expected reservations exceed routed credit');
    allocated += available;
    reservedTotal += reserved;
    const expected = { projectId, gameId: route.gameId, campaignId: route.campaignId, roomId: route.roomId, retired: route.retired,
      creditedStroops: String(credited), availableStroops: String(available), reservedStroops: String(reserved), releasedStroops: String(released) };
    const row = observedRoutes.get(route.routeId);
    const observed = row ? Object.fromEntries(Object.keys(expected).map(key => [key, row[key]])) : null;
    const matches = row !== undefined && Object.keys(expected).every(key => expected[key] === observed[key]);
    allocationChecks.push({ routeId: route.routeId, sponsorId: route.sponsorId, expected, observed, matches });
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
