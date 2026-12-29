import { createHash } from 'node:crypto';
import { Networks } from '@stellar/stellar-sdk';
import { checkAccounting } from './accounting.mjs';
import { CampaignBook } from './campaign.mjs';
import { captureKeys, captureTransaction, decodeTransfers, validateObservation } from './xdr.mjs';

const digest = /^[0-9a-f]{64}$/;
const eventLimit = 10000;
const ledgerNumber = value => Number.isInteger(value) && value > 0 && value <= 0x7fff_ffff;

function requireThat(condition, reason) {
  if (!condition) throw new Error(`Capture: ${reason}`);
}

async function ledgerHash(request, sequence) {
  const result = await request('getLedgers', {startLedger:sequence, pagination:{limit:1}});
  const ledger = result?.ledgers?.[0];
  requireThat(result?.ledgers?.length === 1 && ledger?.sequence === sequence &&
    typeof ledger.hash === 'string' && digest.test(ledger.hash), 'missing or conflicting ledger anchor');
  return ledger.hash;
}

async function checkedNetwork(request, pins) {
  const network = await request('getNetwork');
  requireThat(network?.passphrase === Networks.TESTNET && network.passphrase === pins.networkPassphrase,
    'RPC network differs from pinned testnet');
  const health = await request('getHealth');
  requireThat(health?.status === 'healthy' && ledgerNumber(health.latestLedger), 'RPC health is unavailable');
  const anchor = Number(pins.resetAnchor.ledger);
  requireThat(ledgerNumber(anchor) && String(anchor) === pins.resetAnchor.ledger && anchor <= health.latestLedger &&
    (await ledgerHash(request, anchor)) === pins.resetAnchor.ledgerHash, 'RPC reset anchor differs from approved epoch');
  return health.latestLedger;
}

/** Return a current numeric ledger only after verifying the network and reset epoch. */
export async function checkedLedger(request, pins) {
  const latest = await checkedNetwork(request, pins);
  if (String(latest) !== pins.resetAnchor.ledger) await ledgerHash(request, latest);
  return latest;
}

/** Collect a transaction, its real transfer cursors, and one current state snapshot. Never submits. */
export async function captureStep(request, pins, kind, hash) {
  requireThat(typeof hash === 'string' && digest.test(hash), 'invalid transaction hash');
  const keys = captureKeys(pins, kind);
  const latest = await checkedNetwork(request, pins);
  const rpcTransaction = await request('getTransaction', {hash});
  requireThat(rpcTransaction?.status === 'SUCCESS' && rpcTransaction.txHash === hash && rpcTransaction.feeBump === false,
    'RPC transaction missing, mismatched, failed, or fee bump');
  const {ledger} = rpcTransaction;
  requireThat(ledgerNumber(ledger) && ledger >= Number(pins.resetAnchor.ledger), 'transaction outside approved ledger epoch');
  const [events, snapshot] = await Promise.all([
    request('getEvents', {startLedger:ledger, endLedger:ledger + 1,
      filters:[{contractIds:[pins.xlmSac]}], pagination:{limit:eventLimit}}),
    request('getLedgerEntries', {keys}),
  ]);
  requireThat(Array.isArray(events?.events) && ledgerNumber(events.oldestLedger) && ledgerNumber(events.latestLedger) &&
    events.oldestLedger <= ledger && ledger <= events.latestLedger, 'RPC event history unavailable');
  requireThat(events.events.length < eventLimit, 'RPC event page saturated');

  const evidenceLedger = snapshot?.latestLedger;
  requireThat(ledgerNumber(evidenceLedger) && evidenceLedger >= Math.max(latest, ledger), 'stale or missing snapshot ledger');
  requireThat(Array.isArray(snapshot.entries) && snapshot.entries.length === keys.length, 'missing or extra snapshot entries');
  const entries = snapshot.entries.map(entry => {
    requireThat(typeof entry?.key === 'string' && typeof entry.xdr === 'string' && ledgerNumber(entry.lastModifiedLedgerSeq),
      'invalid RPC snapshot entry');
    return {keyXdr:entry.key, entryXdr:entry.xdr, lastModifiedLedger:String(entry.lastModifiedLedgerSeq)};
  });
  const {networkPassphrase, resetAnchor, xlmSac, receivingContract} = pins;
  const chain = {networkPassphrase, resetAnchor:{...resetAnchor}, xlmSac, receivingContract, evidenceLedger:String(evidenceLedger),
    evidenceLedgerHash:await ledgerHash(request, evidenceLedger)};
  const {transaction, coordinates} = captureTransaction(chain, rpcTransaction, events.events);
  const capture = {chain, transaction, coordinates, entries};
  validateObservation(pins, kind, capture);
  return capture;
}

