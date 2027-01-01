import { isDeepStrictEqual } from 'node:util';
import { metadataPayloadDigest, validateCapture, validateSnapshot } from './audit.mjs';
import { predictContract } from './stellar.mjs';
import { ROUTE_EXPORT_SOURCE, ROUTE_VERSION, replaySponsorRoutes, routeDigest } from '../routes/index.mjs';
import { ROUTE_AUDIT_VERSION } from '../routes/audit.mjs';
import { ROUTE_RPC_AUDIT_VERSION, auditRouteRpcExport } from '../routes/rpc-audit.mjs';
import { TESTNET, XLM_SAC, isAccount, isHash, ledgerNumber, readRouteBalances, readRouteDeposit, readRouteRelease, uint, wAddress }
  from '../../tools/stellar/routes-v2.mjs';

const roleNames = ['deployer', 'authority', 'sponsorA', 'sponsorB', 'treasury1', 'treasury2', 'treasury3'];
const exercise = 'sponsor-routes';
const rpc = 'https://soroban-testnet.stellar.org';
const friendbot = 'https://friendbot.stellar.org';
const text = value => typeof value === 'string' && value.length > 0 && value.length <= 256 &&
  value === value.trim() && !/[\u0000-\u001f\u007f]/u.test(value);
const exact = (value, keys) => value && !Array.isArray(value) && typeof value === 'object' &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const utc = value => typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const fields = (value, keys) => Object.fromEntries(keys.map(key => [key, value[key]]));
const same = (expected, actual) => Object.keys(expected).every(key => expected[key] === actual[key]);

function requireRoute(condition, reason) {
  if (!condition) throw new Error(`Sponsor routes: ${reason}`);
}

function routePlan({ roles }) {
  return ['sponsorA', 'sponsorB', 'sponsorA'].map((sponsorId, i) => {
    const routeId = String(i + 1);
    return { routeId, sponsorId, source: roles[sponsorId], gameId: exercise, campaignId: i === 2 ? 'campaign2' : 'campaign1',
      roomId: `room${routeId}`, treasury: roles[`treasury${routeId}`], treasuryRouteId: routeId, limitStroops: i === 2 ? '500' : '1000' };
  });
}

function checkIntent(kind, expected, actual) {
  if (!exact(actual, Object.keys(expected))) return false;
  if (kind !== 'deploy') return same(expected, actual);
  return expected.wasmHash === actual.wasmHash && expected.salt === actual.salt && expected.authority === actual.authority &&
    Array.isArray(actual.routes) && actual.routes.length === expected.routes.length && expected.routes.every((row, i) =>
      exact(actual.routes[i], ['routeId', 'treasury']) && same(row, actual.routes[i]));
}

/** Exact receiver operations for the proposal, without obligations, fees or bounds. */
export function plannedActions(review) {
  requireRoute(review?.exercise === exercise && review.network === TESTNET && exact(review.roles, roleNames) &&
    roleNames.every(role => isAccount(review.roles[role])) && new Set(Object.values(review.roles)).size === roleNames.length &&
    isHash(review.wasmHash) && typeof review.allocationId === 'string' && /^[0-9a-f]{32}$/.test(review.allocationId),
  'invalid Testnet receiver operation scope');
  const { roles, contract, salt, wasmHash, allocationId } = review;
  requireRoute(isHash(salt) && contract !== XLM_SAC && contract === predictContract(roles.deployer, salt),
    'receiver address differs from deployer and salt');
  const routes = routePlan(review);
  return [
    ...roleNames.map(role => ['fund', null, roles[role], '100000000000', {}]),
    ['upload', roles.deployer, contract, '0', { wasmHash }],
    ['deploy', roles.deployer, contract, '0', { salt, wasmHash, authority: roles.authority,
      routes: routes.map(route => fields(route, ['routeId', 'treasury'])) }],
    ...routes.map(route => ['deposit', route.source, wAddress(contract, route.routeId), route.limitStroops,
      fields(route, ['routeId', 'campaignId', 'roomId', 'sponsorId'])]),
    ['release', roles.authority, roles.treasury1, '400', { routeId: '1', allocationId }],
  ].map(([kind, signer, recipient, amount, intent]) => ({ kind, signer, feePayer: signer, recipient, asset: 'XLM', amount, intent }));
}

