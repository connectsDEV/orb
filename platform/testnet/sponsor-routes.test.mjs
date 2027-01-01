import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { observe, plannedActions, prepare, audit, validateReleaseReservation } from './sponsor-routes.mjs';
import { metadataPayloadDigest } from './audit.mjs';
import { predictContract } from './stellar.mjs';
import { openSponsorRoutes, replaySponsorRoutes, routeDigest, ROUTE_EXPORT_SOURCE, ROUTE_VERSION } from '../routes/index.mjs';
import { ROUTE_AUDIT_VERSION } from '../routes/audit.mjs';
import { auditRouteRpcExport, normalizeRouteCoordinates, ROUTE_RPC_AUDIT_VERSION } from '../routes/rpc-audit.mjs';
import { closeTime, ledgerAnchor, makeRouteRpcFixture } from '../routes/rpc-fixture.mjs';
import { TESTNET, readRouteBalances, wAddress } from '../../tools/stellar/routes-v2.mjs';
import { routeFixture } from '../../tools/stellar/routes-v2-fixture.mjs';
import { captureTransaction } from '../../tools/stellar/xdr.mjs';

const { Account, Address, Operation, StrKey, TransactionBuilder, xdr } =
  createRequire(new URL('../../tools/stellar/package.json', import.meta.url))('@stellar/stellar-sdk');
const publicId = byte => StrKey.encodeEd25519PublicKey(Buffer.alloc(32, byte));
const revision = '75'.repeat(20);

function scope() {
  const roles = Object.fromEntries(['deployer', 'authority', 'sponsorA', 'sponsorB', 'treasury1', 'treasury2', 'treasury3']
    .map((key, index) => [key, publicId(index + 1)]));
  const salt = '38'.repeat(32), wasmHash = '44'.repeat(32), allocationId = '53'.repeat(16);
  const contract = predictContract(roles.deployer, salt);
  const routes = ['1', '2', '3'].map(routeId => ({ routeId, treasury: roles[`treasury${routeId}`] }));
  const fund = Object.values(roles).map(role => ['fund', null, role, '100000000000', {}]);
  const actions = [
    ...fund,
    ['upload', roles.deployer, contract, '0', { wasmHash }],
    ['deploy', roles.deployer, contract, '0', { salt, wasmHash, authority: roles.authority, routes }],
    ...routes.map(({ routeId }, i) => {
      const sponsorId = i === 1 ? 'sponsorB' : 'sponsorA';
      return ['deposit', roles[sponsorId], wAddress(contract, routeId), i === 2 ? '500' : '1000',
        { routeId, campaignId: i === 2 ? 'campaign2' : 'campaign1', roomId: `room${routeId}`, sponsorId }];
    }),
    ['release', roles.authority, roles.treasury1, '400', { routeId: '1', allocationId }],
  ].map(([kind, signer, recipient, amount, intent], i) => ({ obligation: `w-${i}`, kind, signer, feePayer: signer,
    recipient, asset: 'XLM', amount, intent, minLedger: '75', maxLedger: '125', minTime: '1798329600', maxTime: '1798333000',
    maxInclusionFee: signer ? '100' : '0', maxResourceFee: signer ? '1000000' : '0' }));
  return { exercise: 'sponsor-routes', network: TESTNET, rpc: 'https://soroban-testnet.stellar.org',
    friendbot: 'https://friendbot.stellar.org', projectId: 'project', operator: 'Shipyard', protocol: 30,
    resetAnchor: { ledger: '75', ledgerHash: '66'.repeat(32) }, revision, roles, salt, allocationId, wasmHash, contract,
    wasmPath: 'reviewed-receiver.wasm', issuedAt: '2026-12-27T00:00:00.000Z', expiresAt: '2026-12-27T01:00:00.000Z', actions };
}

function swapped([a, b]) { return [b, a]; }

test('preparation preserves exact approved receiver operations and refuses altered W scope', () => {
  const review = scope();
  const { actions, ...input } = review;
  assert.deepEqual(plannedActions(input), actions.map(({ obligation, minLedger, maxLedger, minTime, maxTime,
    maxInclusionFee, maxResourceFee, ...semantic }) => semantic));
  assert.deepEqual(prepare(review), { intents: actions, blockers: [] });
  const invalid = [
    r => { r.salt = '39'.repeat(32); r.actions[8].intent.salt = r.salt; },
    r => { r.roles.treasury2 = r.roles.authority; },
    r => { r.network = 'Public Global Stellar Network ; September 2015'; },
    r => { r.actions.splice(9, 2, ...swapped(r.actions.slice(9, 11))); },
    r => { r.actions[8].intent.routes.splice(0, 2, ...swapped(r.actions[8].intent.routes.slice(0, 2))); },
    r => { r.actions[9].intent.roomId = 'room2'; },
    r => { r.actions[10].feePayer = r.roles.sponsorA; },
    r => { r.actions[10].recipient = r.actions[9].recipient; },
    r => { r.actions[10].obligation = r.actions[9].obligation; },
    r => { r.actions[11].amount = '0500'; },
    r => { r.actions[12].amount = '401'; },
    r => { r.actions[12].maxTime = '1798334000'; },
  ];
  for (const mutate of invalid) {
    const changed = structuredClone(review);
    mutate(changed);
    assert.throws(() => prepare(changed), /Sponsor routes:/);
  }
});

