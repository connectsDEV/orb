import { createRequire } from 'node:module';
import { auditSponsorRoutes, ROUTE_AUDIT_VERSION } from './audit.mjs';
import { routeDigest, ROUTE_VERSION, ROUTE_FIXTURE_SOURCE, ROUTE_EXPORT_SOURCE } from './index.mjs';
import { TESTNET, XLM_SAC, isAccount, isContract, isHash, ledgerNumber } from '../../tools/stellar/routes-v2.mjs';
import { captureKeys, captureTransaction, validateObservation } from '../../tools/stellar/xdr.mjs';

const { Address, hash, xdr } = createRequire(new URL('../../tools/stellar/package.json', import.meta.url))('@stellar/stellar-sdk');

export const ROUTE_RPC_AUDIT_VERSION = 'bagle/sponsor-routes/rpc-audit/v1';
const eventId = /^(\d{19})-(\d{10})$/;
const finalTransactionGroup = 0xfffff;
const millisecondCloseTimeProtocol = 30;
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

function canonicalXdr(type, encoded, label) {
  requireEvidence(typeof encoded === 'string' && encoded.length > 0 && !/\s/.test(encoded), `noncanonical ${label} XDR`);
  const decoded = type.fromXDR(encoded, 'base64');
  requireEvidence(decoded.toXDR('base64') === encoded, `noncanonical ${label} XDR`);
  return decoded;
}

function rpcSeconds(value, type, reason) {
  requireEvidence(typeof value === type && (type === 'number' || /^[1-9]\d{0,11}$/.test(value)), reason);
  const seconds = Number(value);
  // Event close times use the four-digit year supported by Go's RFC3339 encoding.
  requireEvidence(Number.isSafeInteger(seconds) && seconds > 0 && seconds <= 253402300799, reason);
  return seconds;
}

function noteTime(times, sequence, seconds, label) {
  const previous = times.get(sequence);
  requireEvidence(previous === undefined || previous === seconds, `${label} contradicts the recorded time for its ledger`);
  times.set(sequence, seconds);
}

function checkHistory(reply, ledger, method, times) {
  const { oldestLedger, latestLedger, oldestLedgerCloseTime, latestLedgerCloseTime } = reply;
  requireEvidence(isLedger(oldestLedger) && isLedger(latestLedger) && oldestLedger <= ledger && ledger <= latestLedger,
    `${method} history does not cover the ledger`);
  // Pinned Go RPC types use integers for getLedgers but decimal strings for getEvents/getTransaction.
  const wireType = method === 'getLedgers' ? 'number' : 'string';
  const label = `${method} history timestamp`;
  noteTime(times, oldestLedger, rpcSeconds(oldestLedgerCloseTime, wireType, `invalid ${label}`), label);
  noteTime(times, latestLedger, rpcSeconds(latestLedgerCloseTime, wireType, `invalid ${label}`), label);
}

function readLedgers(replies, times) {
  requireEvidence(Array.isArray(replies), 'missing getLedgers replies');
  const ledgers = new Map();
  for (const reply of replies) {
    const page = result(reply, 'getLedgers');
    const row = page.ledgers?.[0];
    requireEvidence(Array.isArray(page.ledgers) && page.ledgers.length === 1 && isLedger(row?.sequence) &&
      page.cursor === String(row.sequence) && isHash(row.hash) && !ledgers.has(row.sequence), 'missing, invalid or repeated ledger anchor');
    const history = canonicalXdr(xdr.LedgerHeaderHistoryEntry, row.headerXdr, 'ledger header');
    const header = history.header;
    const closeTime = rpcSeconds(row.ledgerCloseTime, 'string', 'invalid ledger header close time');
    requireEvidence(header.ledgerSeq === row.sequence && header.scpValue.closeTime === BigInt(closeTime) &&
      Buffer.from(history.hash.value).toString('hex') === row.hash && Buffer.from(hash(header.toXDR())).toString('hex') === row.hash,
    'getLedgers fields do not match the ledger header XDR');
    // Core v30/CAP-88 compares effective milliseconds from the SCP value.
    // RPC timestamps and older XDR values still expose only whole seconds.
    const { ext } = header.scpValue;
    const inMilliseconds = ext.type === 'stellarValueSignedMs' || ext.type === 'stellarValueEmptyTxSetMs';
    const effectiveTime = inMilliseconds ? ext.value.closeTimeMs : BigInt(closeTime) * 1000n;
    const protocol = header.ledgerVersion;
    requireEvidence(!inMilliseconds || (protocol >= millisecondCloseTimeProtocol && effectiveTime / 1000n === BigInt(closeTime)),
      'invalid millisecond ledger close time in the SCP value');
    noteTime(times, row.sequence, closeTime, 'ledger header close time');
    checkHistory(page, row.sequence, 'getLedgers', times);
    ledgers.set(row.sequence, { hash: row.hash, previousHash: header.previousLedgerHash.toXDR('hex'),
      sequence: row.sequence, protocol, inMilliseconds, closeTime, effectiveTime });
  }
  return ledgers;
}