/** Validate the ordered, unsent receiver exercise only; no grants, signatures or endpoint access. */
export function prepare(review) {
  requireRoute(typeof review?.revision === 'string' && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(review.revision) &&
    review.operator === 'Shipyard' && review.rpc === rpc && review.friendbot === friendbot && review.protocol === 30 &&
    exact(review.resetAnchor, ['ledger', 'ledgerHash']) && ledgerNumber(review.resetAnchor.ledger) && isHash(review.resetAnchor.ledgerHash) &&
    text(review.wasmPath) && text(review.projectId) && utc(review.issuedAt) && utc(review.expiresAt) && review.issuedAt < review.expiresAt,
  'invalid Testnet receiver scope');
  const { actions } = review;
  const expected = plannedActions(review);
  requireRoute(Array.isArray(actions) && actions.length === expected.length, 'incomplete or unexpected receiver actions');
  const seen = new Set();
  for (const [i, { intent, ...envelope }] of expected.entries()) {
    const { kind } = envelope;
    const action = actions[i];
    requireRoute(action && same(envelope, action) &&
      checkIntent(kind, intent, action.intent) && text(action.obligation) && !seen.has(action.obligation) &&
      ledgerNumber(action.minLedger) && ledgerNumber(action.maxLedger) && uint(action.minTime, 64) && uint(action.maxTime, 64) &&
      uint(action.maxInclusionFee, 32) && uint(action.maxResourceFee, 32), `invalid ordered ${kind} action`);
    const [minLedger, maxLedger, minTime, maxTime, inclusion, resource] =
      [action.minLedger, action.maxLedger, action.minTime, action.maxTime, action.maxInclusionFee, action.maxResourceFee].map(BigInt);
    requireRoute(minLedger >= BigInt(review.resetAnchor.ledger) && maxLedger > minLedger && maxLedger - minLedger <= 720n &&
      minTime > 0n && maxTime > minTime && maxTime - minTime <= 3600n && maxTime <= 253402300799n &&
      (kind === 'fund' ? inclusion === 0n && resource === 0n :
        inclusion >= 100n && resource > 0n && inclusion + resource <= 0xffff_ffffn), `invalid ${kind} bounds or fee caps`);
    seen.add(action.obligation);
  }
  return { intents: actions, blockers: [] };
}

function evidencePins(review) {
  return { receivingContract: review.contract, authority: review.roles.authority, receiverCodeHash: review.wasmHash,
    resetAnchor: review.resetAnchor };
}

