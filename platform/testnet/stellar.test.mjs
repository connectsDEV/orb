import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import test from 'node:test';
import { buildUnsigned, checkNetwork, fund, inspectSigned, inspectUnsigned, predictContract, prepareTransaction, rpc, submit, withRpcGuard } from './stellar.mjs';

const require = createRequire(new URL('../../tools/stellar/package.json', import.meta.url));
const { Address, Asset, Networks, StrKey, Transaction, encodeMuxedContractAddress, xdr } = require('@stellar/stellar-sdk');
const NATIVE = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';
const NOW = 1_798_848_000;
const LEDGER = 500;
const SEQUENCE = 2147483648000n;
const zeros = Buffer.alloc(32);
const sha = data => createHash('sha256').update(data).digest();
const wire = data => data.toXdr('base64');
const address = n => StrKey.encodeEd25519PublicKey(Buffer.alloc(32, n));
const sc = id => Address.fromString(id).toScVal();
const accountKey = id => xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: sc(id).value.value }));
const parse = encoded => xdr.TransactionEnvelope.fromXdr(encoded, 'base64');

function anchor() {
  const header = new xdr.LedgerHeader({ ledgerVersion: 30, previousLedgerHash: zeros,
    scpValue: new xdr.StellarValue({ txSetHash: zeros, closeTime: BigInt(NOW), upgrades: [],
      ext: xdr.StellarValueExt.stellarValueBasic() }), txSetResultHash: zeros, bucketListHash: zeros,
    ledgerSeq: LEDGER - 1, totalCoins: 10_000_000_000n, feePool: 0n, inflationSeq: 0, idPool: 0n,
    baseFee: 100, baseReserve: 5_000_000, maxTxSetSize: 1000, skipList: [zeros, zeros, zeros, zeros],
    ext: xdr.LedgerHeaderExt.v0(),
  });
  const hash = sha(header.toXdr());
  const headerXdr = wire(new xdr.LedgerHeaderHistoryEntry({ hash, header, ext: xdr.LedgerHeaderHistoryEntryExt.v0() }));
  return { hash: hash.toString('hex'), sequence: LEDGER - 1, headerXdr };
}

function fixture() {
  const roles = Object.fromEntries(['deployer', 'authority', 'sponsorA', 'sponsorB', 'treasury1', 'treasury2', 'treasury3']
    .map((name, i) => [name, address(i + 1)]));
  const salt = 'a0'.repeat(32);
  const wasm = Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]);
  const wasmHash = sha(wasm).toString('hex');
  const contract = predictContract(roles.deployer, salt);
  const allocationId = '0b'.repeat(16);
  const bounds = { asset: 'XLM', minLedger: String(LEDGER), maxLedger: String(LEDGER + 12),
    minTime: String(NOW - 1), maxTime: String(NOW + 50), maxInclusionFee: '100', maxResourceFee: '1000' };
  const deposit = { ...bounds, obligation: 'R1', kind: 'deposit', signer: roles.sponsorA, feePayer: roles.sponsorA,
    recipient: encodeMuxedContractAddress(contract, '1'), amount: '1000',
    intent: { routeId: '1', campaignId: 'campaign1', roomId: 'room1', sponsorId: 'sponsorA' } };
  const funding = { ...bounds, obligation: 'FundA', kind: 'fund', signer: null, feePayer: null,
    recipient: roles.sponsorA, amount: '100000000000', intent: {}, maxInclusionFee: '0', maxResourceFee: '0' };
  const upload = { ...bounds, obligation: 'Upload', kind: 'upload', signer: roles.deployer, feePayer: roles.deployer,
    recipient: contract, amount: '0', intent: { wasmHash } };
  const deploy = { ...upload, obligation: 'Deploy', kind: 'deploy', intent: { salt, wasmHash, authority: roles.authority,
    routes: [1, 2, 3].map(i => ({ routeId: String(i), treasury: roles[`treasury${i}`] })) } };
  const release = { ...bounds, obligation: 'Release', kind: 'release', signer: roles.authority, feePayer: roles.authority,
    recipient: roles.treasury1, amount: '400', intent: { routeId: '1', allocationId } };
  const ledger = anchor();
  const review = { exercise: 'sponsor-routes', network: Networks.TESTNET, protocol: 30,
    rpc: 'https://soroban-testnet.stellar.org', friendbot: 'https://friendbot.stellar.org',
    issuedAt: new Date((NOW - 600) * 1000).toISOString(), expiresAt: new Date((NOW + 1200) * 1000).toISOString(),
    resetAnchor: { ledger: String(ledger.sequence), ledgerHash: ledger.hash }, roles, contract, salt, wasmHash, allocationId,
    actions: [funding, upload, deploy, deposit, release] };
  return { review, ledger, deposit, funding, upload, deploy, release, wasm };
}

