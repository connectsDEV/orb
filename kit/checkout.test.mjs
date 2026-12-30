import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { Address, Keypair, Networks, SorobanDataBuilder, TransactionBuilder, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { createCheckout } from './checkout.mjs';
import { deployment, event, evidence, participants, rpcTransaction, withNodeTiming } from './ledger-fixture.mjs';
import { xlmSac } from './ledger.mjs';
import { available, contextFor, prove, seal, sha256 } from './proof.mjs';

const network = Networks.TESTNET;
const anchorHash = 'ff'.repeat(32);
const start = 1_000;
const expiry = start + 1_000;
const identity = { gameId: 'council', roomId: '01'.repeat(16), meetingId: '1' };
const endpoint = '/bagle/v1';
const json = 'application/json';
const bearer = url => url.split('=')[1];
const bytes = value => xdr.ScVal.scvBytes(Buffer.from(value, 'hex'));
const symbol = xdr.ScVal.scvSymbol;
const addr = address => Address.fromString(address).toScVal();
const i128 = amount => nativeToScVal(amount, { type: 'i128' });
const hex = value => Buffer.from(value).toString('hex');
const fromXdr = value => TransactionBuilder.fromXDR(value, network);
const record = (tx, ledger, events) => ({ ...rpcTransaction(evidence(tx, ledger, events)), createdAt: start + 1 });
const sign = (order, key) => {
  const tx = fromXdr(order.unsignedXdr);
  tx.sign(key);
  return tx;
};

function authorize(call, subInvocations = []) {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(call), subInvocations,
  });
}

function payoutAuthorizations(payer, recipients) {
  return recipients.map(([recipient, amount]) => authorize(new xdr.InvokeContractArgs({
    contractAddress: Address.fromString(xlmSac).toScAddress(), functionName: 'transfer',
    args: [addr(payer), addr(recipient), i128(amount)],
  })));
}

async function http(checkout, method, route, capability, body) {
  const req = Readable.from(body === undefined ? [] : [JSON.stringify(body)]);
  req.method = method;
  req.url = endpoint + route;
  req.headers = { 'content-type': json, authorization: `Bearer ${capability}` };
  let status, value;
  const res = { writeHead(code) { status = code; }, end(text) { value = JSON.parse(text); } };
  assert.equal(await checkout.handle(req, res), true);
  return { status, value };
}

