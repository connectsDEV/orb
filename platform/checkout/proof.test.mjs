import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { verifyReceipt } from '../../kit/operator.mjs';
import { prove, seal } from '../../kit/proof.mjs';
import { verdictProfile } from '../../kit/products.mjs';
import { firstEvent, fixture, otherEvent, room, selector, signed } from './fixture.mjs';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const toHex = value => BigInt(value).toString(16).padStart(64, '0');

test('a reviewed profile binds through creator configuration to a different event and product, and checkout yields only its fixture entitlement', async t => {
  const f = await fixture(t, {aggregateFeeStroops:2200});
  const {actors, others, checkout, parties:{host, payer, pins}} = f;
  const original = selector('verdict', 1);
  const newProduct = selector('tournament-certificate', 2);
  const otherProject = selector('tournament-certificate', 2, 'other');
  const old = f.configure(original, 'proven', firstEvent);
  const newer = f.configure(newProduct, 'proven', otherEvent);
  f.configure(otherProject, 'proven', otherEvent);
  assert.notEqual(newer.pin, old.pin);
  assert.deepEqual(checkout.inspect(actors.creator, original), old);
  assert.deepEqual(newer.recipients, f.verdictSplit);
  assert.deepEqual(newer.recipients.map(item => item.stroops), ['80000', '20000']);
  assert.equal(newer.priceStroops, '100000');
  assert.deepEqual(newer.binding.profile, verdictProfile);
  assert.throws(() => checkout.pinProduct(actors.creator, newProduct, {kind:'proven', event:otherEvent,
    profile:{...verdictProfile, version:2}, recipients:f.verdictSplit}), /Wrong proof profile/);
  assert.throws(() => checkout.pinProduct(actors.creator, newProduct, {kind:'proven', event:otherEvent,
    profile:verdictProfile, recipients:f.splits}), /split differs/);

  const identity = room('1', otherEvent);
  const scoped = checkout.context(actors.signer, newProduct, identity);
  assert.notEqual(scoped.context, checkout.context(actors.signer, original, room('1', firstEvent)).context);
  const locked = await seal({...scoped, points:{1:2, 2:1, 3:2, 5:2, 6:0, 7:2}});
  const actual = await prove({handle:locked.handle, finalChoice:2, outcome:2});
  const proof = {profile:verdictProfile, context:scoped.context, proof:actual.proof, publicSignals:actual.publicSignals};
  assert.deepEqual(await checkout.verifyVerdict(actors.buyer, newProduct, identity, proof), {
    context:scoped.context, proof:'valid', sourceInputs:'not established', ledgerInclusion:'not checked', payout:'not established',
  });
  await assert.rejects(checkout.verifyVerdict(actors.buyer, newProduct, room('1', firstEvent), proof), /Wrong product event/);
  await assert.rejects(checkout.verifyVerdict(actors.buyer, newProduct, identity,
    {...proof, profile:{...verdictProfile, version:2}}), /Wrong proof profile/);
  await assert.rejects(checkout.verifyVerdict(others.buyer, otherProject, identity, proof), /Wrong product proof context/);
  const transplanted = checkout.context(others.buyer, otherProject, identity).context;
  await assert.rejects(checkout.verifyVerdict(others.buyer, otherProject, identity, {...proof, context:transplanted}), /Wrong meeting context/);
  const changedOutcome = {...proof, publicSignals:[...proof.publicSignals.slice(0, 9), '1']};
  await assert.rejects(checkout.verifyVerdict(actors.buyer, newProduct, identity, changedOutcome), /Invalid verdict proof/);
  await assert.rejects(checkout.prepare(actors.buyer, newProduct, identity, 'certify', proof), /matching confirmed seal/);
  await assert.rejects(checkout.prepare(actors.sponsor, newProduct, identity, 'seal', {commitments:locked.commitments}), /Forbidden/);

  const sealOrder = await checkout.prepare(actors.signer, newProduct, identity, 'seal', {commitments:locked.commitments});
  const {quote:sealQuote} = sealOrder;
  assert.equal(sealQuote.priceStroops, '0');
  assert.deepEqual(sealQuote.recipients, []);
  assert.throws(() => checkout.approve(actors.buyer, newProduct, sealQuote.orderId, sealQuote.digest), /Wrong checkout order/);
  checkout.approve(actors.signer, newProduct, sealQuote.orderId, sealQuote.digest);
  const signedSeal = signed(sealQuote, host);
  assert.equal((await checkout.execute(actors.operator, newProduct, sealQuote.orderId,
    {resume:sealOrder.resume, signedXdr:signedSeal})).status, 'unconfirmed');
  await f.close(checkout);
  const restarted = f.open();
  await assert.rejects(restarted.execute(actors.operator, newProduct, sealQuote.orderId,
    {resume:sealOrder.resume, signedXdr:signedSeal}), /unused/);
  f.archiveContract(sealQuote, signedSeal, {context:scoped.context, firstSix:locked.commitments.map(toHex)});
  assert.equal((await restarted.reconcile(actors.operator, newProduct, sealQuote.orderId, sealOrder.resume)).status, 'confirmed');
  assert.equal(restarted.status(actors.signer, newProduct, sealQuote.orderId).entitlement, undefined);
  f.state.ledger++;
  await assert.rejects(restarted.prepare(actors.buyer, newProduct, identity, 'certify', changedOutcome), /Invalid verdict proof/);
  f.state.dropSecondAuth = true;
  await assert.rejects(restarted.prepare(actors.buyer, newProduct, identity, 'certify', proof), /authorized invocation/);
  f.state.dropSecondAuth = false;
  const ordinary = selector('extra');
  f.configure(ordinary, 'ordinary', undefined, restarted);
  const {quote:blocker} = await restarted.prepare(actors.buyer, ordinary, room(), 'purchase',
    {sequence:'10', feeStroops:200});
  await assert.rejects(restarted.prepare(actors.buyer, newProduct, identity, 'certify', proof), /aggregate fee bound/);
  restarted.cancel(actors.buyer, ordinary, blocker.orderId);
  await f.close(restarted);
  const recovered = f.open();
  const reordered = {...proof, proof:Object.fromEntries(Object.entries(proof.proof).reverse())};
  const purchase = await recovered.prepare(actors.buyer, newProduct, identity, 'certify', reordered);
  const {quote} = purchase;
  assert.equal(quote.payer, payer.publicKey());
  assert.deepEqual(quote.recipients, f.verdictSplit);
  await assert.rejects(recovered.execute(others.operator, otherProject, quote.orderId,
    {resume:purchase.resume, signedXdr:signed(quote, payer)}), /Wrong checkout order/);
  recovered.approve(actors.buyer, newProduct, quote.orderId, quote.digest);
  const signedPurchase = signed(quote, payer);
  await assert.rejects(recovered.execute(actors.operator, newProduct, quote.orderId,
    {resume:sealOrder.resume, signedXdr:signedPurchase}), /Wrong checkout recovery handle/);
  const unconfirmed = await recovered.execute(actors.operator, newProduct, quote.orderId,
    {resume:purchase.resume, signedXdr:signedPurchase});
  assert.equal(unconfirmed.status, 'unconfirmed');
  assert.equal(unconfirmed.entitlement, undefined);
  f.archiveContract(quote, signedPurchase, {context:scoped.context, finalCommitment:toHex(proof.publicSignals[5]),
    outcome:2, proof:proof.proof});
  const confirmed = await recovered.reconcile(actors.operator, newProduct, quote.orderId, purchase.resume);
  assert.equal(confirmed.status, 'confirmed');
  assert.equal(confirmed.entitlement.productPin, newer.pin);
  assert.equal(confirmed.entitlement.payout, 'not established');
  assert.equal(confirmed.entitlement.ledgerInclusion, 'not checked');
  assert.throws(() => recovered.approve(actors.buyer, newProduct, quote.orderId, confirmed.entitlement), /exact quote/);
  await assert.rejects(recovered.prepare(actors.buyer, newProduct, identity, 'certify', proof), /already have an order/);

  const receipt = await recovered.receipt(actors.buyer, newProduct, quote.orderId, purchase.resume);
  assert.deepEqual(await verifyReceipt(receipt.bytes, {...receipt, pins}), {status:'valid', context:scoped.context});
  const archived = JSON.parse(receipt.bytes);
  assert.deepEqual(archived.transfers.map(item => item.amountStroops), ['80000', '20000']);
  const altered = {...archived, transfers:[archived.transfers[0], {...archived.transfers[1], amountStroops:'20001'}]};
  const alteredBytes = Buffer.from(JSON.stringify(altered));
  await assert.rejects(verifyReceipt(alteredBytes, {context:scoped.context, digest:sha256(alteredBytes), pins}), /transfer summaries/);
  await assert.rejects(verifyReceipt(receipt.bytes, {...receipt, pins:{...pins, codeHash:'3a'.repeat(32)}}), /differs from release pins/);
  await assert.rejects(verifyReceipt(receipt.bytes, {...receipt, context:transplanted, pins}), /Wrong meeting context/);
  assert.ok(!f.calls.includes('sendTransaction'));
});
