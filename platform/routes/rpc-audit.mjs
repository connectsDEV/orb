import { auditSponsorRoutes, ROUTE_AUDIT_VERSION } from './audit.mjs';
import { routeDigest, ROUTE_VERSION } from './index.mjs';
import { TESTNET, XLM_SAC, isAccount, isContract, isHash, ledgerNumber } from '../../tools/stellar/routes-v2.mjs';
import { captureKeys, captureTransaction, validateObservation } from '../../tools/stellar/xdr.mjs';

export const ROUTE_RPC_AUDIT_VERSION = 'bagle/sponsor-routes/rpc-audit/v1';
const eventId = /^(\d{19})-(\d{10})$/;
const revision = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const isLedger = n => Number.isInteger(n) && n > 0 && n <= 0x7fff_ffff;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function requireEvidence(condition, reason) {
  if (!condition) throw new Error(`Route RPC audit: ${reason}`);
}

function result(reply, method) {
  requireEvidence(object(reply) && reply.jsonrpc === '2.0' &&
    (typeof reply.id === 'string' || Number.isSafeInteger(reply.id)) &&
    !Object.hasOwn(reply, 'error') && object(reply.result), `missing or failed ${method} reply`);
  return reply.result;
}

function checkHistory(reply, ledger, method) {
  requireEvidence(isLedger(reply.oldestLedger) && isLedger(reply.latestLedger) &&
    reply.oldestLedger <= ledger && ledger <= reply.latestLedger, `${method} history does not cover the ledger`);
}

function readLedgers(replies) {
  requireEvidence(Array.isArray(replies), 'missing getLedgers replies');
  const ledgers = new Map();
  for (const reply of replies) {
    const page = result(reply, 'getLedgers');
    const row = page.ledgers?.[0];
    requireEvidence(Array.isArray(page.ledgers) && page.ledgers.length === 1 && isLedger(row?.sequence) &&
      isHash(row.hash) && typeof row.ledgerCloseTime === 'string' && /^[1-9]\d{0,11}$/.test(row.ledgerCloseTime) &&
      !ledgers.has(row.sequence), 'missing, invalid or repeated ledger anchor');
    checkHistory(page, row.sequence, 'getLedgers');
    ledgers.set(row.sequence, row);
  }
  return ledgers;
}

function readEvents(reply, { ledger, createdAt }) {
  const page = result(reply, 'getEvents');
  checkHistory(page, ledger, 'getEvents');
  // Stellar RPC v26 emits the maximum cursor for endLedger - 1 when it exhausts the page's range.
  const terminalToid = ((BigInt(ledger) + 1n) << 32n) - 1n;
  requireEvidence(Array.isArray(page.events) && page.events.length < 10_000 &&
    page.cursor === `${String(terminalToid).padStart(19, '0')}-4294967295`, 'expected a complete single-ledger getEvents page');
  let prior = '';
  const ledgerClosedAt = new Date(Number(createdAt) * 1000).toISOString();
  for (const event of page.events) {
    const position = typeof event?.id === 'string' && eventId.exec(event.id);
    requireEvidence(position && event.id > prior && event.id < page.cursor && event.ledger === ledger &&
      (event.ledgerClosedAt === ledgerClosedAt || event.ledgerClosedAt === ledgerClosedAt.replace('.000Z', 'Z')) &&
      event.contractId === XLM_SAC && event.type === 'contract' &&
      isHash(event.txHash) && Array.isArray(event.topic) && typeof event.value === 'string' &&
      (!Object.hasOwn(event, 'inSuccessfulContractCall') || typeof event.inSuccessfulContractCall === 'boolean'),
    'invalid or repeated event in the native SAC page');
    const toid = BigInt(position[1]);
    requireEvidence((toid >> 32n) === BigInt(ledger) && Number((toid >> 12n) & 0xfffffn) === event.transactionIndex &&
      Number(toid & 0xfffn) === event.operationIndex && Number(position[2]) <= 0xffff_ffff, 'event position differs from its cursor');
    prior = event.id;
  }
  return page.events;
}

