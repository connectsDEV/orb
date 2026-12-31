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

const { Address, hash, nativeToScVal, xdr } = createRequire(new URL('../../tools/stellar/package.json', import.meta.url))('@stellar/stellar-sdk');
const time = 1798329600;
const closeTime = ledger => time + Math.min(ledger, 99);
const closedAt = seconds => new Date(Number(seconds) * 1000).toISOString().replace('.000Z', 'Z');
const zeroHash = Buffer.alloc(32);

function ledgerAnchor(sequence, seconds = closeTime(sequence), fraction = sequence === 100 ? 200 : 100, protocol = 30) {
  // The fixture supplies only the XDR shape, not consensus signatures. A null fraction selects the legacy arm.
  const lcValueSignature = new xdr.LedgerCloseValueSignature({
    nodeId: xdr.PublicKey.publicKeyTypeEd25519(zeroHash), signature: Buffer.alloc(0),
  });
  const ext = fraction === null ? xdr.StellarValueExt.stellarValueSigned(lcValueSignature) :
    xdr.StellarValueExt.stellarValueSignedMs(new xdr.StellarValueSignedMsValue({
      closeTimeMs: BigInt(seconds) * 1000n + BigInt(fraction), lcValueSignature,
    }));
  const header = new xdr.LedgerHeader({ ledgerVersion: protocol, ledgerSeq: sequence, previousLedgerHash: zeroHash,
    txSetResultHash: zeroHash, bucketListHash: zeroHash,
    scpValue: new xdr.StellarValue({ txSetHash: zeroHash, closeTime: BigInt(seconds), upgrades: [], ext }),
    totalCoins: 0n, feePool: 0n, inflationSeq: 0, idPool: 0n, baseFee: 100, baseReserve: 5000000, maxTxSetSize: 1000,
    skipList: Array(4).fill(zeroHash), ext: xdr.LedgerHeaderExt.v0() });
  const digest = Buffer.from(hash(header.toXDR()));
  const history = new xdr.LedgerHeaderHistoryEntry({ hash: digest, header, ext: xdr.LedgerHeaderHistoryEntryExt.v0() });
  return { sequence, hash: digest.toString('hex'), ledgerCloseTime: String(seconds), headerXdr: history.toXDR('base64') };
}

