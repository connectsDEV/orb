import assert from 'node:assert/strict';
import test from 'node:test';
import { prepareSplit } from '../../kit/operator.mjs';
import { Networks, TransactionBuilder, ordinaryRecord, fixture, otherEvent, room, selector, signed } from './fixture.mjs';

const ordinary = selector('extras');
const inputs = (sequence = '10') => ({sequence, feeStroops:200});
const noEntitlement = result => assert.equal(result.entitlement, undefined);

async function prepare(f, identity = room(), input = inputs(), key = ordinary, checkout = f.checkout) {
  return checkout.prepare(f.actors.buyer, key, identity, 'purchase', input);
}

function approve(f, quote, key = ordinary, checkout = f.checkout) {
  return checkout.approve(f.actors.buyer, key, quote.orderId, quote.digest);
}

function execute(f, quote, signedXdr, checkout = f.checkout, key = ordinary) {
  return checkout.execute(f.actors.operator, key, quote.orderId, {signedXdr, resume:null});
}

test('independent release, creator product versions and both recipient opt-ins precede buyer checkout', async t => {
  const f = await fixture(t);
  const {checkout, actors, others, splits} = f;
  const terms = checkout.pinProduct(actors.creator, ordinary, {kind:'ordinary', recipients:splits});
  assert.equal(terms.priceStroops, '55000');
  assert.deepEqual(terms.recipients, splits);
  assert.equal(terms.binding, null);
  assert.throws(() => checkout.pinRelease(actors.creator, {projectId:'project', ...f.bounds}), /Forbidden/);
  assert.throws(() => checkout.pinRelease(actors.owner, {projectId:'project', ...f.bounds, buildDigest:'a2'.repeat(32)}), /immutable/);
  assert.throws(() => checkout.pinProduct(others.creator, ordinary, {kind:'ordinary', recipients:splits}), /Forbidden/);
  assert.throws(() => checkout.pinProduct(actors.creator, ordinary, {kind:'ordinary', recipients:[...splits].reverse()}), /immutable/);
  assert.throws(() => checkout.pinProduct(actors.creator, selector('too-much'), {kind:'ordinary',
    recipients:[{...splits[0], stroops:'150000'}, splits[1]]}), /price/);
  assert.throws(() => checkout.acceptSplit(actors.sponsor, ordinary, terms.pin), /Forbidden/);
  assert.throws(() => checkout.acceptSplit(actors.author, ordinary, '0'.repeat(64)), /terms/);
  checkout.acceptSplit(actors.author, ordinary, terms.pin);
  await assert.rejects(prepare(f), /All recipients/);
  checkout.acceptSplit(actors.artist, ordinary, terms.pin);
  const revised = checkout.pinProduct(actors.creator, selector('extras', 2), {kind:'ordinary',
    recipients:[{...splits[0], stroops:'50000'}, splits[1]]});
  assert.equal(revised.priceStroops, '75000');
  assert.equal(checkout.inspect(actors.buyer, ordinary).priceStroops, '55000');
  await assert.rejects(prepare(f, room(), {sequence:'10', feeStroops:1600}), /per-order/);
  f.state.wrongCode = true;
  await assert.rejects(prepare(f), /Stellar evidence/);
  f.state.wrongCode = false;
  const {quote} = await prepare(f);
  const tx = TransactionBuilder.fromXDR(quote.unsignedXdr, Networks.TESTNET);
  assert.deepEqual(tx.operations.map(({destination, amount}) => [destination, amount]),
    [[splits[0].address, '0.0030000'], [splits[1].address, '0.0025000']]);
  assert.equal(quote.priceStroops, '55000');
  assert.equal(quote.payer, f.parties.payer.publicKey());
  assert.equal(quote.pin, terms.pin);
  assert.equal(quote.evidence, 'unaudited-offline-fixture');
});

