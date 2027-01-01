import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { ledgerAnchor } from '../routes/rpc-fixture.mjs';
import { TESTNET, XLM_SAC } from '../../tools/stellar/routes-v2.mjs';
import { acquire, corroborateInclusion, snapshot, validateCapture, validateSnapshot, verifyAbsence } from './audit.mjs';

const { Account, Address, Operation, StrKey, TransactionBuilder, hash: digest, xdr } =
  createRequire(new URL('../../tools/stellar/package.json', import.meta.url))('@stellar/stellar-sdk');
const account = n => StrKey.encodeEd25519PublicKey(Buffer.alloc(32, n));
const b64 = value => value.toXDR('base64');
const reply = result => ({ jsonrpc: '2.0', id: 1, result });
const ext = xdr.ExtensionPoint.v0();
const service = account(77);
const faucet = account(78);
const p = 100_000_000_000n;
const at = (id, balance, ledger = 101) => new xdr.LedgerEntry({ ext, lastModifiedLedgerSeq: ledger,
  data: xdr.LedgerEntryData.account(new xdr.AccountEntry({ accountId: Address.fromString(id).toScAddress().value,
    balance, seqNum: 0n, numSubEntries: 0, inflationDest: null, flags: 0, homeDomain: '', thresholds: Buffer.alloc(4),
    signers: [], ext: xdr.AccountEntryExt.v0() })) });

function fixture({ destination = account(1), amount = p, credited = amount, charged = 100n, failed = false, source = faucet } = {}) {
  const reset = ledgerAnchor(100, undefined, 100);
  const current = ledgerAnchor(101, Number(reset.ledgerCloseTime) + 1, 100, 30, Buffer.from(reset.hash, 'hex'));
  const window = { oldestLedger: reset.sequence, latestLedger: current.sequence,
    oldestLedgerCloseTime: Number(reset.ledgerCloseTime), latestLedgerCloseTime: Number(current.ledgerCloseTime) };
  const asStrings = { ...window, oldestLedgerCloseTime: reset.ledgerCloseTime, latestLedgerCloseTime: current.ledgerCloseTime };
  const action = { kind: 'fund', obligation: 'fund-deployer', recipient: account(1), signer: null, feePayer: null,
    asset: 'XLM', amount: String(p), maxInclusionFee: '0', maxResourceFee: '0', minLedger: '101', maxLedger: '102',
    minTime: reset.ledgerCloseTime, maxTime: current.ledgerCloseTime, intent: {} };
  const review = { exercise: 'sponsor-routes', protocol: 30, network: TESTNET,
    rpc: 'https://soroban-testnet.stellar.org', friendbot: 'https://friendbot.stellar.org',
    resetAnchor: { ledger: '100', ledgerHash: reset.hash }, contract: StrKey.encodeContract(Buffer.alloc(32, 99)),
    roles: { deployer: account(1), authority: account(2), sponsorA: account(3), sponsorB: account(4),
      treasury1: account(5), treasury2: account(6), treasury3: account(7) }, actions: [action] };
  const tx = new TransactionBuilder(new Account(service, '1'), { fee: '100', networkPassphrase: TESTNET })
    .addOperation(Operation.createAccount({ destination, startingBalance: `${amount / 10_000_000n}.0000000`, source }))
    .setTimeout(0).build();
  const hash = Buffer.from(tx.hash()).toString('hex');
  const envelope = tx.toEnvelope();
  // Structurally complete external envelope bytes, not a real signature or a sendable fixture.
  envelope.value.signatures.push(new xdr.DecoratedSignature({ hint: Buffer.alloc(4), signature: Buffer.alloc(64) }));
  const opResult = xdr.OperationResult.opInner(xdr.OperationResultTr.createAccount(failed ?
    xdr.CreateAccountResult.createAccountAlreadyExist() : xdr.CreateAccountResult.createAccountSuccess()));
  const txResult = new xdr.TransactionResult({ feeCharged: charged, ext: xdr.TransactionResultExt.v0(),
    result: failed ? xdr.TransactionResultResult.txFailed([opResult]) : xdr.TransactionResultResult.txSuccess([opResult]) });
  const meta = xdr.TransactionMeta.v4(new xdr.TransactionMetaV4({ ext, txChangesBefore: [], txChangesAfter: [],
    operations: failed ? [] : [new xdr.OperationMetaV2({ ext, events: [], changes: [
      xdr.LedgerEntryChange.ledgerEntryState(at(source, p * 2n, 100)),
      xdr.LedgerEntryChange.ledgerEntryUpdated(at(source, p * 2n - amount)),
      xdr.LedgerEntryChange.ledgerEntryCreated(at(destination, credited)),
    ] })], sorobanMeta: null, events: [], diagnosticEvents: [] }));
  const raw = { network: reply({ passphrase: TESTNET, protocolVersion: 30, friendbotUrl: review.friendbot }),
    ledgers: [reset, current].map(row => reply({ ...window, cursor: String(row.sequence), ledgers: [row] })),
    transaction: reply({ ...asStrings, status: failed ? 'FAILED' : 'SUCCESS', feeBump: false, txHash: hash, ledger: 101,
      createdAt: current.ledgerCloseTime, applicationOrder: 2, envelopeXdr: b64(envelope), resultXdr: b64(txResult), resultMetaXdr: b64(meta) }) };
  return { review, action, hash, raw, current };
}