test('absent receipts stay missing; untrusted status and a hash cannot certify an action', () => {
  const review = scope();
  const empty = observe(review, []);
  assert.deepEqual(empty.missing, review.actions.map(({ obligation }) => obligation));
  assert.equal(audit(review, empty, {}).verified, false);
  assert.throws(() => validateReleaseReservation(review, [], {}), /requires all preceding actions/);
  const fake = { obligation: review.actions[0].obligation, hash: 'aa'.repeat(32), status: 'applied', raw: {} };
  assert.throws(() => observe(review, [fake]), /Independent W audit:/);
  assert.throws(() => observe(review, [fake, { ...fake, obligation: review.actions[1].obligation }]), /replayed/);
});

test('independent receipt metadata may interleave distinct keys without changing its payload identity', () => {
  const review = scope(), [action] = review.actions;
  const reset = ledgerAnchor(75);
  const current = ledgerAnchor(76, undefined, 100, 30, Buffer.from(reset.hash, 'hex'));
  review.resetAnchor.ledgerHash = reset.hash;
  const source = publicId(79);
  const tx = new TransactionBuilder(new Account(source, '1'), { fee: '100', networkPassphrase: TESTNET })
    .addOperation(Operation.createAccount({ destination: action.recipient, startingBalance: '10000.0000000' })).setTimeout(0).build();
  const envelope = tx.toEnvelope();
  // External-envelope fixture only; no signature is generated and nothing can be sent.
  envelope.value.signatures.push(new xdr.DecoratedSignature({ hint: Buffer.alloc(4), signature: Buffer.alloc(64) }));
  const hash = Buffer.from(tx.hash()).toString('hex');
  const result = new xdr.TransactionResult({ feeCharged: 100n, ext: xdr.TransactionResultExt.v0(),
    result: xdr.TransactionResultResult.txSuccess([
      xdr.OperationResult.opInner(xdr.OperationResultTr.createAccount(xdr.CreateAccountResult.createAccountSuccess())),
    ]) });
  const ext = xdr.ExtensionPoint.v0();
  const at = (id, balance, lastModifiedLedgerSeq) => new xdr.LedgerEntry({ ext, lastModifiedLedgerSeq,
    data: xdr.LedgerEntryData.account(new xdr.AccountEntry({ accountId: Address.fromString(id).toScAddress().value,
      balance, seqNum: 0n, numSubEntries: 0, inflationDest: null, flags: 0, homeDomain: '', thresholds: Buffer.alloc(4),
      signers: [], ext: xdr.AccountEntryExt.v0() })) });
  const amount = BigInt(action.amount);
  const changes = [
    xdr.LedgerEntryChange.ledgerEntryState(at(source, amount * 2n, 75)),
    xdr.LedgerEntryChange.ledgerEntryUpdated(at(source, amount, 76)),
    xdr.LedgerEntryChange.ledgerEntryCreated(at(action.recipient, amount, 76)),
  ];
  const metadata = order => xdr.TransactionMeta.v4(new xdr.TransactionMetaV4({ ext,
    txChangesBefore: [], txChangesAfter: [],
    operations: [new xdr.OperationMetaV2({ ext, events: [], changes: order.map(index => changes[index]) })],
    sorobanMeta: null, events: [], diagnosticEvents: [] })).toXDR('base64');
  const window = { oldestLedger: 75, latestLedger: 76, oldestLedgerCloseTime: Number(reset.ledgerCloseTime),
    latestLedgerCloseTime: Number(current.ledgerCloseTime) };
  const rpc = result => ({ jsonrpc: '2.0', id: 1, result });
  const record = resultMetaXdr => ({ obligation: action.obligation, hash, raw: {
    network: rpc({ passphrase: TESTNET, protocolVersion: 30, friendbotUrl: review.friendbot }),
    ledgers: [reset, current].map(row => rpc({ ...window, cursor: String(row.sequence), ledgers: [row] })),
    transaction: rpc({ ...window, oldestLedgerCloseTime: reset.ledgerCloseTime, latestLedgerCloseTime: current.ledgerCloseTime,
      status: 'SUCCESS', feeBump: false, txHash: hash, ledger: 76, createdAt: current.ledgerCloseTime, applicationOrder: 1,
      envelopeXdr: envelope.toXDR('base64'), resultXdr: result.toXDR('base64'), resultMetaXdr }),
  } });

  const [original, independent] = [[0, 1, 2], [2, 0, 1]].map(order => observe(review, [record(metadata(order))]).records[0]);
  assert.notEqual(original.receiptDigest, independent.receiptDigest);
  assert.equal(original.receiptPayloadDigest, independent.receiptPayloadDigest);
  assert.notEqual(metadataPayloadDigest(metadata([0, 1, 2])), metadataPayloadDigest(metadata([1, 0, 2])));
});