function fixture(t, { resetLedger, thirdLedger = 92, makeAnchor = ledgerAnchor } = {}) {
  const f = routeFixture();
  const startLedger = resetLedger ?? Number(f.pins.resetAnchor.ledger);
  const sequences = [startLedger, 90, thirdLedger, 99, 100];
  const anchors = new Map([...sequences, 95].map(ledger => [ledger, makeAnchor(ledger)]));
  const anchorSeconds = ledger => anchors.get(ledger).ledgerCloseTime;
  const resetAnchor = { ledger: String(startLedger), ledgerHash: anchors.get(startLedger).hash };
  const pins = { ...f.pins, resetAnchor };
  function bound(capture) {
    return { ...capture, chain: { ...capture.chain, resetAnchor,
      evidenceLedgerHash: anchors.get(Number(capture.chain.evidenceLedger)).hash } };
  }
  const release = bound(f.release(99));
  const receiverEntries = release.entries.slice(0, 2);
  const sources = [f.sourceA, f.sourceB, f.sourceA];
  const deposits = [f.deposit(90, sources[0], f.w('0'), 1000), f.deposit(90, sources[1], f.w('1'), 1000, { position: 2n }),
    f.deposit(thirdLedger, sources[2], f.w('2'), 250)].map(capture => bound({ ...capture, entries: receiverEntries }));
  const routes = sources.map((source, i) => ({ routeId: String(i), sponsorId: i === 1 ? 'B' : 'A',
    gameId: 'game', campaignId: i === 2 ? 'second' : 'first', roomId: ['north', 'south', 'west'][i], source,
    treasury: i === 2 ? f.otherTreasury : f.treasury, treasuryRouteId: i === 2 ? f.otherTreasuryRouteId : f.treasuryRouteId,
    limitStroops: '1500' }));
  const captures = [...deposits, release];
  const opening = bound(f.balances(startLedger, 25, 3000, 4500));
  const closing = bound(f.balances(100, 2500, 3100, 4500));
  const late = bound(f.deposit(95, f.sourceB, f.w('1'), 325));
  const confirmed = { routeId: '0', releaseId: f.releaseId, amountStroops: '100' };
  const reserved = { routeId: '1', releaseId: 'ab'.repeat(16), amountStroops: '50' };
  const approval = { version: ROUTE_VERSION, source: 'synthetic-offline', projectId: 'project', expiresAt: Number.MAX_SAFE_INTEGER,
    pins, routes, opening: routeDigest(opening), captures: [...captures, late].map(routeDigest), releases: [confirmed, reserved] };
  const manifest = { version: ROUTE_AUDIT_VERSION, routeVersion: ROUTE_VERSION, source: 'synthetic-offline', projectId: 'project',
    pins, openingDigest: routeDigest(opening), closingDigest: routeDigest(closing),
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
  const window = { oldestLedger: startLedger, latestLedger: 100,
    oldestLedgerCloseTime: Number(anchorSeconds(startLedger)), latestLedgerCloseTime: Number(anchorSeconds(100)) };
  const stringWindow = { ...window, oldestLedgerCloseTime: String(window.oldestLedgerCloseTime),
    latestLedgerCloseTime: String(window.latestLedgerCloseTime) };
  function state({ chain, entries }) {
    return wire({ latestLedger: Number(chain.evidenceLedger), entries: entries.map(({ keyXdr, entryXdr, lastModifiedLedger }) =>
      ({ key: keyXdr, xdr: entryXdr, lastModifiedLedgerSeq: Number(lastModifiedLedger) })) });
  }
  function exported(capture, applicationOrder = 1) {
    const { transaction: tx, coordinates, chain } = capture;
    const ledger = Number(tx.ledger);
    const meta = xdr.TransactionMeta.fromXDR(tx.metaXdr, 'base64').value;
    const transferEvent = meta.operations[0].events[coordinates[0].eventIndex].body.v0;
    return { transaction: wire({ ...stringWindow, status: 'SUCCESS', feeBump: false, txHash: tx.hash, ledger, applicationOrder,
      createdAt: anchorSeconds(ledger), envelopeXdr: tx.envelopeXdr, resultXdr: tx.resultXdr, resultMetaXdr: tx.metaXdr }),
    events: wire({ ...stringWindow, cursor: `${String((BigInt(ledger + 1) << 32n) - 1n).padStart(19, '0')}-4294967295`,
      events: [{ id: coordinates[0].eventId, type: 'contract', contractId: chain.xlmSac, txHash: tx.hash, ledger,
        transactionIndex: applicationOrder, operationIndex: 0, ledgerClosedAt: closedAt(anchorSeconds(ledger)),
        inSuccessfulContractCall: true, topic: transferEvent.topics.map(topic => topic.toXDR('base64')),
        value: transferEvent.data.toXDR('base64') }] }), entries: state(capture) };
  }
  const transfers = captures.map((capture, i) => exported(capture, i === 1 ? 2 : 1));
  const sameLedger = [transfers[0].events.result.events[0], transfers[1].events.result.events[0]];
  // Both pages cover the whole ledger, not only the transaction they are paired with.
  transfers[0].events.result.events = sameLedger;
  transfers[1].events.result.events = structuredClone(sameLedger);
  const archive = { source: 'local-fixture', network: wire({ passphrase: opening.chain.networkPassphrase }),
    ledgers: sequences.map(sequence => wire({ ...window, cursor: String(sequence),
      ledgers: [anchors.get(sequence)] })), opening: state(opening), closing: state(closing), transfers };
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
  function replace(change) {
    const data = structuredClone(archive);
    change(data);
    return () => audit({ data });
  }
  return { archive, audit, review, allocations, manifest, f, exported, receiverEntries, replace };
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
  const { f, exported, receiverEntries, replace } = fixture(t);
  const later = f.deposit(90, f.sourceA, f.w('0'), 1000, { position: 3n, shiftEvent: true });
  assert.throws(replace(data => { data.transfers[0] = exported({ ...later, entries: receiverEntries }, 3); }), /event identit/i);
  assert.throws(replace(data => { data.transfers[0] = data.transfers[1]; }), /replay/i);
  assert.throws(replace(data => { data.transfers[3] = exported(f.release(99, { id: 'ab'.repeat(16) })); }), /reviewed transaction/i);
  assert.throws(replace(data => { data.transfers[0].transaction.result.applicationOrder = 2; }), /event/i);
  assert.throws(replace(data => { data.transfers[0].events.result.events[0].transactionIndex = 2; }), /event/i);
  assert.throws(replace(data => { data.transfers[0].events.result.events[0].ledgerClosedAt = closedAt(closeTime(90)).replace('Z', '.001Z'); }), /event/i);
  assert.throws(replace(data => { data.transfers[0].events.result.events[0].ledgerClosedAt = '2026-12-27'; }), /event/i);
  assert.throws(replace(data => { data.transfers[0].events.result.events[0].value = data.transfers[2].events.result.events[0].value; }), /event/i);
});