function simulate(f, encoded) {
  const { tx } = parse(encoded).value;
  const op = tx.operations[0].body.value;
  const auth = new xdr.SorobanAuthorizationEntry({ credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(op.hostFunction.value),
      subInvocations: [],
    }),
  });
  const storage = key => xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
    contract: sc(NATIVE).value, key, durability: xdr.ContractDataDurability.persistent,
  }));
  const pool = storage(xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Balance'), sc(f.review.contract)]));
  const resources = new xdr.SorobanResources({ instructions: 200_000, diskReadBytes: 500, writeBytes: 250,
    footprint: new xdr.LedgerFootprint({ readOnly: [storage(xdr.ScVal.scvLedgerKeyContractInstance())],
      readWrite: [accountKey(f.deposit.signer), pool] }),
  });
  const data = new xdr.SorobanTransactionData({ ext: xdr.SorobanTransactionDataExt.v0(), resources, resourceFee: 500n });
  return { latestLedger: LEDGER, minResourceFee: '500', results: [{ auth: [wire(auth)], xdr: wire(xdr.ScVal.scvVoid()) }],
    transactionData: wire(data) };
}

function accountEntry(id) {
  const key = accountKey(id);
  const data = xdr.LedgerEntryData.account(new xdr.AccountEntry({ accountId: key.value.accountId,
    balance: 100_000_000_000n, seqNum: SEQUENCE, numSubEntries: 0, inflationDest: null, flags: 0, homeDomain: '',
    thresholds: Buffer.from([1, 0, 0, 0]), signers: [], ext: xdr.AccountEntryExt.v0(),
  }));
  return { key: wire(key), xdr: wire(data) };
}

function fakeRpc(t, f, overrides = {}) {
  const calls = [];
  t.mock.method(Date, 'now', () => NOW * 1000);
  t.mock.method(globalThis, 'fetch', (url, options) => {
    assert.equal(String(url), f.review.rpc);
    const { method, params, id } = JSON.parse(options.body);
    calls.push(method);
    const handlers = {
      getNetwork: () => ({ protocolVersion: 30, passphrase: Networks.TESTNET, friendbotUrl: `${f.review.friendbot}/` }),
      getLedgers: ({ startLedger }) => {
        assert.equal(startLedger, f.ledger.sequence);
        return { latestLedger: LEDGER, ledgers: [f.ledger] };
      },
      getLedgerEntries: ({ keys }) => {
        const entry = accountEntry(f.deposit.signer);
        assert.deepEqual(keys, [entry.key]);
        return { latestLedger: LEDGER, entries: [entry] };
      },
      simulateTransaction: ({ transaction }) => {
        const { tx } = parse(transaction).value;
        assert.equal(tx.seqNum, SEQUENCE + 1n);
        assert.equal(tx.cond.value.ledgerBounds.minLedger, LEDGER + 1);
        return simulate(f, transaction);
      },
      ...overrides,
    };
    assert.ok(handlers[method], `unreviewed request: ${method}`);
    return new Response(JSON.stringify({ jsonrpc: '2.0', id, result: handlers[method](params) }));
  });
  return calls;
}