/** Revalidate an archived stage against the approved receiver routes as well as channel pins. */
export function validateStage(config, kind, capture) {
  return validateObservation(config.pins, kind, capture, config.routes);
}

/** Validate both direct deposits together before either one is credited. */
export function validateDeposits(config, captures) {
  const {pins, routes, allowedSources, depositStroops} = config;
  const a = captures['deposit-a'], b = captures['deposit-b'];
  requireThat(a && b, 'both deposit captures are required');
  requireThat(a.transaction.hash !== b.transaction.hash, 'expected distinct deposit transactions');
  const deposits = [validateStage(config, 'deposit-a', a), validateStage(config, 'deposit-b', b)];
  requireThat(deposits[0].eventId !== deposits[1].eventId, 'expected distinct deposit events');
  requireThat(deposits.every((deposit, i) => deposit.routeId === routes[i].routeId && allowedSources.includes(deposit.from) &&
    deposit.amountStroops === depositStroops && BigInt(deposit.amountStroops) >= BigInt(pins.capStroops)),
  'deposit does not match the approved source, route or amount');
  return deposits;
}

/** Shared structural replay for a full or partial staged capture. Individual XDR must be checked separately. */
export function orderedCaptureHistory(captures) {
  const { 'deposit-a': depositA, 'deposit-b': depositB, release, open, close, close_start: closeStart, refund } = captures;
  const deposits = [depositA, depositB].filter(Boolean);
  requireThat(!(close && closeStart) && (!release || deposits.length === 2) && (!open || release) &&
    (!(close || closeStart) || open) && (!refund || close || closeStart), 'missing or conflicting capture stages');
  const prior = (a, b) => {
    const left = Number(a.transaction.ledger), right = Number(b.transaction.ledger);
    return left < right || (left === right && a.coordinates[0] && b.coordinates[0] &&
      a.coordinates[0].eventId < b.coordinates[0].eventId);
  };
  const closed = close ?? closeStart;
  requireThat((!release || deposits.every(deposit => prior(deposit, release))) && (!open || prior(release, open)) &&
    (!closed || Number(open.chain.evidenceLedger) < Number(closed.transaction.ledger)) &&
    (!refund || Number(closed.chain.evidenceLedger) < Number(refund.transaction.ledger)),
    'ledger movements are missing, duplicated, or out of order');
  const sorted = [...deposits, release, open, closed, refund].filter(Boolean);
  if (!sorted.length) return { sorted, last: null };
  const last = refund ?? closed ?? open ?? release ??
    deposits.reduce((latest, capture) => Number(capture.chain.evidenceLedger) > Number(latest.chain.evidenceLedger) ? capture : latest);
  const anchors = new Map(), transactions = new Set(), latest = Number(last.chain.evidenceLedger);
  for (const { chain: { evidenceLedger, evidenceLedgerHash }, transaction: { hash } } of sorted) {
    requireThat(Number(evidenceLedger) <= latest && (!anchors.has(evidenceLedger) || anchors.get(evidenceLedger) === evidenceLedgerHash),
      'conflicting capture ledger anchors');
    requireThat(!transactions.has(hash), 'reused transaction in different capture stages');
    transactions.add(hash);
    anchors.set(evidenceLedger, evidenceLedgerHash);
  }
  if (deposits.length === 2 && prior(depositB, depositA)) [sorted[0], sorted[1]] = [sorted[1], sorted[0]];
  return { sorted, last };
}

/** Independent funding diagnostic, deliberately not a receipt or settlement replay. */
export function replayFunding(config, captures) {
  const {pins, routes, allowedSources, depositStroops} = config;
  const deposits = validateDeposits(config, captures);
  const {transfer} = validateStage(config, 'release', captures.release);
  orderedCaptureHistory({ 'deposit-a': captures['deposit-a'], 'deposit-b': captures['deposit-b'], release: captures.release });
  const {releaseId, campaignId, capStroops} = pins;
  using book = new CampaignBook(':memory:', {...pins, routes, allowedSources});
  for (const deposit of deposits) book.credit(deposit);
  book.reserveRelease({releaseId, campaignId, amountStroops:capStroops}, pins);
  book.confirmRelease(releaseId, transfer);
  const campaigns = routes.map(({campaignId, routeId}, i) => {
    const {creditedStroops, releasedStroops, releasableStroops} = book.balance(campaignId);
    const allocation = i === 0 ? capStroops : '0';
    requireThat(creditedStroops === depositStroops && releasedStroops === allocation &&
      releasableStroops === String(BigInt(depositStroops) - BigInt(allocation)), 'campaign funding replay does not reconcile');
    return {campaignId, routeId, creditedStroops, releasedStroops, releasableStroops};
  });
  return {label:'Funding only — no model, game or settlement proof.', campaigns};
}