async function harness(t, options = {}) {
  const location = await mkdtemp(join(tmpdir(), 'bagle-orders-'));
  const parties = participants();
  const { host, pins } = parties;
  const installed = deployment(parties);
  const recipients = [[pins.author, 80000n], [pins.artist, 20000n]];
  const state = { now: start, ledger: 50, oldest: 25, closeTime: start, network, fee: '1000', submitted: [],
    observations: new Map(), auth: entries => entries, deployed: true, restored: false, wrapped: [] };
  const calls = [];
  async function request(method, params) {
    calls.push(method);
    switch (method) {
      case 'getNetwork': return { passphrase: state.network };
      case 'getHealth': return { status: 'healthy' };
      case 'getLedgerEntries': {
        if (params.keys.length === 1) {
          const [key] = params.keys;
          const { accountId } = xdr.LedgerKey.fromXDR(key, 'base64').value;
          const exists = [host, parties.payer].some(pair => pair.xdrPublicKey().equals(accountId));
          return { latestLedger: state.ledger, entries: exists ? [{ key, xdr: xdr.LedgerEntryData.account(new xdr.AccountEntry({
            accountId, balance: 10000000n, seqNum: 1n, numSubEntries: 0, inflationDest: null, flags: 0,
            homeDomain: '', thresholds: Uint8Array.of(1, 1, 1, 1), signers: [], ext: xdr.AccountEntryExt.v0(),
          })).toXDR('base64') }] : [] };
        }
        const { entries } = installed.ledgerEntries(params.keys);
        return { latestLedger: state.ledger, entries: entries.map(entry => Object.hasOwn(entry, 'liveUntilLedgerSeq')
          ? { ...entry, liveUntilLedgerSeq: 10_000 } : entry) };
      }
      case 'getLatestLedger': return { id: anchorHash, sequence: state.ledger, closeTime: state.closeTime };
      case 'getTransaction': {
        const { hash } = params;
        if (hash === pins.deployHash && state.deployed) return rpcTransaction(state.deployment ?? installed.record);
        return state.observations.get(hash) ?? { status: 'NOT_FOUND', txHash: hash, latestLedger: state.ledger,
          latestLedgerCloseTime: state.closeTime, oldestLedger: state.oldest };
      }
      case 'getLedgers': return { ledgers: [{ sequence: params.startLedger, hash: state.anchor ?? anchorHash }] };
      case 'getTransactions': return { latestLedger: state.ledger, oldestLedger: state.oldest,
        ...(state.transactionPage?.(params) ?? { transactions: state.wrapped }) };
      case 'simulateTransaction': {
        if (state.simulate) await state.simulate();
        const tx = fromXdr(params.transaction);
        const call = tx.operations[0].func.value;
        const children = call.functionName.toString() === 'certify' ? payoutAuthorizations(tx.source, recipients) : [];
        const entry = new xdr.SorobanAuthorizationEntry({
          credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(), rootInvocation: authorize(call, children),
        });
        return { latestLedger: state.ledger, minResourceFee: state.fee,
          transactionData: new SorobanDataBuilder().setResourceFee(state.fee).build().toXDR('base64'),
          results: [{ auth: state.auth([entry]).map(item => item.toXDR('base64')) }],
          ...(state.restored ? { restorePreamble: { transactionData: 'ignored' } } : {}) };
      }
      case 'sendTransaction':
        state.submitted.push(params.transaction);
        return await state.send?.(params) ?? { status: 'PENDING' };
      default: assert.fail(`Unexpected RPC method ${method}`);
    }
  }
  const settings = { storePath: join(location, 'orders.sqlite'), pins, request,
    maxFeeStroops: '2000', expiresAt: expiry, clock: () => state.now, ...options };
  const open = (overrides = {}) => {
    const checkout = createCheckout({ ...settings, ...overrides });
    opened.push(checkout);
    return checkout;
  };
  const opened = [];
  t.after(async () => { await Promise.all(opened.map(checkout => checkout.close())); await rm(location, { recursive: true, force: true }); });
  const checkout = open();
  const context = contextFor({ ...identity, networkPassphrase: network, contractId: pins.contractId });
  const commitments = ['1', '2', '3', '4', '5', '6'];
  async function offer(values = commitments, target = checkout, meeting = identity) {
    const context = contextFor({ ...meeting, networkPassphrase: network, contractId: pins.contractId });
    return bearer((await target.offerSeal({ ...meeting, context, commitments: values })).signerUrl);
  }
  const quote = (capability, body = { address: host.publicKey() }, target = checkout) => http(target, 'POST', '/quote', capability, body);
  const submit = (capability, order, signedXdr, target = checkout) =>
    http(target, 'POST', '/submit', capability, { orderId: order.orderId, signedXdr });
  const poll = (capability, order, target = checkout) => http(target, 'GET', `/orders/${order.orderId}`, capability);
  const sealEvent = values => event(pins.contractId, [symbol('sealed'), bytes(context)],
    xdr.ScVal.scvVec(values.map(value => bytes(BigInt(value).toString(16).padStart(64, '0')))));
  return { ...parties, installed, checkout, context, state, commitments, offer, open, calls, quote, poll, submit, sealEvent, recipients };
}

async function prepare(f, capability) {
  const response = await f.quote(capability);
  assert.equal(response.status, 200, JSON.stringify(response.value));
  assert.equal(response.value.status, 'prepared');
  return response.value;
}

test('separate signer capability, meeting and account are required before any testnet requests', async t => {
  const f = await harness(t);
  const capability = await f.offer();
  assert.equal((await f.quote('00'.repeat(32), {})).status, 401);
  assert.equal((await f.quote(capability, { meetingId: '2' })).status, 403);
  assert.equal((await f.quote(capability, { address: f.payer.publicKey() })).status, 403);
  assert.equal((await f.quote(capability, { proof: {} })).status, 400);
  assert.deepEqual(await f.quote(capability, { roomId: identity.roomId, meetingId: identity.meetingId }), { status: 200,
    value: { ...identity, commitments: f.commitments, operation: 'seal', context: f.context, contractId: f.pins.contractId,
      networkPassphrase: network, expiresAt: expiry, recipients: [], signerAddress: f.pins.host } });
  assert.deepEqual(f.calls, []);
  await assert.rejects(f.checkout.offerCertificate({ ...identity, context: f.context, proof: {}, publicSignals: [] }), /confirmed seal/);
});

