import { createRequire } from 'node:module';
import { routeDigest } from './index.mjs';
import { ROUTE_RPC_AUDIT_VERSION } from './rpc-audit.mjs';

const { hash, xdr } = createRequire(new URL('../../tools/stellar/package.json', import.meta.url))('@stellar/stellar-sdk');
const time = 1798329600;
export const closeTime = ledger => time + Math.min(ledger, 99);
export const closedAt = seconds => new Date(Number(seconds) * 1000).toISOString().replace('.000Z', 'Z');
const zeroHash = Buffer.alloc(32);
const wire = result => ({ jsonrpc: '2.0', id: 1, result });

export function ledgerAnchor(sequence, seconds = closeTime(sequence), fraction = sequence === 100 ? 200 : 100, protocol = 30,
  previousLedgerHash = zeroHash) {
  // Only the XDR shape, not consensus signatures. A null fraction selects the legacy arm.
  const lcValueSignature = new xdr.LedgerCloseValueSignature({
    nodeId: xdr.PublicKey.publicKeyTypeEd25519(zeroHash), signature: Buffer.alloc(0),
  });
  const ext = fraction === null ? xdr.StellarValueExt.stellarValueSigned(lcValueSignature) :
    xdr.StellarValueExt.stellarValueSignedMs(new xdr.StellarValueSignedMsValue({
      closeTimeMs: BigInt(seconds) * 1000n + BigInt(fraction), lcValueSignature,
    }));
  const header = new xdr.LedgerHeader({ ledgerVersion: protocol, ledgerSeq: sequence, previousLedgerHash,
    txSetResultHash: zeroHash, bucketListHash: zeroHash,
    scpValue: new xdr.StellarValue({ txSetHash: zeroHash, closeTime: BigInt(seconds), upgrades: [], ext }),
    totalCoins: 0n, feePool: 0n, inflationSeq: 0, idPool: 0n, baseFee: 100, baseReserve: 5000000, maxTxSetSize: 1000,
    skipList: Array(4).fill(zeroHash), ext: xdr.LedgerHeaderExt.v0() });
  const digest = Buffer.from(hash(header.toXDR()));
  const history = new xdr.LedgerHeaderHistoryEntry({ hash: digest, header, ext: xdr.LedgerHeaderHistoryEntryExt.v0() });
  return { sequence, hash: digest.toString('hex'), ledgerCloseTime: String(seconds), headerXdr: history.toXDR('base64') };
}

/** Serialize existing unsigned synthetic route captures, without signing or calling RPC. */
export function makeRouteRpcFixture(startLedger, closingLedger, makeAnchor = ledgerAnchor) {
  const anchors = new Map();
  function anchorAt(ledger) {
    if (!anchors.has(ledger)) anchors.set(ledger, makeAnchor(ledger));
    return anchors.get(ledger);
  }
  const resetAnchor = { ledger: String(startLedger), ledgerHash: anchorAt(startLedger).hash };
  const window = { oldestLedger: startLedger, latestLedger: closingLedger,
    oldestLedgerCloseTime: Number(anchorAt(startLedger).ledgerCloseTime), latestLedgerCloseTime: Number(anchorAt(closingLedger).ledgerCloseTime) };
  const stringWindow = { ...window, oldestLedgerCloseTime: String(window.oldestLedgerCloseTime),
    latestLedgerCloseTime: String(window.latestLedgerCloseTime) };

  function bind(capture) {
    return { ...capture, chain: { ...capture.chain, resetAnchor,
      evidenceLedgerHash: anchorAt(Number(capture.chain.evidenceLedger)).hash } };
  }
  function state({ chain, entries }) {
    return wire({ latestLedger: Number(chain.evidenceLedger), entries: entries.map(({ keyXdr, entryXdr, lastModifiedLedger }) =>
      ({ key: keyXdr, xdr: entryXdr, lastModifiedLedgerSeq: Number(lastModifiedLedger) })) });
  }
  function exported(capture, applicationOrder = Number((BigInt(capture.coordinates[0].eventId.split('-')[0]) >> 12n) & 0xfffffn)) {
    const { transaction: tx, coordinates, chain } = capture;
    const ledger = Number(tx.ledger);
    const seconds = anchorAt(ledger).ledgerCloseTime;
    const meta = xdr.TransactionMeta.fromXDR(tx.metaXdr, 'base64').value;
    const transferEvent = meta.operations[0].events[coordinates[0].eventIndex].body.v0;
    return { transaction: wire({ ...stringWindow, status: 'SUCCESS', feeBump: false, txHash: tx.hash, ledger, applicationOrder,
      createdAt: seconds, envelopeXdr: tx.envelopeXdr, resultXdr: tx.resultXdr, resultMetaXdr: tx.metaXdr }),
    events: wire({ ...stringWindow, cursor: `${String((BigInt(ledger + 1) << 32n) - 1n).padStart(19, '0')}-4294967295`,
      events: [{ id: coordinates[0].eventId, type: 'contract', contractId: chain.xlmSac, txHash: tx.hash, ledger,
        transactionIndex: applicationOrder, operationIndex: 0, ledgerClosedAt: closedAt(seconds),
        inSuccessfulContractCall: true, topic: transferEvent.topics.map(topic => topic.toXDR('base64')),
        value: transferEvent.data.toXDR('base64') }] }), entries: state(capture) };
  }
  function exportArchive(opening, closing, captures) {
    const transfers = captures.map(capture => exported(capture));
    const sequences = new Set([startLedger, closingLedger]);
    const pages = new Map();
    for (const { transaction, events, entries } of transfers) {
      const { ledger } = transaction.result;
      const [event] = events.result.events;
      sequences.add(ledger);
      sequences.add(entries.result.latestLedger);
      if (pages.has(ledger)) pages.get(ledger).push(event);
      else pages.set(ledger, [event]);
    }
    // Each getEvents reply contains its whole ledger page, independently of the paired transaction.
    for (const page of pages.values()) {
      if (page.length > 1) page.sort((a, b) => a.transactionIndex - b.transactionIndex);
    }
    for (const { transaction, events } of transfers) {
      const page = pages.get(transaction.result.ledger);
      if (page.length > 1) events.result.events = events.result.events[0] === page[0] ? page : structuredClone(page);
    }
    return { source: 'local-fixture', network: wire({ passphrase: opening.chain.networkPassphrase }),
      ledgers: [...sequences].sort((a, b) => a - b).map(sequence => wire({ ...window, cursor: String(sequence),
        ledgers: [anchorAt(sequence)] })), opening: state(opening), closing: state(closing), transfers };
  }
  return { resetAnchor, bind, exported, exportArchive };
}

/** Pin the synthetic capture identities separately from the serialized RPC replies. */
export function reviewRouteRpcFixture(archive, manifest, captures, candidateRevision) {
  return { version: ROUTE_RPC_AUDIT_VERSION, source: 'local-fixture', candidateRevision,
    captureRef: 'unsigned route serialization fixture', archiveDigest: routeDigest(archive), auditManifestDigest: routeDigest(manifest),
    transactions: captures.map(capture => {
      const { chain, transaction, coordinates } = capture;
      return { captureDigest: routeDigest(capture), transactionHash: transaction.hash, ledger: Number(transaction.ledger),
        ledgerHash: chain.evidenceLedgerHash, eventId: coordinates[0].eventId };
    }) };
}