function snapshotFixture() {
  const { review, raw } = fixture();
  delete raw.transaction;
  const treasury = [review.roles.treasury1, review.roles.treasury2, review.roles.treasury3];
  const entries = treasury.map(id => {
    const { data } = at(id, p);
    return { key: b64(xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: data.value.accountId }))),
      xdr: b64(data), lastModifiedLedgerSeq: 101 };
  });
  const pool = xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({ contract: Address.fromString(XLM_SAC).toScAddress(),
    key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Balance'), Address.fromString(review.contract).toScVal()]),
    durability: xdr.ContractDataDurability.persistent }));
  raw.keys = [b64(pool), ...entries.map(entry => entry.key)];
  raw.entries = reply({ latestLedger: 101, entries });
  return { review, raw };
}

test('funding reads the original hash and checks new principal separately from the service fee', async t => {
  const { review, action, hash, raw, current } = fixture();
  const reads = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, review.rpc);
    const { method, params, id } = JSON.parse(options.body);
    reads.push([method, params]);
    switch (method) {
      case 'getNetwork': return Response.json({ ...raw.network, id });
      case 'getLedgers': return Response.json({ ...raw.ledgers[params.startLedger - 100], id });
      case 'getTransaction': return Response.json({ ...raw.transaction, id });
      default: throw new Error('unexpected request');
    }
  });
  const observed = await acquire(review, action, hash);
  assert.deepEqual(reads, [['getNetwork', {}], ['getLedgers', { startLedger: 100, pagination: { limit: 1 } }],
    ['getTransaction', { hash }], ['getLedgers', { startLedger: 101, pagination: { limit: 1 } }]]);
  assert.equal(observed.status, 'applied');
  assert.equal(observed.amount, String(p));
  assert.equal(observed.fee, '0');
  assert.equal(observed.serviceFee, '100');
  assert.equal(observed.serviceFeePayer, service);
  assert.equal(observed.fundingSource, faucet);
  assert.equal(observed.ledgerTime, current.ledgerCloseTime);
  assert.equal(observed.ledgerHash, current.hash);
  assert.deepEqual(validateCapture(review, action, hash, observed.raw), observed);
});

test('confirmed failure retains actual service fee but does not credit principal', () => {
  const { review, action, hash, raw } = fixture({ failed: true });
  const observed = validateCapture(review, action, hash, raw);
  assert.equal(observed.status, 'failed');
  assert.equal(observed.amount, '0');
  assert.equal(observed.serviceFee, '100');
});

test('an included transaction cannot substitute the recipient, principal, state delta or fee', () => {
  for (const [change, reason] of [[{ destination: account(2) }, /funding intent/], [{ amount: p * 2n }, /funding intent/],
    [{ credited: p - 1n }, /balance delta/], [{ charged: 101n }, /status or fee/], [{ source: account(3) }, /funding intent/]]) {
    const { review, action, hash, raw } = fixture(change);
    assert.throws(() => validateCapture(review, action, hash, raw), reason);
  }
});