/** Compare an immutable raw JSON-RPC export with a separately pinned review and the existing allocation audit. */
export function auditRouteRpcExport({ archive, review, reviewDigest, manifest, allocations }) {
  requireEvidence(object(review) && isHash(reviewDigest) && routeDigest(review) === reviewDigest,
    'review differs from the independent review pin');
  requireEvidence(review.version === ROUTE_RPC_AUDIT_VERSION &&
    (review.source === 'local-fixture' || review.source === 'exported-testnet-rpc') &&
    typeof review.candidateRevision === 'string' && revision.test(review.candidateRevision) &&
    typeof review.captureRef === 'string' && review.captureRef.length > 0 && review.captureRef.length <= 256 &&
    review.captureRef.trim() === review.captureRef && /^[^\u0000-\u001f\u007f]+$/u.test(review.captureRef), 'invalid review provenance');
  requireEvidence(object(archive) && archive.source === review.source, 'export source differs from the review');
  requireEvidence(isHash(review.archiveDigest) && routeDigest(archive) === review.archiveDigest, 'export digest differs from the review');
  requireEvidence(object(manifest) && isHash(review.auditManifestDigest) && routeDigest(manifest) === review.auditManifestDigest,
    'allocation manifest differs from the review');
  const { pins, routes, deposits, releases } = manifest;
  requireEvidence(manifest.version === ROUTE_AUDIT_VERSION && manifest.routeVersion === ROUTE_VERSION &&
    manifest.source === 'synthetic-offline' && isContract(pins?.receivingContract) && pins.receivingContract !== XLM_SAC &&
    isAccount(pins.authority) && isHash(pins.receiverCodeHash) && ledgerNumber(pins.resetAnchor?.ledger) &&
    isHash(pins.resetAnchor.ledgerHash) && Array.isArray(routes) && Array.isArray(deposits) && Array.isArray(releases),
  'invalid allocation evidence manifest');
  requireEvidence(result(archive.network, 'getNetwork').passphrase === TESTNET, 'export is not from the pinned test network');

  const ledgers = readLedgers(archive.ledgers);
  const usedLedgers = new Set();
  function ledgerAt(sequence) {
    const entry = ledgers.get(sequence);
    requireEvidence(entry, 'missing ledger anchor for transaction or snapshot');
    usedLedgers.add(sequence);
    return entry;
  }
  const reset = Number(pins.resetAnchor.ledger);
  requireEvidence(ledgerAt(reset).hash === pins.resetAnchor.ledgerHash, 'ledger reply differs from the pinned reset anchor');
  function readSnapshot(reply) {
    const { latestLedger, entries } = result(reply, 'getLedgerEntries');
    requireEvidence(isLedger(latestLedger) && latestLedger >= reset && Array.isArray(entries), 'invalid ledger snapshot');
    const anchor = ledgerAt(latestLedger);
    return { version: ROUTE_VERSION, chain: { networkPassphrase: TESTNET, xlmSac: XLM_SAC,
      receivingContract: pins.receivingContract, resetAnchor: { ledger: String(reset), ledgerHash: pins.resetAnchor.ledgerHash },
      evidenceLedger: String(latestLedger), evidenceLedgerHash: anchor.hash },
    entries: entries.map(entry => {
      requireEvidence(typeof entry?.key === 'string' && typeof entry.xdr === 'string' &&
        isLedger(entry.lastModifiedLedgerSeq) && entry.lastModifiedLedgerSeq <= latestLedger &&
        (!Object.hasOwn(entry, 'liveUntilLedgerSeq') || (isLedger(entry.liveUntilLedgerSeq) && entry.liveUntilLedgerSeq >= latestLedger)),
      'entry does not match the snapshot ledger');
      return { keyXdr: entry.key, entryXdr: entry.xdr, lastModifiedLedger: String(entry.lastModifiedLedgerSeq) };
    }) };
  }
  const opening = readSnapshot(archive.opening), closing = readSnapshot(archive.closing);
  const closingLedger = Number(closing.chain.evidenceLedger);
  requireEvidence(Number(opening.chain.evidenceLedger) === reset && closingLedger > reset, 'invalid opening or closing ledger cut');

  const routesById = new Map(routes.map(route => [route?.routeId, route]));
  const expected = new Map();
  for (const [kind, records] of [['deposit', deposits], ['release', releases]]) {
    for (const row of records) {
      if (kind === 'release' && row?.digest === null) continue;
      requireEvidence(isHash(row?.digest) && !expected.has(row.digest) && routesById.has(row.routeId),
        'missing or repeated expected transfer identity');
      expected.set(row.digest, { kind, row });
    }
  }
  requireEvidence(Array.isArray(review.transactions) && review.transactions.length > 0 &&
    review.transactions.length === expected.size && Array.isArray(archive.transfers) && archive.transfers.length === expected.size,
  'incomplete or unexpected transfer replies or review pins');
  const reviewed = new Map(), reviewedDigests = new Set();
  for (const pin of review.transactions) {
    requireEvidence(expected.has(pin?.captureDigest) && !reviewedDigests.has(pin.captureDigest) && isHash(pin.transactionHash) &&
      !reviewed.has(pin.transactionHash) && isLedger(pin.ledger) && isHash(pin.ledgerHash) &&
      typeof pin.eventId === 'string' && eventId.test(pin.eventId), 'invalid or repeated reviewed transaction identity');
    reviewed.set(pin.transactionHash, pin);
    reviewedDigests.add(pin.captureDigest);
  }

  const seen = new Set(), observed = new Map(), pagesByLedger = new Map();
  const captures = archive.transfers.map(record => {
    const rpcTx = result(record?.transaction, 'getTransaction');
    requireEvidence(rpcTx.status === 'SUCCESS' && rpcTx.feeBump === false, 'transaction reply does not show a successful non-fee-bump transaction');
    const pin = reviewed.get(rpcTx.txHash);
    requireEvidence(pin, 'reply does not match a reviewed transaction hash');
    requireEvidence(!seen.has(rpcTx.txHash), 'transaction reply replay');
    seen.add(rpcTx.txHash);
    const ledger = ledgerAt(pin.ledger);
    requireEvidence(rpcTx.ledger === pin.ledger && pin.ledger > reset && pin.ledger <= closingLedger &&
      ledger.hash === pin.ledgerHash && rpcTx.createdAt === ledger.ledgerCloseTime, 'transaction reply differs from its reviewed ledger');
    checkHistory(rpcTx, pin.ledger, 'getTransaction');
    const events = readEvents(record.events, rpcTx);
    const { version, chain, entries } = readSnapshot(record.entries);
    const snapshotLedger = Number(chain.evidenceLedger);
    requireEvidence(snapshotLedger >= pin.ledger && snapshotLedger <= closingLedger, 'receiver snapshot is outside the transaction ledger cut');
    const { transaction, coordinates } = captureTransaction(chain, rpcTx, events);
    requireEvidence(coordinates.length === 1 && coordinates[0].eventId === pin.eventId, 'transfer differs from the reviewed event identity');
    const pageDigest = routeDigest(events);
    const priorPage = pagesByLedger.get(pin.ledger);
    requireEvidence(priorPage === undefined || pageDigest === priorPage, 'conflicting complete event pages for one ledger');
    pagesByLedger.set(pin.ledger, pageDigest);
    const { transactionHash, scope, operationIndex, eventIndex } = coordinates[0];
    const capture = { version, chain, transaction, entries,
      coordinates: [{ transactionHash, scope, operationIndex, eventIndex, eventId: pin.eventId }] };
    const { kind, row } = expected.get(pin.captureDigest);
    const { treasury, treasuryRouteId } = routesById.get(row.routeId);
    const receiver = { ...pins, networkPassphrase: TESTNET, xlmSac: XLM_SAC, instance: pins.receivingContract,
      treasury, routeId: treasuryRouteId, releaseId: row.releaseId, capStroops: row.amountStroops, refundDelay: '0' };
    // The trusted deposit readers check either equality or inequality with the selected treasury tag.
    // Here the tag selects the receiver's treasury config; the allocation audit separately binds the actual W tag.
    const stage = kind === 'release' ? kind : row.routeId === treasuryRouteId ? 'deposit-a' : 'deposit-b';
    const [, codeKey] = captureKeys(receiver, stage);
    requireEvidence(entries.some(entry => entry.keyXdr === codeKey && Number(entry.lastModifiedLedger) <= pin.ledger),
      'receiver code snapshot is missing or newer than the transaction');
    validateObservation(receiver, stage, capture);
    requireEvidence(routeDigest(capture) === pin.captureDigest, 'normalized transfer differs from the reviewed allocation evidence');
    observed.set(rpcTx.txHash, { ledger: pin.ledger, ledgerHash: ledger.hash, applicationOrder: rpcTx.applicationOrder,
      operationIndex, eventIndex, feeStroops: transaction.feeStroops });
    return capture;
  });
  requireEvidence(usedLedgers.size === ledgers.size, 'unexpected ledger anchors outside the reviewed evidence');
  const report = auditSponsorRoutes({ manifest, approvedDigest: review.auditManifestDigest, opening, closing, captures, allocations });
  return { ...report, evidence: report.evidence.map(row => ({ ...row, ...observed.get(row.transactionHash) })),
    provenance: { source: review.source, status: review.source === 'local-fixture' ? 'local-fixture-only' : 'unverified-rpc-export',
      ledgerInclusion: 'not-established', candidateRevision: review.candidateRevision, captureRef: review.captureRef,
      reviewDigest, archiveDigest: review.archiveDigest } };
}