function readEvents(reply, ledger, closeTime, times, contractId = XLM_SAC) {
  const page = result(reply, 'getEvents');
  checkHistory(page, ledger, 'getEvents', times);
  // Stellar RPC v26 emits the maximum cursor for endLedger - 1 when it exhausts the page's range.
  const terminalToid = ((BigInt(ledger) + 1n) << 32n) - 1n;
  requireEvidence(Array.isArray(page.events) && page.events.length < 10_000 &&
    page.cursor === `${String(terminalToid).padStart(19, '0')}-4294967295`, 'expected a complete single-ledger getEvents page');
  let prior = '';
  const ledgerClosedAt = new Date(closeTime * 1000).toISOString();
  const rpcClosedAt = ledgerClosedAt.replace('.000Z', 'Z');
  const slots = new Map(), hashes = new Map();
  return page.events.map(event => {
    const position = typeof event?.id === 'string' && eventId.exec(event.id);
    requireEvidence(position && event.id > prior && event.id < page.cursor && event.ledger === ledger &&
      (event.ledgerClosedAt === rpcClosedAt || event.ledgerClosedAt === ledgerClosedAt) &&
      event.contractId === contractId && event.type === 'contract' && isHash(event.txHash) &&
      (event.topic === undefined || Array.isArray(event.topic)) &&
      (!Object.hasOwn(event, 'inSuccessfulContractCall') || typeof event.inSuccessfulContractCall === 'boolean'),
    contractId === XLM_SAC ? 'invalid or repeated event in the native SAC page' : 'invalid contract event');
    const toid = BigInt(position[1]);
    const transactionIndex = Number((toid >> 12n) & BigInt(finalTransactionGroup));
    const operationIndex = Number(toid & 0xfffn);
    requireEvidence((toid >> 32n) === BigInt(ledger) && transactionIndex === event.transactionIndex &&
      operationIndex === event.operationIndex && Number(position[2]) <= 0xffff_ffff, 'event position differs from its cursor');
    const txHash = event.txHash;
    const topic = event.topic ?? [];
    const value = canonicalXdr(xdr.ScVal, event.value, 'event value');
    if (transactionIndex === 0 || transactionIndex === finalTransactionGroup) {
      // RPC v26 groups before-all debits and after-all refunds by (0,0) and (maxTx,0),
      // respectively. Their event suffix, not their shared Tx field, is the identity.
      requireEvidence(contractId === XLM_SAC && operationIndex === 0 && topic.length === 2 && value.type === 'scvI128',
        'invalid native SAC fee sentinel');
      const name = canonicalXdr(xdr.ScVal, topic[0], 'event topic');
      const payer = canonicalXdr(xdr.ScVal, topic[1], 'event topic');
      const amount = (value.value.hi << 64n) | value.value.lo;
      requireEvidence(name.type === 'scvSymbol' && name.value === 'fee' &&
        payer.type === 'scvAddress' && payer.value.type === 'scAddressTypeAccount' &&
        (transactionIndex === 0 ? amount > 0n : amount < 0n), 'invalid native SAC fee sentinel');
    } else {
      // A transaction's own post-apply events (op=max), unlike the shared fee groups, retain its real slot.
      const priorHash = slots.get(transactionIndex), priorSlot = hashes.get(txHash);
      requireEvidence((priorHash === undefined || priorHash === txHash) && (priorSlot === undefined || priorSlot === transactionIndex),
        'conflicting hash or position at an event transaction slot');
      slots.set(transactionIndex, txHash);
      hashes.set(txHash, transactionIndex);
      for (const encoded of topic) canonicalXdr(xdr.ScVal, encoded, 'event topic');
    }
    prior = event.id;
    return { id: event.id, ledger, type: 'contract', contractId, txHash, transactionIndex, operationIndex,
      inSuccessfulContractCall: event.inSuccessfulContractCall, topic, value: event.value };
  });
}