test('replay rejects a wrong epoch, unrelated header, or inclusion outside the reviewed close time', () => {
  {
    const { review, action, hash, raw } = fixture();
    review.resetAnchor.ledgerHash = '0'.repeat(64);
    assert.throws(() => validateCapture(review, action, hash, raw), /reset anchor/);
  }
  {
    const { review, action, hash, raw, current } = fixture();
    raw.ledgers[1].result.ledgers[0] = ledgerAnchor(101, Number(current.ledgerCloseTime));
    assert.throws(() => validateCapture(review, action, hash, raw), /do not link/);
  }
  {
    const { review, action, hash, raw } = fixture();
    action.maxTime = action.minTime;
    assert.throws(() => validateCapture(review, action, hash, raw), /time or ledger bounds/);
  }
});

test('a missing opening pool remains a keyed absence, not a fabricated ledger entry', async t => {
  const { review, raw } = snapshotFixture();
  const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, review.rpc);
    const { method, id, params } = JSON.parse(options.body);
    switch (method) {
      case 'getNetwork': return Response.json({ ...raw.network, id });
      case 'getLedgers': return Response.json({ ...raw.ledgers[params.startLedger - 100], id });
      case 'getLedgerEntries':
        assert.deepEqual(params.keys, raw.keys);
        return Response.json({ ...raw.entries, id });
      default: throw new Error('unexpected request');
    }
  });
  const observed = await snapshot(review);
  assert.deepEqual(observed.entries.map(entry => entry.keyXdr), raw.keys.slice(1));
  assert.equal(observed.capture.chain.evidenceLedger, '101');
  assert.equal(fetch.mock.callCount(), 4);
  raw.entries.result.entries.pop();
  assert.throws(() => validateSnapshot(review, raw), /missing or invalid treasury/);
});

test('missing original hash stays unknown and acquisition does not retry or scan for alternatives', async t => {
  const { review, action, hash, raw } = fixture();
  const reads = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, review.rpc);
    const { method, params, id } = JSON.parse(options.body);
    reads.push([method, params]);
    if (method === 'getNetwork') return Response.json({ ...raw.network, id });
    if (method === 'getLedgers') return Response.json({ ...raw.ledgers[0], id });
    return Response.json({ jsonrpc: '2.0', id, result: { status: 'NOT_FOUND' } });
  });
  await assert.rejects(acquire(review, action, hash), { code: 'AUDIT_UNAVAILABLE' });
  assert.deepEqual(reads, [['getNetwork', {}], ['getLedgers', { startLedger: 100, pagination: { limit: 1 } }],
    ['getTransaction', { hash }]]);
});

function processing(hash, tx) {
  return new xdr.TransactionResultMeta({
    result: new xdr.TransactionResultPair({ transactionHash: Buffer.from(hash, 'hex'),
      result: xdr.TransactionResult.fromXDR(tx.resultXdr, 'base64') }),
    feeProcessing: [],
    txApplyProcessing: xdr.TransactionMeta.fromXDR(tx.resultMetaXdr, 'base64'),
  });
}

function committedLedger(ledger, prior, txProcessing = [], committed = txProcessing) {
  const previous = Buffer.from(prior.hash, 'hex');
  const l = ledgerAnchor(ledger, Number(prior.ledgerCloseTime) + 1, 100, 30, previous);
  const original = xdr.LedgerHeaderHistoryEntry.fromXDR(l.headerXdr, 'base64');
  const resultSet = new xdr.TransactionResultSet({ results: committed.map(tx => tx.result) });
  const header = new xdr.LedgerHeader({ ...original.header, txSetResultHash: digest(resultSet.toXDR()) });
  const hash = Buffer.from(digest(header.toXDR()));
  const ledgerHeader = new xdr.LedgerHeaderHistoryEntry({ ...original, header, hash });
  const metadata = xdr.LedgerCloseMeta.v0(new xdr.LedgerCloseMetaV0({ ledgerHeader, txProcessing,
    txSet: new xdr.TransactionSet({ previousLedgerHash: previous, txs: [] }), upgradesProcessing: [], scpInfo: [] }));
  return { ...l, headerXdr: b64(ledgerHeader), metadataXdr: b64(metadata), hash: hash.toString('hex') };
}