test('buyer, sponsor, creator and operator roles cannot be substituted and bad envelopes grant nothing', async t => {
  const f = await fixture(t);
  f.configure(ordinary);
  const {checkout, actors, others, splits, parties:{payer}} = f;
  for (const identity of [actors.sponsor, actors.operator, actors.creator, others.buyer, {...actors.buyer}]) {
    await assert.rejects(checkout.prepare(identity, ordinary, room(), 'purchase', inputs()), /Forbidden/);
  }
  const {quote} = await prepare(f);
  const exactEnvelope = signed(quote, payer);
  await assert.rejects(execute(f, quote, exactEnvelope), /approved/);
  for (const identity of [actors.sponsor, actors.operator, actors.creator, others.buyer]) {
    assert.throws(() => checkout.approve(identity, ordinary, quote.orderId, quote.digest), /Forbidden/);
  }
  assert.throws(() => checkout.approve(actors.buyer, ordinary, quote.orderId, '0'.repeat(64)), /exact quote/);
  approve(f, quote);
  for (const identity of [actors.sponsor, actors.buyer, actors.creator, actors.auditor, others.operator]) {
    await assert.rejects(checkout.execute(identity, ordinary, quote.orderId, {signedXdr:exactEnvelope, resume:null}), /Forbidden/);
  }
  await assert.rejects(execute(f, quote, 'garbage'));
  const changed = prepareSplit({payer:quote.payer, sequence:'10', feeStroops:200, expiresAt:quote.expiresAt,
    context:quote.context, recipients:[splits[0], {...splits[1], address:f.parties.host.publicKey()}]});
  await assert.rejects(execute(f, quote, signed(changed, payer)), /differs/);
  const wrapped = TransactionBuilder.buildFeeBumpTransaction(f.parties.host.publicKey(), '2000',
    TransactionBuilder.fromXDR(exactEnvelope, Networks.TESTNET), Networks.TESTNET);
  await assert.rejects(execute(f, quote, wrapped.toXdr()), /Ordinary envelope required/);
  assert.equal(checkout.status(actors.buyer, ordinary, quote.orderId).status, 'approved');
  noEntitlement(checkout.status(actors.buyer, ordinary, quote.orderId));
  await assert.rejects(prepare(f, room('2')), /sequence is already exposed/);
  await assert.rejects(prepare(f), /already have an order/);
});

test('a failed second leg grants nothing; restart reconciles only the original hash and denies receipt reuse', async t => {
  const f = await fixture(t);
  f.configure(ordinary);
  const {actors, checkout, parties:{payer}, observations} = f;
  const {quote:first} = await prepare(f);
  approve(f, first);
  const firstEnvelope = signed(first, payer);
  assert.equal((await execute(f, first, firstEnvelope)).status, 'unconfirmed');
  await f.close(checkout);
  const next = f.open();
  noEntitlement(await next.reconcile(actors.operator, ordinary, first.orderId, null));
  await assert.rejects(execute(f, first, firstEnvelope, next), /unused/);
  observations.set(first.hash, ordinaryRecord(first, firstEnvelope, {failed:true}));
  const failed = await next.reconcile(actors.operator, ordinary, first.orderId, null);
  assert.equal(failed.status, 'failed');
  noEntitlement(failed);
  await assert.rejects(prepare(f, room(), inputs('11'), ordinary, next), /already have an order/);

  const {quote:second} = await prepare(f, room('2'), inputs('11'), ordinary, next);
  const secondEnvelope = signed(second, payer);
  approve(f, second, ordinary, next);
  observations.set(second.hash, ordinaryRecord(second, secondEnvelope));
  const complete = observations.get(second.hash);
  observations.set(second.hash, {...complete, resultXdr:undefined});
  const partial = await execute(f, second, secondEnvelope, next);
  assert.equal(partial.status, 'unconfirmed');
  noEntitlement(partial);
  assert.throws(() => next.cancel(actors.buyer, ordinary, second.orderId), /already claimed/);
  observations.set(second.hash, complete);
  const success = await next.reconcile(actors.operator, ordinary, second.orderId, null);
  assert.equal(success.status, 'confirmed');
  assert.equal(success.entitlement.productPin, second.pin);
  assert.equal(success.entitlement.ledgerInclusion, 'not checked');
  assert.equal(success.entitlement.payout, 'not established');
  assert.deepEqual(await next.reconcile(actors.operator, ordinary, second.orderId, null), success);
  await assert.rejects(execute(f, second, secondEnvelope, next), /unused/);
  assert.throws(() => next.approve(actors.buyer, ordinary, second.orderId, success.entitlement), /exact quote/);

  const {quote:third} = await prepare(f, room('3'), inputs('12'), ordinary, next);
  approve(f, third, ordinary, next);
  observations.set(third.hash, ordinaryRecord(second, secondEnvelope, {txHash:third.hash, resultXdr:undefined}));
  const replay = await execute(f, third, signed(third, payer), next);
  assert.equal(replay.status, 'conflict');
  noEntitlement(replay);
  assert.ok(!f.calls.includes('sendTransaction'));
});

