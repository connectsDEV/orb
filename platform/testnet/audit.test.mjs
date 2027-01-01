import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { ledgerAnchor } from '../routes/rpc-fixture.mjs';
import { TESTNET, XLM_SAC } from '../../tools/stellar/routes-v2.mjs';
import { acquire, snapshot, validateCapture, validateSnapshot } from './audit.mjs';

const { Account, Address, Operation, StrKey, TransactionBuilder, xdr } =
  createRequire(new URL('../../tools/stellar/package.json', import.meta.url))('@stellar/stellar-sdk');
const account = n => StrKey.encodeEd25519PublicKey(Buffer.alloc(32, n));
const b64 = value => value.toXDR('base64');
const reply = result => ({ jsonrpc: '2.0', id: 1, result });
const ext = xdr.ExtensionPoint.v0();
const service = account(77);
const p = 100_000_000_000n;
const at = (id, balance, ledger = 101) => new xdr.LedgerEntry({ ext, lastModifiedLedgerSeq: ledger,
  data: xdr.LedgerEntryData.account(new xdr.AccountEntry({ accountId: Address.fromString(id).toScAddress().value,
    balance, seqNum: 0n, numSubEntries: 0, inflationDest: null, flags: 0, homeDomain: '', thresholds: Buffer.alloc(4),
    signers: [], ext: xdr.AccountEntryExt.v0() })) });

function fixture({ destination = account(1), amount = p, credited = amount, charged = 100n, failed = false } = {}) {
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
    .addOperation(Operation.createAccount({ destination, startingBalance: `${amount / 10_000_000n}.0000000` }))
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
      xdr.LedgerEntryChange.ledgerEntryState(at(service, p * 2n, 100)),
      xdr.LedgerEntryChange.ledgerEntryUpdated(at(service, p * 2n - amount)),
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
    [{ credited: p - 1n }, /balance delta/], [{ charged: 101n }, /status or fee/]]) {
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