// Unsigned synthetic XDR exercising the three-route export/replay adapter's real
// schema. It never enters the driver as a purported independent Testnet capture.
function routeExport() {
  const f = routeFixture();
  const thirdTreasury = publicId(0xee);
  const { resetAnchor, bind, exportArchive } = makeRouteRpcFixture(75, 102,
    sequence => ledgerAnchor(sequence, closeTime(sequence), sequence === 102 ? 300 : 100));
  const pins = { ...f.pins, resetAnchor };
  const routes = [f.treasury, f.otherTreasury, thirdTreasury].map((treasury, index) => ({
    routeId: String(index + 1), treasuryRouteId: String(index + 1), treasury, gameId: 'sponsor-routes',
    campaignId: index === 2 ? 'campaign2' : 'campaign1', roomId: `room${index + 1}`,
    source: index === 1 ? f.sourceB : f.sourceA, sponsorId: index === 1 ? 'sponsorB' : 'sponsorA',
    limitStroops: index === 2 ? '500' : '1000',
  }));
  const release = f.release(99, { tag: '1', units: 400n });
  const [instance, code] = release.entries;
  const value = xdr.LedgerEntryData.fromXDR(instance.entryXdr, 'base64');
  const config = value.value.val.value.storage.find(row => row.key.value === 'config').val.value;
  const map = config.find(row => row.key.value === 'routes').val.value;
  map.splice(0, map.length, ...routes.map(({ routeId, treasury }) => new xdr.ScMapEntry({
    key: xdr.ScVal.scvU64(BigInt(routeId)), val: Address.fromString(treasury).toScVal(),
  })));
  const receiverEntries = [{ ...instance, entryXdr: value.toXDR('base64') }, code];
  const deposits = routes.map((route, i) => bind({ ...f.deposit(90 + 2 * i, route.source, f.w(route.routeId),
    BigInt(route.limitStroops)), entries: receiverEntries }));
  const captures = [...deposits, bind({ ...release, entries: [...receiverEntries, release.entries[2]] })];
  function balanceCut(ledger, pool, first) {
    const cut = f.balances(ledger, pool, first, 3000);
    const thirdId = Address.fromString(thirdTreasury).toScAddress().value;
    const third = xdr.LedgerEntryData.account(new xdr.AccountEntry({ accountId: thirdId, balance: 5000n, seqNum: 0n,
      numSubEntries: 0, inflationDest: null, flags: 0, homeDomain: '', thresholds: Buffer.alloc(4), signers: [], ext: xdr.AccountEntryExt.v0() }));
    cut.entries.push({ keyXdr: xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: thirdId })).toXDR('base64'),
      entryXdr: third.toXDR('base64'), lastModifiedLedger: String(ledger) });
    return bind(cut);
  }
  const opening = balanceCut(85, 0, 2000), closing = balanceCut(102, 2100, 2400);
  const openingKeys = opening.entries.map(row => row.keyXdr);
  opening.entries.shift();
  const source = ROUTE_EXPORT_SOURCE, openingDigest = routeDigest(opening), closingDigest = routeDigest(closing);
  const releaseRequest = { routeId: '1', releaseId: f.releaseId, amountStroops: '400' };
  const approval = { version: ROUTE_VERSION, source, projectId: 'project', expiresAt: 1, pins, routes, releases: [releaseRequest],
    captures: [...captures.map(routeDigest), closingDigest], opening: openingDigest, openingKeys };
  const manifest = { version: ROUTE_AUDIT_VERSION, routeVersion: ROUTE_VERSION, source, projectId: 'project', pins,
    routes: routes.map(({ limitStroops, ...row }) => ({ ...row, retired: false })), openingDigest, closingDigest, openingKeys,
    deposits: routes.map((route, i) => ({ routeId: route.routeId, amountStroops: route.limitStroops, digest: routeDigest(deposits[i]) })),
    releases: [{ ...releaseRequest, digest: routeDigest(captures.at(-1)) }] };
  const archive = exportArchive(opening, closing, captures);
  // The legacy fixture exporter only needs explicit reset and closing ledger cuts.
  archive.ledgers.push({ ...archive.ledgers[0], result: { ...archive.ledgers[0].result, cursor: '85', ledgers: [ledgerAnchor(85)] } });
  Object.assign(archive, { source, openingKeys });
  const review = { version: ROUTE_RPC_AUDIT_VERSION, source, candidateRevision: revision, captureRef: 'offline validation fixture', protocol: 30,
    archiveDigest: routeDigest(archive), auditManifestDigest: routeDigest(manifest),
    transactions: captures.map(capture => ({ captureDigest: routeDigest(capture), transactionHash: capture.transaction.hash,
      ledger: Number(capture.transaction.ledger), ledgerHash: capture.chain.evidenceLedgerHash, eventId: capture.coordinates[0].eventId })) };
  return { pins, routes, captures, opening, closing, openingKeys, approval, manifest, archive, review, releaseRequest };
}