const evidenceCoordinates = ({transactionHash, eventId, scope, operationIndex, eventIndex}) =>
  ({transactionHash, eventId, scope, operationIndex, eventIndex});
const evidenceTokens = ({promptTokens, outputTokens}) => ({promptTokens, outputTokens});
const sectionHash = value => createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
const pinKinds = ['crew-lock', 'game-harness', 'operator-config'];

function expectOrigin(record, origin, source) {
  requireThat(record && (record.origin === undefined || record.origin === origin) &&
    (record.source === undefined || record.source === source) &&
    (record.captureSource === undefined || record.captureSource === source), 'mixed evidence sources');
}

function singleton(rows) {
  requireThat(Array.isArray(rows) && rows.length === 1, 'expected one confirmed sponsored decision chain');
  return rows[0];
}

function measuredEvidence(meterEvidence, gatewayOrigin, operatorOrigin, source) {
  expectOrigin(meterEvidence, operatorOrigin, source);
  expectOrigin(meterEvidence.gateway, gatewayOrigin, source);
  expectOrigin(meterEvidence.operator, operatorOrigin, source);
  const {gateway, operator} = meterEvidence;
  const {attemptId:measurementId, totals} = singleton(gateway.measurements);
  const {tariffVersion} = operator;
  const {decisionId, seatId} = singleton(operator.decisions);
  const {attemptId, decisionId:attemptDecision, status, reservationStroops, maximumTokens, providerCost} = singleton(operator.attempts);
  const {receiptId, attemptId:receiptAttempt, chargeStroops, authorizationId} = singleton(operator.receipts);
  const {authorizationId:acknowledgedId, cumulativeStroops} = singleton(operator.authorizations);
  const {actionId, decisionId:actionDecision, receiptId:actionReceipt} = singleton(operator.actions);
  requireThat([decisionId, seatId, attemptId, receiptId, authorizationId, actionId].every(
    id => typeof id === 'string' && /^[0-9a-f]{32}$/.test(id)) &&
    tariffVersion === 'xlm-stroops-tokens-v1' && decisionId === attemptDecision && decisionId === actionDecision &&
    attemptId === measurementId && attemptId === receiptAttempt && receiptId === actionReceipt &&
    authorizationId === acknowledgedId && status === 'measured' &&
    BigInt(chargeStroops) > 0n && chargeStroops === cumulativeStroops, 'missing or mismatched confirmed action and meter records');
  return {
    gateway:{origin:gatewayOrigin, measurements:[{attemptId, totals:evidenceTokens(totals)}]},
    operator:{origin:operatorOrigin, tariffVersion, decisions:[{decisionId, seatId}],
      attempts:[{attemptId, decisionId, status, reservationStroops, maximumTokens:evidenceTokens(maximumTokens),
        providerCost:providerCost === null ? null : {units:providerCost.units, decimalPlaces:providerCost.decimalPlaces}}],
      receipts:[{receiptId, attemptId, chargeStroops, authorizationId}],
      authorizations:[{authorizationId, cumulativeStroops}],
      actions:[{actionId, decisionId, receiptId}]},
  };
}