function checkReceiverRoutes(encoded, routes) {
  const instance = canonicalXdr(xdr.LedgerEntryData, encoded, 'receiver instance').value.val.value;
  const configs = instance.storage.filter(({ key }) => key.type === 'scvSymbol' && key.value === 'config');
  const fields = configs.length === 1 && configs[0].val.type === 'scvMap' ? configs[0].val.value : [];
  const mappings = fields.filter(({ key }) => key.type === 'scvSymbol' && key.value === 'routes');
  const approved = new Map(routes.map(({ treasuryRouteId, treasury }) => [treasuryRouteId, treasury]));
  const actual = mappings.length === 1 && mappings[0].val.type === 'scvMap' ? mappings[0].val.value : [];
  requireEvidence(approved.size === routes.length && actual.length === approved.size && actual.every(({ key, val }) =>
    key.type === 'scvU64' && val.type === 'scvAddress' &&
    approved.get(key.value.toString()) === Address.fromScAddress(val.value).toString() && approved.delete(key.value.toString())),
  'receiver treasury map differs from the reviewed routes');
}

/** Preserve the documented byte order of all transfer coordinate fields. */
export function normalizeRouteCoordinates(coordinates) {
  return coordinates.map(({ transactionHash, scope, operationIndex, eventIndex, eventId }) =>
    ({ transactionHash, scope, operationIndex, eventIndex, eventId }));
}