test('quote checks deployment, exact simulation authorization and fee, then releases only one ordinary transaction', async t => {
  const f = await harness(t);
  const capability = await f.offer();
  f.state.deployed = false;
  assert.equal((await f.quote(capability)).status, 503);
  assert.ok(!f.calls.includes('simulateTransaction'));
  f.state.deployed = true;
  f.state.fee = '1950';
  assert.equal((await f.quote(capability)).status, 409);
  f.state.fee = '1000';
  f.state.auth = () => [];
  assert.equal((await f.quote(capability)).status, 409);
  f.state.auth = entries => entries;
  f.state.restored = true;
  assert.equal((await f.quote(capability)).status, 409);
  f.state.restored = false;
  const order = await prepare(f, capability);
  const tx = fromXdr(order.unsignedXdr);
  assert.equal(order.hash, hex(tx.hash()));
  assert.equal(order.maxFeeStroops, '1100');
  assert.equal(tx.timeBounds.maxTime, '1180');
  assert.equal(tx.toEnvelope().value.tx.memo.type, 'memoNone');
  assert.equal(tx.operations.length, 1);
  assert.equal(tx.source, f.pins.host);
  assert.equal((await f.quote(capability)).value.orderId, order.orderId);
  assert.equal(f.state.submitted.length, 0);
});

test('changed transaction, wrong signer, fee bump and a different offer cannot submit the prepared order', async t => {
  const f = await harness(t);
  const capability = await f.offer();
  const another = await f.offer(f.commitments, f.checkout, { ...identity, meetingId: '2' });
  const order = await prepare(f, capability);
  const changed = TransactionBuilder.cloneFrom(fromXdr(order.unsignedXdr), { timebounds: { minTime: '0', maxTime: '1179' } }).build();
  changed.sign(f.host);
  assert.notEqual(hex(changed.hash()), order.hash);
  const signed = sign(order, f.host);
  const feeBump = TransactionBuilder.buildFeeBumpTransaction(f.payer.publicKey(), '1000', signed, network);
  feeBump.sign(f.payer);
  for (const invalid of [changed, sign(order, f.payer), feeBump]) assert.equal((await f.submit(capability, order, invalid.toXdr())).status, 400);
  assert.equal((await f.submit(another, order, signed.toXdr())).status, 404);
  assert.equal((await f.poll(another, order)).status, 404);
  assert.equal(f.state.submitted.length, 0);
});

test('a different RPC timing permits dispatch, but a changed deployment position does not', async t => {
  const f = await harness(t);
  const capability = await f.offer();
  f.state.deployment = withNodeTiming(f.installed.record, 7010133n);
  const order = await prepare(f, capability);
  const signed = sign(order, f.host).toXdr();
  const anotherNode = withNodeTiming(f.installed.record, 7419849n);
  f.state.deployment = { ...anotherNode, applicationOrder: anotherNode.applicationOrder + 1 };
  assert.equal((await f.submit(capability, order, signed)).status, 409);
  assert.equal(f.state.submitted.length, 0);
  f.state.deployment = anotherNode;
  assert.equal((await f.submit(capability, order, signed)).value.status, 'unconfirmed');
  assert.deepEqual(f.state.submitted, [signed]);
});