test('builds SAC deposit, V2 receiver constructor, and release against reviewed IDs and units', () => {
  const f = fixture();
  const source = String(SEQUENCE);
  const host = action => parse(buildUnsigned(f.review, action, source, f.wasm)).value.tx.operations[0].body.value.hostFunction;
  assert.equal(Asset.native().contractId(Networks.TESTNET), NATIVE);
  const transfer = host(f.deposit).value;
  assert.equal(Address.fromScAddress(transfer.contractAddress).toString(), NATIVE);
  assert.equal(transfer.functionName.toString(), 'transfer');
  assert.equal(Address.fromScVal(transfer.args[1]).toString(), f.deposit.recipient);
  assert.equal(transfer.args[2].value.lo, 1000n);
  const created = host(f.deploy);
  assert.equal(created.type, 'hostFunctionTypeCreateContractV2');
  assert.equal(Address.fromScVal(created.value.constructorArgs[0]).toString(), f.review.roles.authority);
  assert.deepEqual(created.value.constructorArgs[2].value.map(({ key, val }) => [key.value, Address.fromScVal(val).toString()]),
    [[1n, f.review.roles.treasury1], [2n, f.review.roles.treasury2], [3n, f.review.roles.treasury3]]);
  const release = host(f.release).value;
  assert.equal(Address.fromScAddress(release.contractAddress).toString(), f.review.contract);
  assert.equal(release.functionName.toString(), 'release');
  assert.equal(Buffer.from(release.args[0].value.toBytes()).toString('hex'), f.review.allocationId);
  assert.equal(release.args[1].value, 1n);
  assert.equal(release.args[2].value.lo, 400n);
  assert.throws(() => buildUnsigned(f.review, f.upload, source, Buffer.from('wrong')), /Wasm/);
  assert.throws(() => buildUnsigned(f.review, { ...f.deposit, amount: '500' }, source), /not uniquely reviewed/);
  f.deposit.intent.roomId = 'room2';
  assert.throws(() => buildUnsigned(f.review, f.deposit, source), /wrong deposit intent/);
});

test('prepares an exact simulated next-sequence transaction without any write', async t => {
  const f = fixture();
  f.deposit.maxLedger = String(LEDGER + 300);
  f.deposit.maxTime = String(NOW + 300);
  const calls = fakeRpc(t, f);
  const { xdr: encoded, hash } = await prepareTransaction(f.review, f.deposit);
  assert.deepEqual(calls, ['getNetwork', 'getLedgers', 'getLedgerEntries', 'simulateTransaction']);
  const { ledgerBounds, timeBounds } = parse(encoded).value.tx.cond.value;
  assert.equal(ledgerBounds.maxLedger, LEDGER + 13);
  assert.equal(timeBounds.maxTime, BigInt(NOW + 60));
  assert.equal(inspectUnsigned(f.review, f.deposit, encoded), hash);
  assert.equal(hash, Buffer.from(new Transaction(encoded, Networks.TESTNET).hash()).toString('hex'));
  const drift = mutate => {
    const envelope = parse(encoded);
    mutate(envelope.value.tx);
    return wire(envelope);
  };
  const extraAuth = drift(tx => tx.operations[0].body.value.auth.push(tx.operations[0].body.value.auth[0]));
  assert.throws(() => inspectUnsigned(f.review, f.deposit, extraAuth), /reviewed operation or auth/);
  const swappedRecipient = drift(tx => {
    tx.operations[0].body.value.hostFunction.value.args[1] = sc(encodeMuxedContractAddress(f.review.contract, '2'));
  });
  assert.throws(() => inspectUnsigned(f.review, f.deposit, swappedRecipient), /reviewed operation or auth/);
  const wrongFee = drift(tx => { tx.fee += 1; });
  assert.throws(() => inspectUnsigned(f.review, f.deposit, wrongFee), /unexpected inclusion fee/);
  const wrongLedger = drift(tx => { tx.cond.value.ledgerBounds.maxLedger += 1; });
  assert.throws(() => inspectUnsigned(f.review, f.deposit, wrongLedger), /bounds exceed review/);
  const relaxedSequence = drift(tx => { tx.cond.value.minSeqNum = 1n; });
  assert.throws(() => inspectUnsigned(f.review, f.deposit, relaxedSequence), /reviewed operation or auth/);
  const extraWrite = drift(tx => tx.ext.value.resources.footprint.readWrite.push(accountKey(f.review.roles.sponsorB)));
  assert.throws(() => inspectUnsigned(f.review, f.deposit, extraWrite), /unexpected resource footprint/);
  assert.throws(() => inspectSigned(f.review, f.deposit, encoded), /signatures/);
  await assert.rejects(submit(f.review, f.deposit, encoded, () => assert.fail('unsigned send')), /signatures/);
  assert.equal(calls.length, 4);
});

