import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { Keypair } from '@stellar/stellar-sdk';
import { Challenge, Credential } from 'mppx';
import { meteringFixture, firstChunk, followingChunk, secondDecision, competingDecision, tokenUsage, providerReport } from '../metering-fixture.mjs';
import { openHost } from './local-rpc.mjs';
import { openChannel } from './channel.mjs';

async function exercise(t) {
  const key = Keypair.random();
  const host = await openHost(key.rawPublicKey().toString('hex'));
  let f;
  t.after(() => { host.dispose(); f?.sdk?.dispose(); });
  const { channel, currency, recipient, funder, balance } = host.pins;
  f = meteringFixture(t, { capStroops: balance, allocationId: channel, fundingId: currency,
    sponsorId: key.publicKey(), recipientId: recipient, returnRecipientId: funder });
  const registryId = f.initial.id;
  const open = (approval = f.approval) => openChannel({ path: `${f.path}.sdk`, host, key,
    meter: f.meter, principals: f.principals, approval, registryId });
  const alternate = Keypair.random();
  for (const [signingKey, recipientId] of [[alternate, recipient], [key, alternate.publicKey()]]) {
    const other = meteringFixture(t, { ...f.approval, sponsorId: signingKey.publicKey(), recipientId });
    assert.throws(() => openChannel({ path: `${other.path}.sdk`, host, key: signingKey, meter: other.meter,
      principals: other.principals, approval: other.approval, registryId: other.initial.id }), /binding/);
  }
  const swapped = { ...f.principals, observer: f.auditor, auditor: f.operator, operator: f.observer };
  assert.throws(() => openChannel({ path: `${f.path}.sdk`, host, key, meter: f.meter,
    principals: swapped, approval: f.approval, registryId }), /role required/);
  await host.checkState(balance);
  f.host = host;
  f.sdk = open();
  f.restart = () => {
    f.sdk.dispose();
    f.initial.close();
    f.meter = f.connect(f.registry());
    f.sdk = open();
  };
  f.meter.fund(f.sponsor);
  f.consent(f.meter, 'grant', 'second', 'competing');
  f.offer = (request, prompt, output) => {
    const step = f.meter.dispatchStep(f.operator, f.meter.reserve(f.operator, request));
    f.meter.observe(f.provider, step, providerReport(step, tokenUsage(prompt, output)));
    return f.sdk.challenge(f.signer, step);
  };
  return f;
}