test('concurrent grants cannot exceed the aggregate cap; unknown exposure survives restart', async t => {
  const f = await fixture(t, {aggregateFeeStroops:200, maxFeeStroops:200});
  f.configure(ordinary);
  const [eligible, rival, duplicate] = await Promise.allSettled([
    prepare(f), prepare(f, room('2'), inputs('11')), prepare(f, room(), inputs('12')),
  ]);
  assert.equal(eligible.status, 'fulfilled');
  assert.match(rival.reason.message, /aggregate/);
  assert.match(duplicate.reason.message, /already have an order/);
  const {quote} = eligible.value;
  approve(f, quote);
  const envelope = signed(quote, f.parties.payer);
  const competing = f.open();
  const attempts = await Promise.allSettled([execute(f, quote, envelope), execute(f, quote, envelope, competing)]);
  assert.equal(attempts.filter(result => result.status === 'fulfilled' && result.value.status === 'unconfirmed').length, 1);
  await f.close(f.checkout);
  const next = f.open();
  await assert.rejects(prepare(f, room('2'), inputs('11'), ordinary, next), /aggregate/);
  noEntitlement(await next.reconcile(f.actors.operator, ordinary, quote.orderId, null));
});

test('exact expiry and Stop after reservation but before the operator claim prevent effects', async t => {
  const f = await fixture(t, {aggregateFeeStroops:200, maxFeeStroops:200});
  f.configure(ordinary);
  const {checkout, actors, state, parties:{payer}} = f;
  const separate = f.open();
  const {quote:expired} = await prepare(f);
  approve(f, expired);
  state.now = expired.expiresAt;
  await assert.rejects(execute(f, expired, signed(expired, payer)), /live|expired/);
  const stale = checkout.status(actors.buyer, ordinary, expired.orderId);
  assert.equal(stale.status, 'expired');
  noEntitlement(stale);

  const {quote} = await prepare(f, room('2'), inputs('11'));
  approve(f, quote);
  const envelope = signed(quote, payer);
  f.observations.set(quote.hash, ordinaryRecord(quote, envelope, {createdAt:state.now + 1}));
  state.beforeDeployment = () => separate.stop(actors.creator, 'project');
  await assert.rejects(execute(f, quote, envelope), /stopped/);
  noEntitlement(await checkout.reconcile(actors.operator, ordinary, quote.orderId, null));
  assert.equal(checkout.status(actors.buyer, ordinary, quote.orderId).status, 'cancelled');
});

test('only the order buyer can cancel an unused approval across store handles, freeing its fee but not its sequence', async t => {
  const f = await fixture(t, {aggregateFeeStroops:200, maxFeeStroops:200});
  f.configure(ordinary);
  const otherStore = f.open();
  const {checkout, actors, state, parties:{payer}} = f;
  const {quote} = await prepare(f);
  approve(f, quote);
  for (const credential of [actors.otherBuyer, actors.sponsor, actors.operator]) {
    assert.throws(() => otherStore.cancel(credential, ordinary, quote.orderId), /Forbidden|Wrong checkout order/);
  }
  const envelope = signed(quote, payer);
  f.observations.set(quote.hash, ordinaryRecord(quote, envelope));
  state.beforeDeployment = () => otherStore.cancel(actors.buyer, ordinary, quote.orderId);
  await assert.rejects(execute(f, quote, envelope), /unused/);
  state.beforeDeployment = null;
  const result = await checkout.reconcile(actors.operator, ordinary, quote.orderId, null);
  assert.equal(result.status, 'cancelled');
  noEntitlement(result);
  await assert.rejects(prepare(f, room('2')), /sequence is already exposed/);
  await assert.rejects(prepare(f, room(), inputs('11')), /already have an order/);
  const {quote:replacement} = await prepare(f, room('2'), inputs('11'));
  assert.notEqual(replacement.hash, quote.hash);
});

test('payee withdrawal is scoped to the split and fences unclaimed orders without undoing claimed ones', async t => {
  const f = await fixture(t, {aggregateFeeStroops:200, maxFeeStroops:200});
  const pin = f.configure(ordinary).pin;
  const {checkout, actors, others, state, parties:{payer}} = f;
  const otherStore = f.open();
  const {quote:withdrawn} = await prepare(f);
  approve(f, withdrawn);
  assert.throws(() => otherStore.withdrawSplit(actors.buyer, ordinary, pin), /Forbidden/);
  assert.throws(() => otherStore.withdrawSplit(others.artist, ordinary, pin), /Forbidden/);
  assert.throws(() => otherStore.withdrawSplit(actors.artist, ordinary, 'a'.repeat(64)), /Wrong recipient terms/);
  const signedWithdrawn = signed(withdrawn, payer);
  f.observations.set(withdrawn.hash, ordinaryRecord(withdrawn, signedWithdrawn));
  state.beforeDeployment = () => otherStore.withdrawSplit(actors.artist, ordinary, pin);
  await assert.rejects(execute(f, withdrawn, signedWithdrawn), /All recipients/);
  state.beforeDeployment = null;
  const denied = await checkout.reconcile(actors.operator, ordinary, withdrawn.orderId, null);
  assert.equal(denied.status, 'cancelled');
  noEntitlement(denied);
  await assert.rejects(prepare(f, room('2'), inputs('11')), /All recipients/);

  checkout.acceptSplit(actors.artist, ordinary, pin);
  const {quote:claimed} = await prepare(f, room('2'), inputs('11'));
  approve(f, claimed);
  const signedClaimed = signed(claimed, payer);
  assert.equal((await execute(f, claimed, signedClaimed)).status, 'unconfirmed');
  otherStore.withdrawSplit(actors.artist, ordinary, pin);
  f.observations.set(claimed.hash, ordinaryRecord(claimed, signedClaimed));
  const reconciled = await checkout.reconcile(actors.operator, ordinary, claimed.orderId, null);
  assert.equal(reconciled.entitlement.productPin, pin);
});