function readRecords(review, records) {
  const { intents } = prepare(review);
  requireRoute(Array.isArray(records) && records.length <= intents.length, 'unexpected action records');
  const byObligation = new Map();
  const hashes = new Set();
  for (const record of records) {
    requireRoute(record && text(record.obligation) && isHash(record.hash) &&
      !byObligation.has(record.obligation) && !hashes.has(record.hash), 'invalid or replayed action record');
    byObligation.set(record.obligation, record);
    hashes.add(record.hash);
  }
  const pins = evidencePins(review);
  const found = [], missing = [];
  let previous;
  for (const action of intents) {
    const input = byObligation.get(action.obligation);
    if (!input) { missing.push(action.obligation); continue; }
    byObligation.delete(action.obligation);
    const { obligation, kind } = action;
    const { hash, raw } = input;
    const validated = validateCapture(review, action, hash, raw);
    const { ledger, ledgerHash, ledgerTime, order, status, fee, feePayer, fundingSource, serviceFee, serviceFeePayer, amount, capture } = validated;
    requireRoute(ledgerNumber(ledger) && isHash(ledgerHash) && Number.isSafeInteger(order) && order > 0 &&
      (status === 'applied' || status === 'failed') && uint(fee, 63) &&
      BigInt(ledger) >= BigInt(action.minLedger) && BigInt(ledger) <= BigInt(action.maxLedger) &&
      (kind === 'fund' || BigInt(fee) <= BigInt(action.maxInclusionFee) + BigInt(action.maxResourceFee)),
    'action capture is outside reviewed ledger or fee bounds');
    requireRoute(!previous || BigInt(previous.ledger) < BigInt(ledger) ||
      (previous.ledger === ledger && previous.ledgerHash === ledgerHash && previous.order < order),
    'confirmed actions differ from the reviewed order');
    const record = { obligation, kind, hash, ledger, ledgerHash, ledgerTime, order, status, fee, feePayer, amount };
    if (kind === 'fund') Object.assign(record, { fundingSource, serviceFee, serviceFeePayer });
    const reply = raw.transaction.result;
    const identity = fields(reply, ['envelopeXdr', 'resultXdr', 'createdAt']);
    record.receiptDigest = routeDigest(fields(reply, ['envelopeXdr', 'resultXdr', 'resultMetaXdr', 'createdAt']));
    record.receiptPayloadDigest = routeDigest({ ...identity, metadata: metadataPayloadDigest(reply.resultMetaXdr) });
    if (status === 'applied' && kind === 'deposit') {
      const transfer = readRouteDeposit(pins, capture);
      requireRoute(same({ routeId: action.intent.routeId, from: action.signer, amountStroops: action.amount }, transfer),
        'deposit differs from approved tag, source or amount');
      record.eventId = transfer.eventId;
    } else if (status === 'applied' && kind === 'release') {
      const transfer = readRouteRelease(pins, capture, { releaseId: review.allocationId, treasury: action.recipient,
        treasuryRouteId: action.intent.routeId, amountStroops: action.amount });
      record.eventId = transfer.eventId;
    }
    previous = record;
    found.push({ record, action, raw, capture });
  }
  requireRoute(byObligation.size === 0, 'unknown action obligation');
  return { found, missing };
}

/** Normalize exact-obligation receipts; never creates a verified result. */
export function observe(review, records) {
  const { found, missing } = readRecords(review, records);
  return { records: found.map(item => item.record), missing };
}

function inBook(approval, action) {
  const creator = {}, operator = {}, sponsors = new Map([['sponsorA', {}], ['sponsorB', {}]]);
  using book = replaySponsorRoutes({ approval, approvedDigest: routeDigest(approval) }, { creator, operator, sponsors });
  for (const route of approval.routes) book.issue(sponsors.get(route.sponsorId), route.routeId);
  const scope = route => ({ projectId: approval.projectId, ...fields(route, ['gameId', 'campaignId', 'roomId']) });
  return action({ book, creator, operator, sponsors, scope });
}

function bookApproval(review, opening, openingKeys, captures) {
  return { version: ROUTE_VERSION, source: ROUTE_EXPORT_SOURCE, projectId: review.projectId,
    expiresAt: Date.parse(review.expiresAt), pins: evidencePins(review), routes: routePlan(review),
    releases: [{ routeId: '1', releaseId: review.allocationId, amountStroops: '400' }], captures,
    opening: routeDigest(opening), openingKeys };
}

function openingBeforeTransfers(start, deploy, firstTransfer) {
  requireRoute(BigInt(start.ledger) >= BigInt(deploy.ledger) &&
    (start.ledger !== deploy.ledger || start.ledgerHash === deploy.ledgerHash) && BigInt(start.ledger) < BigInt(firstTransfer.ledger),
  'opening balance cut is outside the deployment-to-deposit interval');
}

/** Pre-send check only. Reconstruct attributed credit from original receipts; the durable
 * project journal, separate grant, current consent and signer guard still authorize effects. */