test('SDK channel: two bounded steps, interrupted handoff, second decision, Wasm close and return', async t => {
  const f = await exercise(t);
  const one = await f.offer(firstChunk, '10', '2');
  const next = followingChunk(one.intent.authorizationId);
  const altered = Challenge.deserialize(one.header);
  altered.request.amount = '21';
  await assert.rejects(f.sdk.authorize(f.operator, one), /binding/);
  await assert.rejects(f.sdk.authorize(f.signer, { ...one, header: Challenge.serialize(altered) }), /binding/);
  for (const changes of [{ generation: 'other' }, { chunkId: 'next' }, { sequence: 2 }]) {
    await assert.rejects(f.sdk.authorize(f.signer, { ...one, intent: { ...one.intent, ...changes } }), /binding/);
  }
  const first = await f.sdk.authorize(f.signer, one);
  assert.equal(Credential.deserialize(first).payload.amount, '20');
  f.restart();
  await assert.rejects(f.sdk.authorize(f.signer, one), /binding/);
  assert.throws(() => f.sdk.reconcile(f.operator, one), /binding/);
  assert.throws(() => f.meter.reserve(f.operator, next), /unresolved|continuation/);
  await assert.rejects(f.sdk.verify(f.operator, one, first), /binding/);
  await f.sdk.verify(f.observer, one, first);
  await assert.rejects(f.sdk.verify(f.observer, one, first), /replay/i);
  assert.throws(() => f.sdk.record(f.operator, one), /binding/);
  assert.throws(() => f.sdk.reconcile(f.operator, one), /observation/);
  f.sdk.record(f.observer, one);
  assert.throws(() => f.sdk.reconcile(f.auditor, one), /binding/);
  f.sdk.reconcile(f.operator, one);
  const two = await f.offer(next, '0', '3');
  const second = await f.sdk.authorize(f.signer, two);
  assert.equal(Credential.deserialize(second).payload.amount, '35');
  await assert.rejects(f.sdk.verify(f.observer, two, first), /binding/);
  await f.sdk.verify(f.observer, two, second);
  f.sdk.record(f.observer, two);
  f.sdk.reconcile(f.operator, two);
  assert.throws(() => f.meter.reserve(f.operator, next), /claimed|already/);
  const last = await f.offer(secondDecision, '1', '1');
  const third = await f.sdk.authorize(f.signer, last);
  await f.sdk.verify(f.observer, last, third);
  f.sdk.record(f.observer, last);
  f.sdk.reconcile(f.operator, last);
  const { amount, signature } = Credential.deserialize(third).payload;
  assert.equal(amount, '41');
  f.meter.stop(f.player);
  assert.throws(() => f.meter.reserve(f.operator, { ...next, sequence: 3, chunkId: 'last',
    previousAuthorizationId: two.intent.authorizationId }), /stopped/i);
  const close = { op: 'close', amount, signature };
  assert.deepEqual(await f.host.call({ ...close, amount: '42' }), { error: 'refused' });
  assert.deepEqual(await f.host.call({ op: 'state' }), { balance: '100', paid: '0', returned: '0', closed: false });
  const observed = await f.host.call(close);
  assert.deepEqual(observed, { balance: '0', paid: '41', returned: '59', closed: true });
  await assert.rejects(f.host.checkState('1'), /closed/);
  assert.deepEqual(await f.host.call(close), { error: 'refused' });
  const reread = await f.host.call({ op: 'state' });
  assert.deepEqual(reread, observed);
  const evidence = part => createHash('sha256').update(JSON.stringify([part, f.host.pins, reread])).digest('hex');
  const scope = { approvalDigest: f.approvedDigest, allocationId: f.approval.allocationId };
  const paid = { ...scope, recipientId: f.approval.recipientId, finalAuthorizationId: last.intent.authorizationId,
    paidStroops: reread.paid, evidenceId: evidence('recipient') };
  const returned = { ...scope, recipientId: f.approval.returnRecipientId, closeEvidenceId: paid.evidenceId,
    returnedStroops: reread.returned, evidenceId: evidence('funder') };
  f.meter.recordClose(f.observer, paid);
  f.meter.reconcileClose(f.operator, paid);
  f.meter.recordReturn(f.observer, returned);
  f.meter.reconcileReturn(f.operator, returned);
  const book = f.meter.snapshot(f.auditor);
  assert.deepEqual([book.measuredStroops, book.authorizedStroops, book.paidStroops, book.returnedStroops], ['41', '41', '41', '59']);
});

test('Stop between submission and SDK signing prevents a voucher', async t => {
  const f = await exercise(t);
  const offer = await f.offer(firstChunk, '10', '2');
  const pending = f.sdk.authorize(f.signer, offer);
  f.meter.stop(f.player);
  await assert.rejects(pending, /stopped/i);
  assert.equal(f.meter.snapshot(f.auditor).authorizedStroops, '0');
  assert.throws(() => f.sdk.reconcile(f.operator, offer), /binding/);
});

test('confirmed absence before signing permits a fresh decision at the same cumulative total', async t => {
  const f = await exercise(t);
  const { intent } = await f.offer(firstChunk, '10', '2');
  const absent = { authorizationId: intent.authorizationId, result: 'absent', evidenceId: 'never-handed-to-client' };
  f.meter.recordAuthorization(f.observer, intent, absent);
  f.meter.reconcileAuthorization(f.operator, intent, absent);
  const fresh = await f.offer(competingDecision, '10', '2');
  const voucher = await f.sdk.authorize(f.signer, fresh);
  await f.sdk.verify(f.observer, fresh, voucher);
  f.sdk.record(f.observer, fresh);
  f.sdk.reconcile(f.operator, fresh);
  assert.equal(f.meter.snapshot(f.auditor).authorizedStroops, '20');
});