function absenceFixture({ include = false, truncate = false } = {}) {
  const { review, action, hash, raw } = fixture();
  const reset = raw.ledgers[0].result.ledgers[0];
  const original = processing(hash, raw.transaction.result);
  const inside = committedLedger(101, reset, include && !truncate ? [original] : [], include ? [original] : []);
  const outside = committedLedger(102, inside);
  const scan = { network: raw.network, ledgers: [reset, inside, outside].map(row => reply({
    oldestLedger: 100, latestLedger: 102, oldestLedgerCloseTime: Number(reset.ledgerCloseTime),
    latestLedgerCloseTime: Number(outside.ledgerCloseTime), cursor: String(row.sequence), ledgers: [row],
  })) };
  const request = { ...action, kind: 'deploy', amount: '0', maxLedger: '101' };
  review.actions = [request];
  return { review, request, hash, scan, outside };
}

test('absence uses a linked complete interval ending beyond validity, not NOT_FOUND', () => {
  const { review, request, hash, scan, outside } = absenceFixture();
  assert.deepEqual(verifyAbsence(review, request, hash, scan),
    { ledger: '102', ledgerTime: outside.ledgerCloseTime, ledgerHash: outside.hash });
  assert.throws(() => verifyAbsence(review, request, hash, { network: scan.network, transaction: reply({ status: 'NOT_FOUND' }) }),
    { code: 'AUDIT_UNAVAILABLE' });
  assert.throws(() => verifyAbsence(review, request, hash, { ...scan, ledgers: scan.ledgers.slice(0, 2) }),
    { code: 'AUDIT_UNAVAILABLE' });
  assert.throws(() => verifyAbsence(review, request, hash, { ...scan, ledgers: [scan.ledgers[0], scan.ledgers[2]] }),
    /single-ledger reply/);
});

test('absence rejects a committed original transaction or an omitted committed result', () => {
  for (const [truncate, reason] of [[false, /original transaction is in/], [true, /header commitment/]]) {
    const { review, request, hash, scan } = absenceFixture({ include: true, truncate });
    assert.throws(() => verifyAbsence(review, request, hash, scan), reason);
  }
  const { review, action, hash, raw } = fixture();
  assert.throws(() => verifyAbsence(review, action, hash, raw), { code: 'AUDIT_UNAVAILABLE' });
});

function reorderedMeta(tx, order) {
  const meta = xdr.TransactionMeta.fromXDR(tx.resultMetaXdr, 'base64').value;
  const [operation] = meta.operations;
  return b64(xdr.TransactionMeta.v4(new xdr.TransactionMetaV4({ ...meta,
    operations: [new xdr.OperationMetaV2({ ...operation, changes: order.map(index => operation.changes[index]) })] })));
}

test('corroboration uses the committed application slot and permits only inter-key metadata reorder', async t => {
  const { review, action, hash, raw } = fixture();
  const sourceTx = raw.transaction.result;
  sourceTx.applicationOrder = 1;
  const current = committedLedger(101, raw.ledgers[0].result.ledgers[0], [processing(hash, sourceTx)]);
  raw.ledgers[1].result.ledgers[0] = current;
  const independent = { ...sourceTx, resultMetaXdr: reorderedMeta(sourceTx, [2, 0, 1]) };
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    const { method, params, id } = JSON.parse(options.body);
    if (method === 'getNetwork') return Response.json({ ...raw.network, id });
    if (method === 'getLedgers') return Response.json({ ...raw.ledgers[params.startLedger - 100], id });
    assert.equal(method, 'getTransaction');
    assert.equal(params.hash, hash);
    return Response.json({ jsonrpc: '2.0', id, result: independent });
  });
  const records = [{ obligation: action.obligation, raw, hash }];
  assert.equal(await corroborateInclusion(review, records), true);
  independent.resultMetaXdr = reorderedMeta(sourceTx, [1, 0, 2]);
  await assert.rejects(corroborateInclusion(review, records), /metadata differs/);
  independent.resultMetaXdr = reorderedMeta(sourceTx, [2, 0, 1]);
  independent.applicationOrder = sourceTx.applicationOrder = 2;
  await assert.rejects(corroborateInclusion(review, records), /application slot/);
});