test('missing, failed, stale or inconsistent exported replies and ledger state are rejected', t => {
  const { replace } = fixture(t);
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
    [a => { a.ledgers[0].result.ledgers[0].hash = '00'.repeat(32); }, /ledger header/i],
    [a => { a.ledgers[1].result.ledgers[0] = ledgerAnchor(90, closeTime(90) + 1); }, /reviewed ledger/i],
    [a => { a.network.result.passphrase = 'public'; }, /network/i],
    [a => { a.source = 'exported-testnet-rpc'; }, /source/i],
    [a => { a.closing = { jsonrpc: '2.0', id: 1, error: { code: -32603 } }; }, /getLedgerEntries/i],
  ]) {
    assert.throws(replace(change), error);
  }
});

test('method-specific history times agree with canonical ledger header bytes and sequence order', t => {
  const { replace } = fixture(t);
  assert.throws(replace(a => { delete a.transfers[0].transaction.result.oldestLedgerCloseTime; }), /transaction.*history timestamp/i);
  assert.throws(replace(a => { a.transfers[0].transaction.result.latestLedgerCloseTime = closeTime(100); }), /transaction.*history timestamp/i);
  assert.throws(replace(a => { a.transfers[0].events.result.oldestLedgerCloseTime = '01798329600'; }), /events.*history timestamp/i);
  assert.throws(replace(a => { a.transfers[0].events.result.latestLedgerCloseTime = String(closeTime(100) - 1); }), /events.*history timestamp.*contradict/i);
  assert.throws(replace(a => {
    a.transfers[0].transaction.result.latestLedger = 101;
    a.transfers[0].transaction.result.latestLedgerCloseTime = String(closeTime(90) - 1);
  }), /close times move backwards/i);
  assert.throws(replace(a => { a.ledgers[0].result.oldestLedgerCloseTime = String(a.ledgers[0].result.oldestLedgerCloseTime); }),
    /ledgers.*history timestamp/i);
  assert.throws(replace(a => { a.ledgers[1].result.ledgers[0].ledgerCloseTime = String(closeTime(90) + 1); }), /ledger header/i);
  assert.throws(replace(a => {
    a.ledgers.at(-1).result.ledgers[0] = ledgerAnchor(100, closeTime(92));
    for (const { result } of a.ledgers) result.latestLedgerCloseTime = closeTime(92);
    for (const { transaction, events } of a.transfers) {
      transaction.result.latestLedgerCloseTime = String(closeTime(92));
      events.result.latestLedgerCloseTime = String(closeTime(92));
    }
  }), /close times move backwards/i);
});

test('Protocol 30 permits the same RPC second only when anchored effective close times increase', t => {
  const { audit, replace } = fixture(t);
  assert.equal(audit().matches, true);
  assert.throws(replace(a => { a.ledgers.at(-1).result.ledgers[0] = ledgerAnchor(100, closeTime(100), 100); }),
    /effective ledger close times/i);
  assert.throws(replace(a => { a.ledgers.at(-1).result.ledgers[0] = ledgerAnchor(100, closeTime(100), 1000); }),
    /millisecond ledger close time/i);
});

test('second-only history boundaries must leave one millisecond per intervening ledger', t => {
  const { replace } = fixture(t);
  const latest = sequence => replace(a => { a.transfers[0].transaction.result.latestLedger = sequence; });
  // Sequence 100 is anchored at 200 ms. Only 799 further slots fit this second.
  assert.equal(latest(899)().matches, true);
  assert.throws(latest(900), /effective ledger close times.*ledger gap/i);
});

test('the reset and upgrade ledger use the preceding protocol for consecutive SCP values', t => {
  function upgrade({ early = false, late = false } = {}) {
    return fixture(t, { resetLedger: 89, thirdLedger: 91, makeAnchor: sequence => {
      if (sequence === 89) return ledgerAnchor(sequence, closeTime(sequence), null, 29);
      if (sequence === 90 && !early) return ledgerAnchor(sequence, closeTime(sequence), null);
      if (sequence === 91 && late) return ledgerAnchor(sequence, closeTime(sequence), null);
      return ledgerAnchor(sequence);
    } }).audit();
  }
  assert.equal(upgrade().matches, true);
  assert.throws(() => upgrade({ early: true }), /SCP time format.*preceding protocol/i);
  assert.throws(() => upgrade({ late: true }), /SCP time format.*preceding protocol/i);
});