/** Assemble a single finished match. The operator must first check durable completion and journal correspondence. */
export function assembleRun({config, captures, meterEvidence, capturedAt, inputs, source}) {
  const {pins, purpose, candidateRevision, routes} = config;
  requireThat(purpose === 'match' && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(candidateRevision),
    'expected a reviewed match configuration');
  requireThat(source === 'stellar-rpc' || source === 'synthetic', 'unrecognized evidence source');
  const synthetic = source === 'synthetic';
  const ledgerOrigin = synthetic ? 'synthetic' : 'ledger-capture';
  const gatewayOrigin = synthetic ? 'synthetic' : 'gateway-report';
  const operatorOrigin = synthetic ? 'synthetic' : 'operator-assertion';
  requireThat(typeof capturedAt === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|\+00:00)$/.test(capturedAt) &&
    Number.isFinite(Date.parse(capturedAt)), 'expected a UTC capture time');
  requireThat(inputs && Object.keys(inputs).length === pinKinds.length && pinKinds.every(kind =>
    typeof inputs[kind] === 'string' && digest.test(inputs[kind])), 'missing or unexpected approved input digests');

  const metered = measuredEvidence(meterEvidence, gatewayOrigin, operatorOrigin, source);
  const kinds = ['deposit-a', 'deposit-b', 'release', 'open', 'close'];
  if (captures.refund) kinds.push('refund');
  requireThat(!captures.close_start && kinds.every(kind => captures[kind]), 'incomplete or unsuccessful match capture');
  expectOrigin(captures, ledgerOrigin, source);
  for (const kind of kinds) expectOrigin(captures[kind], ledgerOrigin, source);

  const deposits = validateDeposits(config, captures);
  const {transfer:release} = validateStage(config, 'release', captures.release);
  const {transfer:funding} = validateStage(config, 'open', captures.open);
  const {transfer:closeReturn} = validateStage(config, 'close', captures.close);
  const returned = captures.refund ? validateStage(config, 'refund', captures.refund).transfer : closeReturn;
  const closeTransfers = decodeTransfers(captures.close.chain, captures.close.transaction, captures.close.coordinates);
  const payout = closeTransfers.find(transfer => transfer.from === pins.instance && transfer.to === pins.recipient);
  requireThat(payout && funding.eventId < payout.eventId && !(closeReturn && captures.refund) &&
    (!returned || payout.eventId < returned.eventId), 'ledger movements are missing, duplicated, or out of order');
  const { sorted, last } = orderedCaptureHistory(captures);
  const transactions = sorted.map(({transaction:{hash, ledger, envelopeXdr, resultXdr, metaXdr, feeStroops}}) =>
    ({hash, ledger, envelopeXdr, resultXdr, metaXdr, feeStroops}));
  const entries = last.entries.map(({keyXdr, entryXdr, lastModifiedLedger}) => ({keyXdr, entryXdr, lastModifiedLedger}));
  const {networkPassphrase, resetAnchor, evidenceLedger, evidenceLedgerHash, xlmSac, receivingContract} = last.chain;
  const chain = {networkPassphrase, resetAnchor:{ledger:resetAnchor.ledger, ledgerHash:resetAnchor.ledgerHash},
    evidenceLedger, evidenceLedgerHash, xlmSac, receivingContract};
  const {instance, codeHash, treasury, recipient, commitmentPublicKey, refundDelay, capStroops, campaignId, releaseId} = pins;
  const ledger = {origin:ledgerOrigin, chain, channel:{instance, codeHash, treasury, recipient, commitmentPublicKey, refundDelay, capStroops},
    transactions, entries};

  const residual = BigInt(funding.amountStroops) - BigInt(payout.amountStroops) - BigInt(returned?.amountStroops ?? '0');
  requireThat(residual === 0n, 'positive remainder requires a verified treasury return');
  const movement = (kind, transfer) => ({kind, amountStroops:transfer.amountStroops, evidence:evidenceCoordinates(transfer)});
  const movements = [movement('funding', funding), movement('payout', payout)];
  if (returned) movements.push(movement('refund', returned));
  const credits = deposits.map((deposit, i) => ({campaignId:routes[i].campaignId, routeId:deposit.routeId,
    amountStroops:deposit.amountStroops, deposit:evidenceCoordinates(deposit)}));
  const accounting = {campaignId, allocationStroops:release.amountStroops, release:evidenceCoordinates(release), movements,
    closeTransactionHash:captures.close.transaction.hash, residualStroops:residual.toString(), refundStatus:returned ? 'confirmed' : 'not-needed'};
  const gateway = metered.gateway;
  const operator = {...metered.operator, routes:routes.map(({campaignId, routeId, treasury}) => ({campaignId, routeId, treasury})),
    credits, accounting};
  const manifest = {mode:synthetic ? 'synthetic' : 'recorded', captureSource:source, runId:releaseId, candidateRevision, capturedAt,
    inputs:[...pinKinds.map(kind => ({kind, sha256:inputs[kind]})),
      ...[['ledger-capture', ledger], ['gateway-report', gateway], ['operator-record', operator]]
        .map(([kind, value]) => ({kind, sha256:sectionHash(value)}))]};
  const run = {schemaVersion:1, manifest, ledger, gateway, operator};
  checkAccounting(run);
  return run;
}