test('competing quotes share a durable order and competing submissions make exactly one send', async t => {
  const f = await harness(t);
  const capability = await f.offer();
  const otherProcess = f.open();
  const ready = Promise.withResolvers(), release = Promise.withResolvers();
  let count = 0;
  f.state.simulate = async () => { if (++count === 2) ready.resolve(); await release.promise; };
  const a = f.quote(capability), b = f.quote(capability, { address: f.pins.host }, otherProcess);
  try {
    const entered = await Promise.race([ready.promise.then(() => true), a.then(() => false), b.then(() => false)]);
    assert.equal(entered, true, 'Both quotes must reach simulation before either can take the order.');
  } finally { release.resolve(); }
  const [first, second] = await Promise.all([a, b]);
  assert.equal(first.status, 200);
  assert.deepEqual(first, second);
  const order = first.value;
  const signed = sign(order, f.host);
  const sent = Promise.withResolvers(), close = Promise.withResolvers();
  f.state.send = async () => { sent.resolve(); await close.promise; return { status: 'TRY_AGAIN_LATER' }; };
  const pending = f.submit(capability, order, signed.toXdr());
  try {
    assert.equal(await Promise.race([sent.promise.then(() => true), pending.then(() => false)]), true,
      'The first valid submission must reach the sender.');
    const repeat = await f.submit(capability, order, signed.toXdr(), otherProcess);
    assert.equal(repeat.value.status, 'unconfirmed');
    assert.ok(!Object.hasOwn(repeat.value, 'unsignedXdr'));
  } finally { close.resolve(); }
  assert.equal((await pending).value.status, 'unconfirmed');
  assert.equal(f.state.submitted.length, 1);
});

test('an ambiguous send is reconciled after restarting without resending or granting on NOT_FOUND', async t => {
  const f = await harness(t);
  const capability = await f.offer();
  const order = await prepare(f, capability);
  const signed = sign(order, f.host);
  f.state.send = () => { throw new Error('connection interrupted after send'); };
  assert.equal((await f.submit(capability, order, signed.toXdr())).value.status, 'unconfirmed');
  await f.checkout.close();
  const reopened = f.open({ expiresAt: start + 1 });
  f.state.now = start + 15;
  assert.equal(await reopened.sealHash({ context: f.context }), null);
  assert.equal((await f.poll(capability, order, reopened)).value.status, 'unconfirmed');
  assert.equal((await f.quote(capability, { address: f.pins.host }, reopened)).status, 409);
  f.state.observations.set(order.hash, record(signed, 51, [f.sealEvent(f.commitments)]));
  assert.equal((await f.poll(capability, order, reopened)).value.status, 'confirmed');
  assert.equal(await reopened.sealHash({ context: f.context }), order.hash);
  assert.equal(f.state.submitted.length, 1);
});

 test('partial success and failure observations fence signing without freezing the original hash', async t => {
   for (const status of ['SUCCESS', 'FAILED']) {
     const f = await harness(t);
     const capability = await f.offer();
     const order = await prepare(f, capability);
     const complete = record(sign(order, f.host), 51, [f.sealEvent(f.commitments)]);
     if (status === 'FAILED') {
       complete.status = status;
       complete.resultXdr = new xdr.TransactionResult({ feeCharged: 100n, ext: xdr.TransactionResultExt.v0(),
         result: xdr.TransactionResultResult.txBadSeq() }).toXDR('base64');
     }
     for (const missing of status === 'SUCCESS' ? ['envelopeXdr', 'resultMetaXdr', 'applicationOrder'] : ['resultXdr']) {
       f.state.observations.set(order.hash, { ...complete, [missing]: undefined });
       const unresolved = (await f.poll(capability, order)).value;
       assert.equal(unresolved.status, 'unconfirmed');
       assert.equal(unresolved.unsignedXdr, undefined);
     }
     f.state.observations.set(order.hash, complete);
     const final = (await f.poll(capability, order)).value;
     assert.equal(final.hash, order.hash);
     assert.equal(final.status, status === 'SUCCESS' ? 'confirmed' : 'failed');
     assert.equal(f.state.submitted.length, 0);
   }
 });
 
test('only confirmed failure or retained absence releases an order; a wrapping transaction freezes it', async t => {
  const f = await harness(t);
  const capability = await f.offer();
  const order = await prepare(f, capability);
  const signed = sign(order, f.host);
  await f.submit(capability, order, signed.toXdr());
  f.state.now = order.expiresAt + 1;
  f.state.ledger = 80;
  f.state.closeTime = order.expiresAt; // The close must be strictly later, not equal.
  assert.equal((await f.poll(capability, order)).value.status, 'unconfirmed');
  f.state.closeTime++;
  f.state.oldest = 51;
  assert.equal((await f.poll(capability, order)).value.status, 'unconfirmed');
  f.state.oldest = 49;
  const expired = await f.poll(capability, order);
  assert.equal(expired.value.status, 'failed');
  assert.equal(expired.value.failureReason, 'expired');
  const fresh = await prepare(f, capability);
  assert.notEqual(fresh.hash, order.hash);
  const inner = sign(fresh, f.host);
  const wrapped = TransactionBuilder.buildFeeBumpTransaction(f.payer.publicKey(), '1000', inner, network);
  wrapped.sign(f.payer);
  f.state.now = fresh.expiresAt + 1;
  f.state.ledger = 110;
  f.state.closeTime = f.state.now;
  f.state.wrapped = [{ ledger: 81, createdAt: fresh.expiresAt - 1, txHash: hex(wrapped.hash()), feeBump: true,
    envelopeXdr: wrapped.toXdr() }];
  assert.equal((await f.poll(capability, fresh)).value.status, 'conflict');
  assert.equal((await f.quote(capability)).value.orderId, fresh.orderId);
   assert.equal(await f.checkout.sealHash({ context: f.context }), null);
});