test('coordinates from the underlying RPC capture reader retain the independently pinned transfer digest', () => {
  const { captures, archive, review } = routeExport();
  for (const [i, original] of captures.entries()) {
    const { transaction, events } = archive.transfers[i];
    const normalized = captureTransaction(original.chain, transaction.result, events.result.events);
    const capture = { ...original, transaction: normalized.transaction, coordinates: normalizeRouteCoordinates(normalized.coordinates) };
    assert.equal(routeDigest(capture), review.transactions[i].captureDigest);
  }
});

test('fresh receiver has no opening pool entry; replay stays separate from offline approvals and rejects equal-value allocation swaps', () => {
  const { pins, routes, captures, opening, closing, openingKeys, approval, manifest, archive, review, releaseRequest } = routeExport();
  const principals = { creator: {}, operator: {}, sponsors: new Map([['sponsorA', {}], ['sponsorB', {}]]) };
  const treasures = routes.map(row => row.treasury);
  assert.throws(() => readRouteBalances(pins, opening, treasures), /incomplete balance snapshot/);
  assert.throws(() => readRouteBalances(pins, opening, treasures, { openingKeys: openingKeys.slice(1) }), /query keys/);
  assert.throws(() => readRouteBalances(pins, { ...opening, entries: opening.entries.slice(1) }, treasures,
    { openingKeys }), /incomplete balance/);
  assert.throws(() => openSponsorRoutes({ path: join(tmpdir(), 'must-not-open-w.sqlite'), approval,
    approvedDigest: routeDigest(approval) }, principals), /Invalid offline route approval/);
  using book = replaySponsorRoutes({ approval, approvedDigest: routeDigest(approval) }, principals);
  const { operator, sponsors } = principals;
  for (const [i, { gameId, campaignId, roomId, sponsorId, routeId }] of routes.entries()) {
    book.issue(sponsors.get(sponsorId), routeId);
    const scope = { projectId: approval.projectId, gameId, campaignId, roomId };
    if (i === 0) assert.throws(() => book.reserveRelease(operator, releaseRequest), /Insufficient available credit/);
    book.credit(operator, scope, captures[i]);
    assert.throws(() => book.credit(operator, scope, captures[i]), /Replayed/);
  }
  book.reserveRelease(operator, releaseRequest);
  book.confirmRelease(operator, releaseRequest.releaseId, captures.at(-1));
  assert.equal(book.reserveRelease(operator, releaseRequest).applied, false);
  assert.equal(book.reconcile(operator, opening, closing).pool.unattributedStroops, '0');
  const allocations = book.auditCut(operator);
  const compare = auditRouteRpcExport({ archive, review, reviewDigest: routeDigest(review), manifest, allocations });
  assert.equal(compare.matches, true);
  assert.equal(compare.provenance.ledgerInclusion, 'not-established');
  assert.deepEqual(compare.allocations.map(row => row.observed.availableStroops), ['600', '1000', '500']);
  assert.deepEqual(compare.recipients.map(row => row.releasedStroops), ['400', '0', '0']);
  assert.deepEqual(compare.pool, { openingStroops: '0', observedStroops: '2100', availableStroops: '2100',
    reservedStroops: '0', unattributedStroops: '0', matches: true });
  [allocations[0].deposits, allocations[1].deposits] = swapped(allocations.slice(0, 2).map(row => row.deposits));
  assert.equal(auditRouteRpcExport({ archive, review, reviewDigest: routeDigest(review), manifest, allocations }).matches, false);
});