/** Compare an immutable raw JSON-RPC export with a separately pinned review and the existing allocation audit. */
export function auditRouteRpcExport({ archive, review, reviewDigest, manifest, allocations }) {
  requireEvidence(object(review) && isHash(reviewDigest) && routeDigest(review) === reviewDigest,
    'review differs from the independent review pin');
  requireEvidence(review.version === ROUTE_RPC_AUDIT_VERSION &&
    (review.source === 'local-fixture' || review.source === ROUTE_EXPORT_SOURCE) &&
    typeof review.candidateRevision === 'string' && revision.test(review.candidateRevision) &&
    typeof review.captureRef === 'string' && review.captureRef.length > 0 && review.captureRef.length <= 256 &&
    review.captureRef.trim() === review.captureRef && /^[^\u0000-\u001f\u007f]+$/u.test(review.captureRef), 'invalid review provenance');
  requireEvidence(object(archive) && archive.source === review.source, 'export source differs from the review');
  requireEvidence(isHash(review.archiveDigest) && routeDigest(archive) === review.archiveDigest, 'export digest differs from the review');
  requireEvidence(object(manifest) && isHash(review.auditManifestDigest) && routeDigest(manifest) === review.auditManifestDigest,
    'allocation manifest differs from the review');
  const { pins, routes, deposits, releases } = manifest;
  const live = manifest.source === ROUTE_EXPORT_SOURCE;
  requireEvidence(manifest.version === ROUTE_AUDIT_VERSION && manifest.routeVersion === ROUTE_VERSION &&
    (live ? review.source === ROUTE_EXPORT_SOURCE && Array.isArray(archive.openingKeys) &&
      routeDigest(archive.openingKeys) === routeDigest(manifest.openingKeys) && review.protocol === 30 :
      manifest.source === ROUTE_FIXTURE_SOURCE) && isContract(pins?.receivingContract) && pins.receivingContract !== XLM_SAC &&
    isAccount(pins.authority) && isHash(pins.receiverCodeHash) && ledgerNumber(pins.resetAnchor?.ledger) &&
    isHash(pins.resetAnchor.ledgerHash) && Array.isArray(routes) && Array.isArray(deposits) && Array.isArray(releases),
  'invalid allocation evidence manifest');
  requireEvidence(result(archive.network, 'getNetwork').passphrase === TESTNET, 'export is not from the pinned test network');

  const times = new Map();
  const ledgers = readLedgers(archive.ledgers, times);
  const usedLedgers = new Set();
  function ledgerAt(sequence) {
    const entry = ledgers.get(sequence);
    requireEvidence(entry, 'missing ledger anchor for transaction or snapshot');
    requireEvidence(!live || entry.protocol === review.protocol, 'reviewed ledger protocol changed');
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
  const openingLedger = Number(opening.chain.evidenceLedger), closingLedger = Number(closing.chain.evidenceLedger);
  requireEvidence((live ? openingLedger > reset : openingLedger === reset) && closingLedger > openingLedger,
    'invalid opening or closing ledger cut');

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
    requireEvidence(Number.isInteger(rpcTx.applicationOrder) && rpcTx.applicationOrder > 0 &&
      rpcTx.applicationOrder < finalTransactionGroup, 'transaction does not have a real event application position');
    const pin = reviewed.get(rpcTx.txHash);
    requireEvidence(pin, 'reply does not match a reviewed transaction hash');
    requireEvidence(!seen.has(rpcTx.txHash), 'transaction reply replay');
    seen.add(rpcTx.txHash);
    const ledger = ledgerAt(pin.ledger);
    requireEvidence(rpcTx.ledger === pin.ledger && pin.ledger > openingLedger && pin.ledger <= closingLedger &&
      ledger.hash === pin.ledgerHash && rpcTx.createdAt === String(ledger.closeTime), 'transaction reply differs from its reviewed ledger');
    checkHistory(rpcTx, pin.ledger, 'getTransaction', times);
    const events = readEvents(record.events, pin.ledger, ledger.closeTime, times);
    const { version, chain, entries } = readSnapshot(record.entries);
    const snapshotLedger = Number(chain.evidenceLedger);
    requireEvidence(snapshotLedger >= pin.ledger && snapshotLedger <= closingLedger, 'receiver snapshot is outside the transaction ledger cut');
    const { transaction, coordinates } = captureTransaction(chain, rpcTx, events);
    requireEvidence(coordinates.length === 1 && coordinates[0].eventId === pin.eventId, 'transfer differs from the reviewed event identity');
    const pageDigest = routeDigest(events);
    const priorPage = pagesByLedger.get(pin.ledger);
    requireEvidence(priorPage === undefined || pageDigest === priorPage, 'conflicting complete event pages for one ledger');
    pagesByLedger.set(pin.ledger, pageDigest);
    const { operationIndex, eventIndex } = coordinates[0];
    const capture = { version, chain, transaction, entries, coordinates: normalizeRouteCoordinates(coordinates) };
    const { kind, row } = expected.get(pin.captureDigest);
    const { treasury, treasuryRouteId } = routesById.get(row.routeId);
    const receiver = { ...pins, networkPassphrase: TESTNET, xlmSac: XLM_SAC, instance: pins.receivingContract,
      treasury, routeId: treasuryRouteId, releaseId: row.releaseId, capStroops: row.amountStroops, refundDelay: '0' };
    // The trusted deposit readers check either equality or inequality with the selected treasury tag.
    // Here the tag selects the receiver's treasury config; the allocation audit separately binds the actual W tag.
    const stage = kind === 'release' ? kind : row.routeId === treasuryRouteId ? 'deposit-a' : 'deposit-b';
    const [instanceKey, codeKey] = captureKeys(receiver, stage);
    requireEvidence(entries.some(entry => entry.keyXdr === codeKey && Number(entry.lastModifiedLedger) <= pin.ledger),
      'receiver code snapshot is missing or newer than the transaction');
    validateObservation(receiver, stage, capture);
    if (live) checkReceiverRoutes(entries.find(entry => entry.keyXdr === instanceKey).entryXdr, routes);
    requireEvidence(routeDigest(capture) === pin.captureDigest, 'normalized transfer differs from the reviewed allocation evidence');
    observed.set(rpcTx.txHash, { ledger: pin.ledger, ledgerHash: ledger.hash, applicationOrder: rpcTx.applicationOrder,
      operationIndex, eventIndex, feeStroops: transaction.feeStroops });
    return capture;
  });
  requireEvidence(usedLedgers.size === ledgers.size, 'unexpected ledger anchors outside the reviewed evidence');
  checkChronology(times, ledgers);
  const report = auditSponsorRoutes({ manifest, approvedDigest: review.auditManifestDigest, opening, closing, captures, allocations });
  return { ...report, evidence: report.evidence.map(row => ({ ...row, ...observed.get(row.transactionHash) })),
    provenance: { source: review.source, status: review.source === 'local-fixture' ? 'local-fixture-only' : 'unverified-rpc-export',
      ledgerInclusion: 'not-established', candidateRevision: review.candidateRevision, captureRef: review.captureRef,
      reviewDigest, archiveDigest: review.archiveDigest } };
}