test('a restarted absence scan still discovers a fee bump on a later retained page', async t => {
  const f = await harness(t);
  const capability = await f.offer();
  const order = await prepare(f, capability);
  const wrapped = TransactionBuilder.buildFeeBumpTransaction(f.payer.publicKey(), '1000', sign(order, f.host), network);
  wrapped.sign(f.payer);
  f.state.now = order.expiresAt + 1;
  f.state.closeTime = f.state.now;
  f.state.ledger = 80;
  const visited = [];
  f.state.transactionPage = ({ pagination }) => {
    const page = Number(pagination.cursor ?? 0);
    visited.push(page);
    if (page < 2) return { cursor: String(page + 1), transactions: Array.from({ length: pagination.limit }, (_, i) =>
      ({ ledger: 51 + page, createdAt: start + 1 + page, txHash: sha256(`${page}:${i}`), feeBump: false })) };
    return { transactions: [{ ledger: 53, createdAt: start + 3, txHash: hex(wrapped.hash()), feeBump: true,
      envelopeXdr: wrapped.toXdr() }] };
  };
  assert.equal((await f.poll(capability, order)).value.status, 'prepared');
  await f.checkout.close();
  assert.equal((await f.poll(capability, order, f.open())).value.status, 'conflict');
  assert.deepEqual(visited, [0, 1, 2]);
});

test('a ledger failure clears the slot; mismatched success cannot unlock the final vote', async t => {
  const f = await harness(t);
  const capability = await f.offer();
  const order = await prepare(f, capability);
  const signed = sign(order, f.host);
  const failure = new xdr.TransactionResult({ feeCharged: 100n, ext: xdr.TransactionResultExt.v0(),
    result: xdr.TransactionResultResult.txBadSeq() });
  f.state.observations.set(order.hash, { status: 'FAILED', txHash: order.hash, ledger: 51, createdAt: start + 1,
    feeBump: false, envelopeXdr: signed.toXdr(), resultXdr: failure.toXDR('base64') });
  assert.equal((await f.poll(capability, order)).value.failureReason, 'ledger-failed');
  f.state.now++;
  const fresh = await prepare(f, capability);
  const wrongCommitments = ['2', '1', ...f.commitments.slice(2)];
  f.state.observations.set(fresh.hash, record(sign(fresh, f.host), 52, [f.sealEvent(wrongCommitments)]));
  assert.equal((await f.poll(capability, fresh)).value.status, 'conflict');
   assert.equal(await f.checkout.sealHash({ context: f.context }), null);
  assert.equal(f.state.submitted.length, 0);
});

test('abandoning or expiring authority disables signing but not reconciliation', async t => {
  const f = await harness(t, { expiresAt: start + 15 });
  const capability = await f.offer();
  const order = await prepare(f, capability);
  const signed = sign(order, f.host);
  assert.equal(order.expiresAt, start + 15);
  await f.checkout.abandonSeal({ context: f.context });
  assert.equal((await f.submit(capability, order, signed.toXdr())).status, 409);
  assert.ok(!Object.hasOwn((await f.quote(capability, {})).value.order, 'unsignedXdr'));
  f.state.now = start + 16;
  f.state.observations.set(order.hash, record(signed, 51, [f.sealEvent(f.commitments)]));
  assert.equal((await f.poll(capability, order)).value.status, 'confirmed');
  assert.equal(f.state.submitted.length, 0);
});

