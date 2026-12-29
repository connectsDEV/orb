import assert from 'node:assert/strict';
import test from 'node:test';
import { prepareSplit } from '../../kit/operator.mjs';
import { Networks, TransactionBuilder, ordinaryRecord, fixture, room, selector, signed } from './fixture.mjs';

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
  const success = await execute(f, second, secondEnvelope, next);
  assert.equal(success.status, 'confirmed');
  assert.equal(success.entitlement.productPin, second.pin);
  assert.equal(success.entitlement.ledgerInclusion, 'not checked');
  assert.equal(success.entitlement.payout, 'not established');
  assert.deepEqual(await next.reconcile(actors.operator, ordinary, second.orderId, null), success);
  await assert.rejects(execute(f, second, secondEnvelope, next), /unused/);
  assert.throws(() => next.approve(actors.buyer, ordinary, second.orderId, success.entitlement), /exact quote/);

  const {quote:third} = await prepare(f, room('3'), inputs('12'), ordinary, next);
  approve(f, third, ordinary, next);
  observations.set(third.hash, ordinaryRecord(second, secondEnvelope, {txHash:third.hash}));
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
  const attempts = await Promise.allSettled([execute(f, quote, envelope), execute(f, quote, envelope)]);
  assert.equal(attempts.filter(result => result.status === 'fulfilled' && result.value.status === 'unconfirmed').length, 1);
  await f.close(f.checkout);
  const next = f.open();
  await assert.rejects(prepare(f, room('2'), inputs('11'), ordinary, next), /aggregate/);
  noEntitlement(await next.reconcile(f.actors.operator, ordinary, quote.orderId, null));
});

test('exact expiry and Stop after reservation but before the operator claim prevent effects', async t => {
  const f = await fixture(t);
  f.configure(ordinary);
  const {checkout, actors, state, parties:{payer}} = f;
  const {quote:expired} = await prepare(f);
  approve(f, expired);
  state.now = expired.expiresAt;
  await assert.rejects(execute(f, expired, signed(expired, payer)), /live|expired/);
  noEntitlement(checkout.status(actors.buyer, ordinary, expired.orderId));

  const {quote} = await prepare(f, room('2'), inputs('11'));
  approve(f, quote);
  const envelope = signed(quote, payer);
  f.observations.set(quote.hash, ordinaryRecord(quote, envelope, {createdAt:state.now + 1}));
  state.beforeDeployment = () => checkout.stop(actors.creator, 'project');
  await assert.rejects(execute(f, quote, envelope), /stopped/);
  noEntitlement(await checkout.reconcile(actors.operator, ordinary, quote.orderId, null));
  assert.equal(checkout.status(actors.buyer, ordinary, quote.orderId).status, 'approved');
});