function checkChronology(times, ledgers) {
  let previous = 0, previousAnchor, previousSequence = 0, earliest = 0n;
  for (const sequence of [...times.keys()].sort((a, b) => a - b)) {
    const seconds = times.get(sequence);
    requireEvidence(seconds >= previous, 'ledger close times move backwards in sequence order');
    previous = seconds;
    const anchor = ledgers.get(sequence);
    // A history boundary represents a whole second, a header an exact instant.
    // Carry forward the earliest possible close, reserving 1 ms for every intervening slot.
    const lower = anchor?.effectiveTime ?? BigInt(seconds) * 1000n;
    const upper = anchor?.effectiveTime ?? lower + 999n;
    const next = previousSequence ? earliest + BigInt(sequence - previousSequence) : lower;
    earliest = lower > next ? lower : next;
    requireEvidence(earliest <= upper, 'effective ledger close times do not leave enough milliseconds for the ledger gap');
    if (anchor && previousAnchor && sequence === previousSequence + 1) {
      requireEvidence(anchor.inMilliseconds === (previousAnchor.protocol >= millisecondCloseTimeProtocol),
        'SCP time format differs from the preceding protocol');
    }
    previousSequence = sequence;
    previousAnchor = anchor;
  }
}

/** Bounded, complete Testnet contract scan. Linked header bytes can be
 * compared offline, but do not prove transaction inclusion or consensus. */
export function readContractInterval({ network, ledgerPages, eventPages }, { token, fromLedger, throughLedger }) {
  const count = throughLedger - fromLedger + 1;
  requireEvidence(isContract(token) && token !== XLM_SAC && isLedger(fromLedger) && isLedger(throughLedger) &&
    count > 0 && count <= 128 && Array.isArray(ledgerPages) && ledgerPages.length === count &&
    Array.isArray(eventPages) && eventPages.length === count && result(network, 'getNetwork').passphrase === TESTNET,
  'expected a bounded contract event interval on Testnet');
  const times = new Map(), ledgers = readLedgers(ledgerPages, times);
  let sequence = fromLedger, previous;
  const events = [], seen = new Set();
  for (const anchor of ledgers.values()) {
    requireEvidence(sequence === anchor.sequence && (!previous || previous.hash === anchor.previousHash),
      'disconnected or reordered ledger headers');
    const rows = readEvents(eventPages[sequence - fromLedger], sequence, anchor.closeTime, times, token);
    for (const { transactionIndex, operationIndex, inSuccessfulContractCall, ...event } of rows) {
      // Unlike the local lab's synthetic coordinates, the sole Soroban
      // operation has index zero in RPC's operation event array.
      requireEvidence(operationIndex === 0 && inSuccessfulContractCall !== false && !seen.has(event.txHash) &&
        !/^0+$/.test(event.txHash), 'expected distinct successful single-operation transaction identities');
      seen.add(event.txHash);
      events.push(event);
    }
    previous = anchor;
    sequence++;
  }
  checkChronology(times, ledgers);
  return events;
}
