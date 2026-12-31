import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openSponsorRoutes, routeDigest, ROUTE_VERSION } from '@bagle/sponsor-routes';
import { ROUTE_AUDIT_VERSION } from '@bagle/sponsor-routes/audit';
import { routeFixture } from '../../tools/stellar/routes-v2-fixture.mjs';
import { auditRouteRpcExport, ROUTE_RPC_AUDIT_VERSION } from './rpc-audit.mjs';

const { xdr } = createRequire(new URL('../../tools/stellar/package.json', import.meta.url))('@stellar/stellar-sdk');
const time = '1798329600';
const closedAt = '2026-12-27T00:00:00Z';

function fixture(t) {
  const f = routeFixture();
  const release = f.release(99);
  const receiverEntries = release.entries.slice(0, 2);
  const sources = [f.sourceA, f.sourceB, f.sourceA];
  const deposits = [f.deposit(90, sources[0], f.w('0'), 1000), f.deposit(90, sources[1], f.w('1'), 1000, { position: 2n }),
    f.deposit(92, sources[2], f.w('2'), 250)].map(capture => ({ ...capture, entries: receiverEntries }));
  const routes = sources.map((source, i) => ({ routeId: String(i), sponsorId: i === 1 ? 'B' : 'A',
    gameId: 'game', campaignId: i === 2 ? 'second' : 'first', roomId: ['north', 'south', 'west'][i], source,
    treasury: i === 2 ? f.otherTreasury : f.treasury, treasuryRouteId: i === 2 ? f.otherTreasuryRouteId : f.treasuryRouteId,
    limitStroops: '1500' }));
  const captures = [...deposits, release];
  const startLedger = Number(f.pins.resetAnchor.ledger);
  const opening = f.balances(startLedger, 25, 3000, 4500);
  const closing = f.balances(100, 2500, 3100, 4500);
  const late = f.deposit(95, f.sourceB, f.w('1'), 325);
  const confirmed = { routeId: '0', releaseId: f.releaseId, amountStroops: '100' };
  const reserved = { routeId: '1', releaseId: 'ab'.repeat(16), amountStroops: '50' };
  const approval = { version: ROUTE_VERSION, source: 'synthetic-offline', projectId: 'project', expiresAt: Number.MAX_SAFE_INTEGER,
    pins: f.pins, routes, opening: routeDigest(opening), captures: [...captures, late].map(routeDigest), releases: [confirmed, reserved] };
  const manifest = { version: ROUTE_AUDIT_VERSION, routeVersion: ROUTE_VERSION, source: 'synthetic-offline', projectId: 'project',
    pins: f.pins, openingDigest: routeDigest(opening), closingDigest: routeDigest(closing),
    routes: routes.map(({ limitStroops, ...route }, i) => ({ ...route, retired: i === 1 })),
    deposits: deposits.map((capture, i) => ({ routeId: String(i), amountStroops: i === 2 ? '250' : '1000', digest: routeDigest(capture) })),
    releases: [{ ...confirmed, digest: routeDigest(release) }, { ...reserved, digest: null }] };

  const folder = mkdtempSync(join(tmpdir(), 'bagle-route-rpc-audit-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const operator = {}, authority = {}, a = {}, b = {};
  const sponsors = new Map([['A', a], ['B', b]]);
  using book = openSponsorRoutes({ path: join(folder, 'routes.sqlite'), approval, approvedDigest: routeDigest(approval) },
    { creator: authority, operator, sponsors });
  const scope = ({ gameId, campaignId, roomId }) => ({ projectId: 'project', gameId, campaignId, roomId });
  for (const [i, route] of routes.entries()) {
    book.issue(sponsors.get(route.sponsorId), route.routeId);
    book.credit(operator, scope(route), deposits[i]);
  }
  book.reserveRelease(operator, confirmed);
  book.reserveRelease(operator, reserved);
  book.retire(b, '1');
  assert.throws(() => book.credit(operator, scope(routes[1]), late), /retired/);
  book.confirmRelease(operator, confirmed.releaseId, release);
  const allocations = book.auditCut(operator);

  const wire = result => ({ jsonrpc: '2.0', id: 1, result });
  const window = { oldestLedger: startLedger, latestLedger: 100 };
  function state({ chain, entries }) {
    return wire({ latestLedger: Number(chain.evidenceLedger), entries: entries.map(({ keyXdr, entryXdr, lastModifiedLedger }) =>
      ({ key: keyXdr, xdr: entryXdr, lastModifiedLedgerSeq: Number(lastModifiedLedger) })) });
  }
  function exported(capture, applicationOrder = 1) {
    const { transaction: tx, coordinates, chain } = capture;
    const ledger = Number(tx.ledger);
    const meta = xdr.TransactionMeta.fromXDR(tx.metaXdr, 'base64').value;
    const transferEvent = meta.operations[0].events[coordinates[0].eventIndex].body.v0;
    return { transaction: wire({ ...window, status: 'SUCCESS', feeBump: false, txHash: tx.hash, ledger, applicationOrder, createdAt: time,
      envelopeXdr: tx.envelopeXdr, resultXdr: tx.resultXdr, resultMetaXdr: tx.metaXdr }),
    events: wire({ ...window, cursor: `${String((BigInt(ledger + 1) << 32n) - 1n).padStart(19, '0')}-4294967295`,
      events: [{ id: coordinates[0].eventId, type: 'contract', contractId: chain.xlmSac, txHash: tx.hash, ledger,
        transactionIndex: applicationOrder, operationIndex: 0, ledgerClosedAt: closedAt,
        inSuccessfulContractCall: true, topic: transferEvent.topics.map(topic => topic.toXDR('base64')),
        value: transferEvent.data.toXDR('base64') }] }), entries: state(capture) };
  }
  const transfers = captures.map((capture, i) => exported(capture, i === 1 ? 2 : 1));
  const sameLedger = [transfers[0].events.result.events[0], transfers[1].events.result.events[0]];
  // Both pages cover the whole ledger, not only the transaction they are paired with.
  transfers[0].events.result.events = sameLedger;
  transfers[1].events.result.events = structuredClone(sameLedger);
  const archive = { source: 'local-fixture', network: wire({ passphrase: opening.chain.networkPassphrase }),
    ledgers: [opening, deposits[0], deposits[2], release, closing].map(({ chain }) => wire({ ...window, ledgers: [
      { sequence: Number(chain.evidenceLedger), hash: chain.evidenceLedgerHash, ledgerCloseTime: time },
    ] })), opening: state(opening), closing: state(closing), transfers };
  const review = { version: ROUTE_RPC_AUDIT_VERSION, source: archive.source, candidateRevision: '0059f20c593ba5e44053eebe34253a8f193e2093',
    captureRef: 'unsigned route serialization fixture', archiveDigest: routeDigest(archive), auditManifestDigest: routeDigest(manifest),
    transactions: captures.map(({ chain, transaction, coordinates }, i) => ({ captureDigest: routeDigest(captures[i]),
      transactionHash: transaction.hash, ledger: Number(transaction.ledger), ledgerHash: chain.evidenceLedgerHash,
      eventId: coordinates[0].eventId })) };
  function audit({ data = archive, pins = review, cut = allocations } = {}) {
    // Re-pin changed raw bytes in negative tests so they exercise evidence validation, not the archive digest check.
    const selected = data === archive ? pins : { ...pins, archiveDigest: routeDigest(data) };
    return auditRouteRpcExport({ archive: data, review: selected, reviewDigest: routeDigest(selected), manifest, allocations: cut });
  }
  return { archive, audit, review, allocations, manifest, f, exported, receiverEntries };
}

test('raw unsigned Testnet-format XDR joins the actual SDK cut without promoting the local fixture', t => {
  const { audit, review, f } = fixture(t);
  const result = audit();
  assert.equal(result.matches, true);
  assert.equal(result.provenance.status, 'local-fixture-only');
  assert.equal(result.provenance.ledgerInclusion, 'not-established');
  assert.equal(result.pool.unattributedStroops, '325');
  assert.deepEqual(result.allocations.map(row => [row.sponsorId, row.expected.campaignId, row.expected.roomId,
    row.expected.availableStroops]), [['A', 'first', 'north', '900'], ['B', 'first', 'south', '950'], ['A', 'second', 'west', '250']]);
  assert.deepEqual(result.evidence.map(row => [row.kind, row.routeId, row.transactionHash, row.eventId]),
    review.transactions.map(({ transactionHash, eventId }, i) => [i === 3 ? 'release' : 'deposit', String(i % 3), transactionHash, eventId]));
  assert.deepEqual(result.evidence.at(-1).releaseId, f.releaseId);
  assert.equal(result.recipients[0].releasedStroops, '100');
});

test('equal-amount replacement, false transaction position and replay do not satisfy the independently pinned identities', t => {
  const { archive, audit, f, exported, receiverEntries } = fixture(t);
  const replace = change => {
    const data = structuredClone(archive);
    change(data);
    return () => audit({ data });
  };
  const later = f.deposit(90, f.sourceA, f.w('0'), 1000, { position: 3n, shiftEvent: true });
  assert.throws(replace(data => { data.transfers[0] = exported({ ...later, entries: receiverEntries }, 3); }), /event identit/i);
  assert.throws(replace(data => { data.transfers[0] = data.transfers[1]; }), /replay/i);
  assert.throws(replace(data => { data.transfers[3] = exported(f.release(99, { id: 'ab'.repeat(16) })); }), /reviewed transaction/i);
  assert.throws(replace(data => { data.transfers[0].transaction.result.applicationOrder = 2; }), /event/i);
  assert.throws(replace(data => { data.transfers[0].events.result.events[0].transactionIndex = 2; }), /event/i);
  assert.throws(replace(data => { data.transfers[0].events.result.events[0].ledgerClosedAt = '2026-12-27T00:00:00.001Z'; }), /event/i);
  assert.throws(replace(data => { data.transfers[0].events.result.events[0].ledgerClosedAt = '2026-12-27'; }), /event/i);
  assert.throws(replace(data => { data.transfers[0].events.result.events[0].value = data.transfers[2].events.result.events[0].value; }), /event/i);
});

test('missing, failed, stale or inconsistent exported replies and ledger state are rejected', t => {
  const { archive, audit } = fixture(t);
  for (const [change, error] of [
    [a => a.transfers.pop(), /incomplete/i],
    [a => { a.transfers[0].events.result.events = []; }, /missing.*event/i],
    [a => { a.transfers[1].events.result.events.shift(); }, /conflicting complete event pages/i],
    [a => { a.transfers[0].events.result.cursor = a.transfers[0].events.result.events[0].id; }, /complete.*events/i],
    [a => { a.transfers[0].events.result.oldestLedger = 91; }, /events.*history/i],
    [a => { a.transfers[0].events.result.events[0].inSuccessfulContractCall = false; }, /event/i],
    [a => { a.transfers[0].transaction.result.status = 'NOT_FOUND'; }, /transaction/i],
    [a => { a.transfers[0].transaction.result.status = 'FAILED'; }, /success/i],
    [a => { a.transfers[0].transaction.result.resultXdr = new xdr.TransactionResult({ feeCharged: 1n,
      ext: xdr.TransactionResultExt.v0(), result: xdr.TransactionResultResult.txBadSeq() }).toXDR('base64'); }, /txSuccess/i],
    [a => { a.transfers[0].transaction.result.resultMetaXdr = a.transfers[2].transaction.result.resultMetaXdr; }, /operation events/i],
    [a => { a.transfers[0].transaction.result.envelopeXdr = a.transfers[2].transaction.result.envelopeXdr; }, /hash mismatch/i],
    [a => { a.transfers[0].entries.result.entries.pop(); }, /snapshot/i],
    [a => { a.transfers[0].entries.result.entries[0].lastModifiedLedgerSeq = 91; }, /snapshot/i],
    [a => {
      const code = a.transfers[0].entries.result.entries[1];
      const { value } = xdr.LedgerEntryData.fromXDR(code.xdr, 'base64');
      code.xdr = xdr.LedgerEntryData.contractCode(new xdr.ContractCodeEntry({ ...value, code: Buffer.alloc(8) })).toXDR('base64');
    }, /contract code bytes/i],
    [a => { a.transfers[3].entries.result.entries.pop(); }, /snapshot/i],
    [a => { a.ledgers[0].result.ledgers[0].hash = '00'.repeat(32); }, /reset/i],
    [a => { a.ledgers[1].result.ledgers[0].hash = '00'.repeat(32); }, /reviewed ledger/i],
    [a => { a.network.result.passphrase = 'public'; }, /network/i],
    [a => { a.source = 'exported-testnet-rpc'; }, /source/i],
    [a => { a.closing = { jsonrpc: '2.0', id: 1, error: { code: -32603 } }; }, /getLedgerEntries/i],
  ]) {
    const data = structuredClone(archive);
    change(data);
    assert.throws(() => audit({ data }), error);
  }
});

test('a changed independent pin or same-value swapped book identity cannot pass the operator audit', t => {
  const { archive, audit, review, manifest, allocations } = fixture(t);
  assert.throws(() => auditRouteRpcExport({ archive, review: { ...review, candidateRevision: '2'.repeat(40) },
    reviewDigest: routeDigest(review), manifest, allocations }), /independent review pin/i);
  const altered = structuredClone(archive);
  altered.closing.result.entries.reverse();
  assert.throws(() => auditRouteRpcExport({ archive: altered, review, reviewDigest: routeDigest(review), manifest, allocations }), /export digest/i);
  const cut = structuredClone(allocations);
  [cut[0].deposits, cut[1].deposits] = [cut[1].deposits, cut[0].deposits];
  const result = audit({ cut });
  assert.equal(result.matches, false);
  assert.equal(result.pool.matches, true);
  assert.equal(result.recipients.every(row => row.matches), true);
  assert.deepEqual(result.allocations.map(row => row.deposits.matches), [false, false, true]);
});