test('real offline proof and matching ledger evidence grant a distinct payer an exact public receipt',
  { skip: !available() }, async t => {
    const f = await harness(t);
    const locked = await seal({ ...identity, networkPassphrase: network, contractId: f.pins.contractId,
      points: { 1: 2, 2: 1, 3: 2, 5: 2, 6: 0, 7: 2 } });
    const result = await prove({ handle: locked.handle, finalChoice: 2, outcome: 2 });
    const hostCapability = await f.offer(locked.commitments);
    const order = await prepare(f, hostCapability);
    f.state.observations.set(order.hash, record(sign(order, f.host), 51, [f.sealEvent(locked.commitments)]));
    assert.equal(await f.checkout.sealHash({ context: f.context }), order.hash);
    const checked = { ...identity, context: f.context, ...result };
    const invalid = [...result.publicSignals];
    invalid[9] = '1';
    await assert.rejects(f.checkout.offerCertificate({ ...checked, publicSignals: invalid }), /Invalid verdict proof/);
    const alternate = await seal({ ...identity, networkPassphrase: network, contractId: f.pins.contractId,
      points: { 1: 3, 2: 1, 3: 2, 5: 2, 6: 0, 7: 2 } });
    const substituted = await prove({ handle: alternate.handle, finalChoice: 2, outcome: 2 });
    await assert.rejects(f.checkout.offerCertificate({ ...checked, ...substituted }), /confirmed commitments/);
    const supporterCapability = bearer((await f.checkout.offerCertificate(checked)).supporterUrl);
    assert.notEqual(supporterCapability, hostCapability);
    const { value: offer } = await f.quote(supporterCapability, {});
    assert.equal(offer.operation, 'certify');
    assert.deepEqual(offer.commitments, locked.commitments);
    assert.deepEqual(offer.publicSignals, result.publicSignals);
    assert.equal((await f.quote(supporterCapability, { address: f.pins.artist })).status, 403);
    f.state.ledger = 51;
    const payer = f.payer.publicKey();
    f.state.auth = ([entry]) => [new xdr.SorobanAuthorizationEntry({ credentials: entry.credentials,
      rootInvocation: new xdr.SorobanAuthorizedInvocation({ function: entry.rootInvocation.function,
        subInvocations: entry.rootInvocation.subInvocations.slice(0, 1) }),
    })];
    assert.equal((await f.quote(supporterCapability, { address: payer })).status, 409);
    f.state.auth = entries => entries;
    const quoted = await f.quote(supporterCapability, { address: payer });
    assert.equal(quoted.status, 200, JSON.stringify(quoted.value));
    const purchase = quoted.value;
    assert.equal((await f.poll(hostCapability, purchase)).status, 404);
    const events = f.recipients.map(([to, amount]) => event(xlmSac,
      [symbol('transfer'), addr(payer), addr(to), xdr.ScVal.scvString('native')], i128(amount)));
    const finalCommitment = bytes(BigInt(result.publicSignals[5]).toString(16).padStart(64, '0'));
    events.push(event(f.pins.contractId, [symbol('certified'), bytes(f.context)], xdr.ScVal.scvMap([
      new xdr.ScMapEntry({ key: symbol('final_commitment'), val: finalCommitment }),
      new xdr.ScMapEntry({ key: symbol('outcome'), val: xdr.ScVal.scvU32(2) }),
    ])));
    const signed = sign(purchase, f.payer);
    f.state.send = () => { f.state.observations.set(purchase.hash, record(signed, 52, events)); return { status: 'DUPLICATE' }; };
    const paid = await f.submit(supporterCapability, purchase, signed.toXdr());
    assert.equal(paid.value.status, 'confirmed', JSON.stringify(paid.value));
    assert.equal(paid.value.receipt.seal.hash, order.hash);
    assert.equal(paid.value.receipt.certify.hash, purchase.hash);
    assert.deepEqual(paid.value.receipt.transfers.map(item => [item.from, item.to, item.amountStroops]),
      f.recipients.map(([to, amount]) => [payer, to, String(amount)]));
    assert.equal(paid.value.receiptSha256, sha256(JSON.stringify(paid.value.receipt, null, 2) + '\n'));
    assert.deepEqual((await f.poll(supporterCapability, purchase)).value, paid.value);
    assert.equal(f.state.submitted.length, 1);
  });