export function validateReleaseReservation(review, records, opening) {
  const { found, missing } = readRecords(review, records);
  requireRoute(missing.length === 1 && missing[0] === review.actions.at(-1).obligation &&
    found.every(({ record }) => record.status === 'applied'), 'release requires all preceding actions to be confirmed');
  const deploy = found.find(({ action }) => action.kind === 'deploy').record;
  const deposits = found.filter(({ action }) => action.kind === 'deposit');
  const start = validateSnapshot(review, opening);
  openingBeforeTransfers(start, deploy, deposits[0].record);
  const approval = bookApproval(review, start.capture, opening.keys, deposits.map(item => routeDigest(item.capture)));
  readRouteBalances(approval.pins, start.capture, approval.routes.map(route => route.treasury), { openingKeys: opening.keys });
  return inBook(approval, ({ book, operator, scope }) => {
    for (const [i, { capture }] of deposits.entries()) book.credit(operator, scope(approval.routes[i]), capture);
    return book.reserveRelease(operator, approval.releases[0]);
  });
}

function completeEvidence(review, records, opening, closing) {
  const { found, missing } = readRecords(review, records);
  requireRoute(!missing.length && found.every(({ record }) => record.status === 'applied'), 'missing or unsuccessful actions');
  const start = validateSnapshot(review, opening), end = validateSnapshot(review, closing);
  const deploy = found.find(({ action }) => action.kind === 'deploy').record;
  const transfers = found.filter(({ action }) => action.kind === 'deposit' || action.kind === 'release');
  openingBeforeTransfers(start, deploy, transfers[0].record);
  requireRoute(BigInt(end.ledger) >= BigInt(transfers.at(-1).record.ledger), 'closing balance cut predates release');
  const captureDigests = transfers.map(({ capture }) => routeDigest(capture));
  const closingDigest = routeDigest(end.capture);
  const approval = bookApproval(review, start.capture, opening.keys, [...captureDigests, closingDigest]);
  return { found, start, end, transfers, captureDigests, closingDigest, approval };
}

/** Retain once from the validated, durably authorized dispatcher receipts and cuts.
 * The independent reader never supplies or recreates the observed allocations. */
export function retainAllocationCut(review, records, openingRaw, closingRaw) {
  const { start, end, transfers, approval } = completeEvidence(review, records, openingRaw, closingRaw);
  return inBook(approval, ({ book, operator, scope }) => {
    for (const [i, route] of approval.routes.entries()) book.credit(operator, scope(route), transfers[i].capture);
    const [request] = approval.releases;
    requireRoute(book.reserveRelease(operator, request).applied, 'reviewed release was not reserved');
    book.confirmRelease(operator, request.releaseId, transfers.at(-1).capture);
    return { allocations: book.auditCut(operator), reconciliation: book.reconcile(operator, start.capture, end.capture),
      opening: start.capture, closing: end.capture, transfers: transfers.map(({ capture }) => capture) };
  });
}

