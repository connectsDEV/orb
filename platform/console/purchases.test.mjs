import assert from 'node:assert/strict';
import test from 'node:test';
import { reconcilePurchases, runPurchaseExercise } from './purchases.mjs';

test('repeatable cosmetic: two independent approvals, receipt recoveries and durable grants, no retry charge', async t => {
  const cut = await runPurchaseExercise({ projectId: 'beta', seasonId: 'spring-cup' });
  const json = JSON.stringify(cut);
  const redacted = JSON.parse(json);
  const [first, second] = redacted.orders;
  assert.equal(first.buyer, second.buyer);
  for (const key of ['orderId', 'context', 'quoteDigest', 'receiptId']) assert.notEqual(first[key], second[key]);
  assert.deepEqual(redacted.observations.map(({ receiptId, status }) => [receiptId, status]), [
    [first.receiptId, 'NOT_FOUND'], [second.receiptId, 'NOT_FOUND'],
    [first.receiptId, 'SUCCESS'], [second.receiptId, 'SUCCESS'],
  ]);
  assert.deepEqual(redacted.inventory, { source: 'identity-inventory', before: 0, whilePending: 0, after: 2, afterRetries: 2 });
  for (const order of redacted.orders) {
    assert.equal(order.grant.orderId, order.orderId);
    assert.equal(order.grant.receiptId, order.receiptId);
    assert.deepEqual(order.retry, { pendingExecute: 'refused', execute: 'refused',
      reconcile: 'confirmed', fulfill: 'duplicate', grantRevision: order.grant.revision });
  }
  assert.deepEqual(reconcilePurchases(redacted), {
    mode: 'simulated', projectId: 'beta', seasonId: 'spring-cup', itemId: 'lantern', asset: 'XLM', unit: 'stroops',
    purchaseCount: 2, grantCount: 2, chargeCount: 2, revenueStroops: '110000', feesStroops: '400',
    split: [{ role: 'author', stroops: '60000' }, { role: 'artist', stroops: '50000' }],
    inventory: { before: 0, after: 2, afterRetries: 2 },
    proof: { profile: 'plurality-7-v1', version: 1, manifestDigest: '397169756c169ee9216f910cd051ae89843f488b754a943515b9c407ca3ac389',
      digest: '73ebf8fbdfc184b81adb805b80e8d124ed9220d4eafbfb6c6e680340766a04c0',
      context: '15a5dbaf1bfc1ae60b5105d57b43c46da2075115245bec0e835c325ad7a1fa23', status: 'valid',
      source: 'kit/evidence/local.json', ledgerInclusion: 'not checked', payout: 'not established', purchaseBinding: 'none' },
  });
  assert.doesNotMatch(json, /[GS][A-Z2-7]{55}|Xdr|sessionToken|publicSignals|pi_a|participantId|networkPassphrase/);
  assert.deepEqual(redacted, cut); // Reconciliation neither mutates the cut nor needs its generating stores.

  for (const [name, mutate, error] of [
    ['a second approval copied from the first', cut => { cut.orders[1].approval.quoteDigest = cut.orders[0].quoteDigest; }, /approval/],
    ['a receipt reused as a second charge', cut => { cut.orders[1].receiptId = cut.orders[0].receiptId; }, /duplicated/],
    ['a grant transplanted to the other order', cut => { cut.orders[1].grant.context = cut.orders[0].context; }, /grant does not bind/],
    ['a charge added after both orders were confirmed', cut => { cut.observations.push(cut.observations[3]); }, /four fixture lookups/],
    ['a charge with no confirmed receipt', cut => { cut.observations[3].status = 'NOT_FOUND'; }, /one recovered fixture charge/],
    ['a retry that added inventory', cut => { cut.inventory.afterRetries++; }, /inventory differs/],
    ['a payout inferred from the original proof', cut => { cut.proof.payout = 'settled'; }, /original local proof/],
    ['an altered public split', cut => { cut.catalog.split[0].stroops = '30001'; }, /split differs/],
    ['a redirected stroop with an unchanged total', cut => {
      cut.catalog.split[0].stroops = '30001';
      cut.catalog.split[1].stroops = '24999';
    }, /split differs/],
    ['unredacted nested data', cut => { cut.orders[0].approval.credential = 'not-redacted'; }, /unexpected or missing fields/],
  ]) {
    await t.test(`rejects ${name}`, () => {
      const changed = JSON.parse(json);
      mutate(changed);
      assert.throws(() => reconcilePurchases(changed), error);
    });
  }
});