test('a two-ledger gap needs at least two effective milliseconds', t => {
  function gap(fraction) {
    return fixture(t, { makeAnchor: sequence => sequence === 92
      ? ledgerAnchor(sequence, closeTime(90), fraction) : ledgerAnchor(sequence) }).audit();
  }
  assert.equal(gap(102).matches, true);
  assert.throws(() => gap(101), /effective ledger close times.*ledger gap/i);
});

test('shared fee debit and refund cursors preserve both transactions and never replace their allocation events', t => {
  const { replace, review, f } = fixture(t);
  const refundSlot = 0xfffff;
  const fee = xdr.ScVal.scvSymbol('fee').toXDR('base64');
  const cursor = (tx, op, event) => `${String((90n << 32n) | (BigInt(tx) << 12n) | BigInt(op)).padStart(19, '0')}-${String(event).padStart(10, '0')}`;
  function withFees(archive, change = () => {}) {
    for (const [pageIndex, { events }] of archive.transfers.slice(0, 2).entries()) {
      const transfers = events.result.events;
      const group = (tx, amount) => transfers.map(({ txHash, ledger, ledgerClosedAt, type, contractId }, i) => ({
        txHash, ledger, ledgerClosedAt, type, contractId, id: cursor(tx, 0, i), transactionIndex: tx, operationIndex: 0,
        inSuccessfulContractCall: true, topic: [fee, Address.fromString(i === 0 ? f.sourceA : f.sourceB).toScVal().toXDR('base64')],
        value: nativeToScVal(amount, { type: 'i128' }).toXDR('base64'),
      }));
      const debits = group(0, 1000200n), refunds = group(refundSlot, -100n);
      change({ transfers, debits, refunds, pageIndex });
      events.result.events = [...debits, ...transfers, ...refunds];
    }
  }
  const audit = replace(archive => withFees(archive))();
  assert.equal(audit.matches, true);
  assert.deepEqual(audit.evidence.filter(row => row.ledger === 90).map(row => [row.transactionHash, row.applicationOrder, row.eventId]),
    review.transactions.slice(0, 2).map(({ transactionHash, eventId }, i) => [transactionHash, i + 1, eventId]));
  assert.throws(replace(archive => withFees(archive, ({ debits, pageIndex }) => {
    if (pageIndex === 1) [debits[0].txHash, debits[1].txHash] = [debits[1].txHash, debits[0].txHash];
  })), /conflicting complete event pages/i);
  assert.throws(replace(archive => withFees(archive, ({ refunds, pageIndex }) => {
    if (pageIndex === 1) refunds.pop();
  })), /conflicting complete event pages/i);
  assert.throws(replace(archive => withFees(archive, ({ debits, transfers }) => {
    debits[0] = { ...debits[0], topic: transfers[0].topic, value: transfers[0].value };
  })), /fee sentinel/i);
  assert.throws(replace(archive => withFees(archive, ({ debits, refunds }) => {
    refunds[0].value = debits[0].value;
  })), /fee sentinel/i);
  assert.throws(replace(archive => withFees(archive, ({ refunds }) => {
    refunds[0].id = cursor(refundSlot, 1, 0);
    refunds[0].operationIndex = 1;
  })), /fee sentinel/i);
  assert.throws(replace(archive => withFees(archive, ({ transfers, refunds }) => {
    // A post-transaction event still carries its real transaction's index, unlike the post-ledger sentinel.
    transfers.splice(1, 0, { ...refunds[1], id: cursor(1, 0xfff, 0), transactionIndex: 1, operationIndex: 0xfff });
  })), /event transaction slot/i);
});

test('complete pages agree on each position and cannot assign two hashes to one transaction slot', t => {
  const { replace } = fixture(t);
  assert.throws(replace(a => {
    for (const { events } of a.transfers.slice(0, 2)) {
      const first = events.result.events[0];
      events.result.events.splice(1, 0, { ...first, id: first.id.replace(/\d{10}$/, '0000000001'),
        txHash: '45'.repeat(32) });
    }
  }), /event transaction slot/i);
  assert.throws(replace(a => {
    const event = a.transfers[1].events.result.events[0];
    event.value = a.transfers[2].events.result.events[0].value;
  }), /conflicting complete event pages/i);
  assert.throws(replace(a => {
    const event = a.transfers[1].events.result.events[0];
    event.value += '\n';
  }), /noncanonical event value/i);
  const compare = replace(a => {
    const [event] = a.transfers[1].events.result.events;
    const { id, ledgerClosedAt, ...fields } = event;
    a.transfers[1].events.result.events[0] = { id, ...fields, ledgerClosedAt: ledgerClosedAt.replace('Z', '.000Z') };
  });
  assert.equal(compare().matches, true);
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