function replayRefusals(approval, { opening, closing }, transfers) {
  const [first, second, late, release] = transfers;
  const [route1, route2, route3] = approval.routes;
  const [request] = approval.releases;
  const refusals = [];
  const refusal = ({ book, operator }, action, probe, reason, reference) => {
    const before = routeDigest(book.auditCut(operator));
    requireRoute(probe() === true, `unexpected replay behavior for ${action}`);
    requireRoute(routeDigest(book.auditCut(operator)) === before, `allocation changed during ${action}`);
    refusals.push({ action, layer: 'allocation-replay', reason, reference, unchanged: true });
  };
  const denied = (action, message) => {
    try { action(); } catch (error) { if (error.message === message) return true; throw error; }
    return false;
  };
  const tagOrScope = 'Deposit does not match the approved tag, source or room scope';

  // Change only the expected source in this isolated negative control. The candidate
  // receipt is unchanged and is decoded from its independently pinned XDR.
  inBook({ ...approval, routes: [{ ...route1, source: approval.pins.authority }, route2, route3] }, ctx => {
    refusal(ctx, 'wrong-source', () => denied(() => ctx.book.credit(ctx.operator, ctx.scope(route1), first.capture), tagOrScope),
      'source differs from the route binding', first.record.hash);
  });

  const attributedSurplus = inBook(approval, ctx => {
    const { book, operator, scope } = ctx;
    const credit = (route, item) => book.credit(operator, scope(route), item.capture);
    const reserve = () => book.reserveRelease(operator, request);
    refusal(ctx, 'insufficient-remainder', () => denied(reserve, 'Insufficient available credit for this route'),
      'release before attributed credit', release.record.hash);
    refusal(ctx, 'wrong-room', () => denied(() => book.credit(operator, scope(route2), first.capture), tagOrScope),
      'W tag differs from the request room scope', first.record.hash);
    credit(route1, first);
    refusal(ctx, 'duplicate-deposit', () => denied(() => credit(route1, first), 'Replayed transaction or event coordinates'),
      'duplicate transaction or event position', first.record.hash);
    credit(route2, second);
    credit(route3, late);
    requireRoute(reserve().applied, 'reviewed release was not reserved');
    book.confirmRelease(operator, request.releaseId, release.capture);
    refusal(ctx, 'release-replay', () => !reserve().applied && denied(() => book.confirmRelease(operator, request.releaseId,
      release.capture), 'Release is not reserved or is already confirmed'), 'allocation already released', release.record.hash);
    return BigInt(book.reconcile(operator, opening, closing).pool.unattributedStroops);
  });
  inBook(approval, ctx => {
    const { book, creator, operator, sponsors, scope } = ctx;
    book.credit(operator, scope(route1), first.capture);
    book.credit(operator, scope(route2), second.capture);
    book.retire(creator, route3.routeId);
    refusal(ctx, 'retired-tag', () => denied(() => book.issue(sponsors.get(route3.sponsorId), route3.routeId), 'Route is retired'),
      'retired tag cannot be reissued', late.record.hash);
    refusal(ctx, 'late-deposit', () => denied(() => book.credit(operator, scope(route3), late.capture), 'Route is not issued or is retired'),
      'credit is refused after retirement; no reassignment', late.record.hash);
    book.reserveRelease(operator, request);
    book.confirmRelease(operator, request.releaseId, release.capture);
    const cut = book.reconcile(operator, opening, closing);
    requireRoute(cut.pool.matches && cut.recipients.every(row => row.matches) &&
      BigInt(cut.pool.unattributedStroops) === attributedSurplus + BigInt(route3.limitStroops),
    'late deposit did not remain unallocated in the replay');
    refusals.at(-1).unattributedIncreaseStroops = route3.limitStroops;
  });
  return refusals;
}

function assembleArchive(opening, closing, transfers) {
  const ledgers = new Map();
  for (const raw of [opening, closing, ...transfers.map(item => item.raw)]) {
    requireRoute(raw.network?.result?.passphrase === TESTNET && Array.isArray(raw.ledgers), 'missing Testnet export reply');
    for (const envelope of raw.ledgers) {
      const [header] = envelope.result.ledgers;
      const prior = ledgers.get(header.sequence);
      requireRoute(!prior || routeDigest(prior.result.ledgers[0]) === routeDigest(header), 'conflicting export ledger anchors');
      if (!prior) ledgers.set(header.sequence, envelope);
    }
  }
  return { source: ROUTE_EXPORT_SOURCE, network: opening.network, ledgers: [...ledgers.values()].sort((a, b) =>
    a.result.ledgers[0].sequence - b.result.ledgers[0].sequence), opening: opening.entries, openingKeys: opening.keys,
  closing: closing.entries, transfers: transfers.map(item => fields(item.raw, ['transaction', 'events', 'entries'])) };
}