test('a failing concurrent seal request cannot invalidate the successful original quote', async t => {
  const f = await fixture(t);
  const {checkout, actors, state, parties:{host}} = f;
  const product = selector('verdict');
  f.configure(product, 'proven');
  const identity = room('1', otherEvent);
  const commitments = ['1', '2', '3', '4', '5', '6'];
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  state.beforeDeployment = () => {
    entered.resolve();
    return release.promise;
  };
  const original = checkout.prepare(actors.signer, product, identity, 'seal', {commitments});
  await entered.promise;
  state.beforeDeployment = () => { throw new Error('Second quote lookup unavailable'); };
  try {
    await assert.rejects(checkout.prepare(actors.signer, product, identity, 'seal', {commitments}),
      /Second quote lookup unavailable/);
  } finally {
    state.beforeDeployment = null;
    release.resolve();
  }
  const {quote, resume} = await original;
  checkout.approve(actors.signer, product, quote.orderId, quote.digest);
  assert.equal((await checkout.execute(actors.operator, product, quote.orderId,
    {resume, signedXdr:signed(quote, host)})).status, 'unconfirmed');
  await assert.rejects(checkout.prepare(actors.signer, product, identity, 'seal', {commitments}), /already have an order/);
});

test('a denied seal does not strand a legacy order; after restart only the original exposure keeps its sequence', async t => {
  const f = await fixture(t);
  const product = selector('verdict');
  f.configure(product, 'proven');
  const {checkout, actors, parties:{host}, state} = f;
  const commitments = ['1', '2', '3', '4', '5', '6'];
  const firstRoom = room('1', otherEvent);
  const secondRoom = room('2', otherEvent);
  const first = await checkout.prepare(actors.signer, product, firstRoom, 'seal', {commitments});
  checkout.approve(actors.signer, product, first.quote.orderId, first.quote.digest);
  const envelope = signed(first.quote, host);
  const request = {resume:first.resume, signedXdr:envelope};
  assert.equal((await checkout.execute(actors.operator, product, first.quote.orderId, request)).status, 'unconfirmed');
  await assert.rejects(checkout.prepare(actors.signer, product, secondRoom, 'seal', {commitments}), /sequence is already exposed/);
  await f.close(checkout);

  const next = f.open();
  await assert.rejects(next.prepare(actors.signer, product, secondRoom, 'seal', {commitments}), /sequence is already exposed/);
  await assert.rejects(next.execute(actors.operator, product, first.quote.orderId, request), /unused/);
  f.archiveContract(first.quote, envelope, {context:first.quote.context, firstSix:commitments.map(value => value.padStart(64, '0'))});
  assert.equal((await next.reconcile(actors.operator, product, first.quote.orderId, first.resume)).status, 'confirmed');
  state.ledger++;
  state.sourceSequence++;
  const second = await next.prepare(actors.signer, product, secondRoom, 'seal', {commitments});
  assert.equal(second.quote.sequence, '3');
  assert.notEqual(second.quote.hash, first.quote.hash);
  assert.equal(next.status(actors.signer, product, second.quote.orderId).status, 'prepared');
});

test('preparation denied by expiry before exposure does not leave a fee hold across builds and restart', async t => {
  const f = await fixture(t, {aggregateFeeStroops:200, maxFeeStroops:200});
  f.configure(ordinary);
  const {checkout, actors, state} = f;
  const nextKey = {...ordinary, buildId:'later-release'};
  checkout.pinRelease(actors.owner, {projectId:'project', ...f.bounds, buildId:nextKey.buildId, expiresAt:2_000});
  f.configure(nextKey);
  state.beforeDeployment = () => { state.now = f.bounds.expiresAt; };
  await assert.rejects(prepare(f), /stopped or expired/);
  state.beforeDeployment = null;
  await f.close(checkout);
  const next = f.open();
  const {quote} = await prepare(f, room(), inputs(), nextKey, next);
  assert.equal(quote.feeStroops, '200');
});