test('holds rather than assembly after an unreviewed simulated auth entry', async t => {
  const f = fixture();
  const calls = fakeRpc(t, f, { simulateTransaction: ({ transaction }) => {
    const output = simulate(f, transaction);
    output.results[0].auth.push(output.results[0].auth[0]);
    return output;
  } });
  await assert.rejects(prepareTransaction(f.review, f.deposit), /simulation auth differs/);
  assert.deepEqual(calls, ['getNetwork', 'getLedgers', 'getLedgerEntries', 'simulateTransaction']);
});

test('Stop after the first read prevents subsequent ledger lookup and simulation', async t => {
  const f = fixture();
  const calls = fakeRpc(t, f);
  await assert.rejects(withRpcGuard(() => {
    if (calls.length) throw new Error('project Stop');
  }, () => prepareTransaction(f.review, f.deposit)), /project Stop/);
  assert.deepEqual(calls, ['getNetwork']);
});

test('live protocol and anchored ledger are required before funding', async t => {
  const f = fixture();
  const calls = fakeRpc(t, f, { getNetwork: () => ({ protocolVersion: 31, passphrase: Networks.TESTNET }) });
  await assert.rejects(fund(f.review, f.funding, () => assert.fail('unapproved funding')), /wrong live network/);
  assert.deepEqual(calls, ['getNetwork']);
  assert.throws(() => rpc(f.review, 'sendTransaction', {}), /unsupported independent read/);
  assert.throws(() => rpc({ ...f.review, rpc: 'https://example.com' }, 'getNetwork'), /unapproved network/);
});

test('independent reads preserve RPC errors and distinguish a missing transport from malformed data', async t => {
  const { review } = fixture();
  const error = { code: -32000, message: 'ledger unavailable' };
  const fetch = t.mock.method(globalThis, 'fetch', (_url, { body }) => {
    const { id } = JSON.parse(body);
    return new Response(JSON.stringify({ jsonrpc: '2.0', id, error }));
  });
  assert.deepEqual((await rpc(review, 'getLedgerEntries')).error, error);
  fetch.mock.mockImplementationOnce(() => new Response('not JSON'));
  await assert.rejects(rpc(review, 'getNetwork'), e => !e.code && /malformed/.test(e.message));
  fetch.mock.mockImplementationOnce(() => { throw new Error('transport down'); });
  await assert.rejects(rpc(review, 'getNetwork'), { code: 'AUDIT_UNAVAILABLE' });
});

test('rejects a substituted header even when the RPC echoes the pinned hash', async t => {
  const f = fixture();
  const header = xdr.LedgerHeaderHistoryEntry.fromXdr(f.ledger.headerXdr, 'base64');
  header.header.baseFee++;
  f.ledger.headerXdr = wire(header);
  fakeRpc(t, f);
  await assert.rejects(checkNetwork(f.review), /wrong live reset anchor/);
});

test('Stop in the last guard leaves Friendbot untouched after checking account absence', async t => {
  const f = fixture();
  const calls = fakeRpc(t, f, { getLedgerEntries: () => ({ latestLedger: LEDGER, entries: [] }) });
  const stop = new Error('project Stop');
  await assert.rejects(fund(f.review, f.funding, ({ hash }) => {
    assert.equal(hash, null);
    assert.deepEqual(calls, ['getNetwork', 'getLedgers', 'getLedgerEntries']);
    throw stop;
  }), error => error === stop);
  assert.equal(calls.length, 3);
});