function independentInputs(review, { captureRef, actions, opening, closing }) {
  requireRoute(text(captureRef), 'missing independent source reference');
  const { found, start, end, transfers, captureDigests, closingDigest, approval } = completeEvidence(review, actions, opening, closing);
  const { source, pins, routes, releases: [request], opening: openingDigest } = approval;
  const refusals = replayRefusals(approval, { opening: start.capture, closing: end.capture }, transfers);
  const manifest = { version: ROUTE_AUDIT_VERSION, routeVersion: ROUTE_VERSION, source, projectId: review.projectId,
    pins, routes: routes.map(({ limitStroops, ...route }) => ({ ...route, retired: false })), openingDigest, closingDigest,
    openingKeys: opening.keys, deposits: routes.map(({ routeId, limitStroops }, i) =>
      ({ routeId, amountStroops: limitStroops, digest: captureDigests[i] })), releases: [{ ...request, digest: captureDigests.at(-1) }] };
  const archive = assembleArchive(opening, closing, transfers);
  const transactions = transfers.map(({ record }, i) => ({ captureDigest: captureDigests[i], transactionHash: record.hash,
    ledger: Number(record.ledger), ledgerHash: record.ledgerHash, eventId: record.eventId }));
  const independentReview = { version: ROUTE_RPC_AUDIT_VERSION, source, protocol: review.protocol,
    candidateRevision: review.revision, captureRef, scopeDigest: routeDigest(review), archiveDigest: routeDigest(archive),
    auditManifestDigest: routeDigest(manifest), actionEvidenceDigest: routeDigest({
      actions: found.map(({ record, raw }) => ({ obligation: record.obligation, hash: record.hash, raw })), opening, closing, refusals,
    }), transactions };
  return { review: independentReview, refusals, archive, manifest, transfers, start, end, records: found.map(item => item.record) };
}

/** Unsigned proposal for the independent reader to inspect and pin outside the dispatcher. */
export function proposeIndependentReview(review, independent) {
  const prepared = independentInputs(review, independent);
  const readback = auditRouteRpcExport({ ...prepared, allocations: [], reviewDigest: routeDigest(prepared.review) });
  return { review: prepared.review, refusals: prepared.refusals, readback: { ...readback, allocationComparison: 'not-performed' } };
}

function keyedEqual(actual, expected, key) {
  if (!Array.isArray(actual) || actual.length !== expected.length) return false;
  const remaining = new Map(expected.map(row => [row[key], row]));
  return remaining.size === expected.length && actual.every(row =>
    row && isDeepStrictEqual(row, remaining.get(row[key])) && remaining.delete(row[key]));
}

export function sameSnapshot(actual, expected) {
  if (!actual?.chain || actual.version !== expected.version) return false;
  const { evidenceLedger, evidenceLedgerHash, ...chain } = actual.chain;
  const { evidenceLedger: otherLedger, evidenceLedgerHash: otherHash, ...otherChain } = expected.chain;
  return isDeepStrictEqual(chain, otherChain) && (evidenceLedger !== otherLedger || evidenceLedgerHash === otherHash) &&
    keyedEqual(actual.entries, expected.entries, 'keyXdr');
}

function sameTransaction(actual, expected) {
  const { metaXdr, ...transaction } = actual;
  const { metaXdr: otherMeta, ...otherTransaction } = expected;
  return isDeepStrictEqual(transaction, otherTransaction) &&
    (metaXdr === otherMeta || metadataPayloadDigest(metaXdr) === metadataPayloadDigest(otherMeta));
}

function retainedAllocations(cut, { start, end, transfers, review }) {
  requireRoute(sameSnapshot(cut.opening, start.capture) && sameSnapshot(cut.closing, end.capture) &&
    cut.reconciliation?.ledger === cut.closing.chain.evidenceLedger, 'retained balance cuts differ from independent readback');
  requireRoute(Array.isArray(cut.transfers) && cut.transfers.length === transfers.length && Array.isArray(cut.allocations),
    'missing retained transfers or allocations');
  const byHash = new Map();
  for (const [i, { capture }] of transfers.entries()) {
    const original = cut.transfers[i];
    requireRoute(sameSnapshot(original, capture) && sameTransaction(original.transaction, capture.transaction) &&
      isDeepStrictEqual(original.coordinates, capture.coordinates), 'retained transfer differs from independent readback');
    byHash.set(capture.transaction.hash, { eventId: capture.coordinates[0].eventId,
      originalDigest: routeDigest(original), independentDigest: review.transactions[i].captureDigest });
  }
  const align = row => {
    const pin = byHash.get(row.transactionHash);
    requireRoute(pin && row.eventId === pin.eventId && row.digest === pin.originalDigest,
      'retained allocation is not bound to its original transfer');
    // The observations still come from the retained book. Translate only the
    // capture digest, after checking all receipt fields and snapshot entries.
    return { ...row, digest: pin.independentDigest };
  };
  return cut.allocations.map(row => ({ ...row, deposits: row.deposits.map(align), releases: row.releases.map(align) }));
}

/** Only call with reviewDigest and inclusionChecked supplied by the independent operator boundary. */
export function audit(review, observations, independent) {
  if (!isHash(independent?.reviewDigest) || !independent.review || !independent.opening || !independent.closing ||
      !independent.actions || !independent.refusals || !observations?.records || !observations.cut || observations.missing?.length) {
    return { verified: false, claims: [{ claim: 'independent-evidence', status: 'missing' }] };
  }
  requireRoute(routeDigest(independent.review) === independent.reviewDigest, 'independent review pin differs');
  const prepared = independentInputs(review, { ...independent, captureRef: independent.review.captureRef });
  requireRoute(routeDigest(prepared.review) === independent.reviewDigest &&
    routeDigest(prepared.refusals) === routeDigest(independent.refusals), 'independent inputs or refusal evidence differ from their review');
  const receiptPayloads = records => records.map(({ receiptDigest, ...payload }) => payload);
  requireRoute(isDeepStrictEqual(receiptPayloads(observations.records), receiptPayloads(prepared.records)),
    'dispatcher observations differ from independent readback');
  const allocations = retainedAllocations(observations.cut, prepared);
  const report = auditRouteRpcExport({ ...prepared, allocations, review: independent.review, reviewDigest: independent.reviewDigest });
  const expected = { remainder: ['600', '1000', '500'], recipientDeltas: ['400', '0', '0'], poolDelta: '2100' };
  const actual = { remainder: report.allocations.map(row => row.observed?.availableStroops ?? null),
    recipientDeltas: report.recipients.map(row => String(BigInt(row.observedStroops) - BigInt(row.openingStroops))),
    poolDelta: String(BigInt(report.pool.observedStroops) - BigInt(report.pool.openingStroops)) };
  const allocationMatches = report.matches && routeDigest(actual.remainder) === routeDigest(expected.remainder) &&
    routeDigest(actual.recipientDeltas) === routeDigest(expected.recipientDeltas) && report.pool.reservedStroops === '0';
  const { reconciliation } = observations.cut;
  const poolMatches = BigInt(actual.poolDelta) === BigInt(expected.poolDelta) + BigInt(report.pool.unattributedStroops) &&
    report.pool.matches && isDeepStrictEqual(reconciliation.pool, report.pool);
  const recipientsMatch = keyedEqual(reconciliation.recipients, report.recipients, 'treasury');
  const unattributed = report.pool.unattributedStroops;
  const inclusionChecked = observations.inclusionChecked === true;
  return { verified: allocationMatches && poolMatches && recipientsMatch && unattributed === '0' && inclusionChecked, claims: [
    { claim: 'ordered-action-readback', status: 'matched', records: prepared.records,
      originalReceipts: observations.records.map(({ obligation, receiptDigest }) => ({ obligation, receiptDigest })) },
    { claim: 'routed-credit-and-release', status: allocationMatches ? 'matched' : 'mismatch', expected, actual, report },
    { claim: 'pool-coverage', status: poolMatches ? (unattributed === '0' ? 'matched' : 'unattributed-surplus') : 'mismatch',
      openingStroops: report.pool.openingStroops, unattributedStroops: unattributed },
    { claim: 'recipient-balance-cuts', status: recipientsMatch ? 'matched' : 'mismatch' },
    { claim: 'allocation-refusals', status: 'matched', refusals: prepared.refusals },
    { claim: 'ledger-inclusion', status: inclusionChecked ? 'corroborated' : 'missing' },
  ], sources: { reviewDigest: independent.reviewDigest, captureRef: independent.review.captureRef,
    archiveDigest: prepared.review.archiveDigest, actionEvidenceDigest: prepared.review.actionEvidenceDigest } };
}
