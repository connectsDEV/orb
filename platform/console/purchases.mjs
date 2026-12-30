import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exampleDigest, manifestDigest, rules } from '../../kit/proof.mjs';

const format = 'bagle/console-purchases/v1';
const mode = 'simulated';
const source = 'unaudited-offline-fixture';
const itemId = 'lantern';
const buyer = 'buyer-1';
const totalFeeCap = 6000n;
const proofContext = '15a5dbaf1bfc1ae60b5105d57b43c46da2075115245bec0e835c325ad7a1fa23';
const proofFile = new URL('../../kit/evidence/local.json', import.meta.url);
const proofEvidence = Object.freeze({ profile: rules, version: 1, manifestDigest, digest: exampleDigest,
  context: proofContext, status: 'valid', source: 'kit/evidence/local.json', ledgerInclusion: 'not checked',
  payout: 'not established', purchaseBinding: 'none' });
const splitAmounts = { author: '30000', artist: '25000' };
const splitRoles = Object.keys(splitAmounts);
const scope = value => typeof value === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(value);
const hex = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);

function requireThat(condition, message) {
  if (!condition) throw new Error(`Purchase cut: ${message}.`);
}

function fields(value, names) {
  requireThat(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name)), 'unexpected or missing fields');
}

function amount(value) {
  requireThat(typeof value === 'string' && /^[1-9][0-9]{0,8}$/.test(value), 'invalid stroop amount');
  return BigInt(value);
}

/** Verify the internal joins and totals in the redacted cut, without checkout, keys, proof bytes or a network. */
export function reconcilePurchases(cut) {
  fields(cut, ['format', 'mode', 'projectId', 'seasonId', 'catalog', 'orders', 'inventory', 'observations', 'proof']);
  const { projectId, seasonId, catalog, orders, inventory, observations, proof } = cut;
  requireThat(cut.format === format && cut.mode === mode && scope(projectId) && scope(seasonId), 'wrong format, mode or scope');
  fields(proof, Object.keys(proofEvidence));
  requireThat(Object.entries(proofEvidence).every(([key, value]) => proof[key] === value), 'wrong original local proof evidence');

  fields(catalog, ['itemId', 'version', 'kind', 'competitive', 'productPin', 'priceStroops', 'asset', 'split', 'source']);
  requireThat(catalog.itemId === itemId && catalog.version === 1 && catalog.kind === 'ordinary' &&
    catalog.competitive === false && hex(catalog.productPin) && catalog.asset === 'XLM' && catalog.source === 'pinned-product',
  'wrong ordinary product');
  const price = amount(catalog.priceStroops);
  requireThat(price <= 150000n && Array.isArray(catalog.split) && catalog.split.length === splitRoles.length, 'wrong price or split');
  let splitTotal = 0n;
  for (const [i, leg] of catalog.split.entries()) {
    fields(leg, ['role', 'stroops']);
    requireThat(leg.role === splitRoles[i], 'wrong split role');
    requireThat(leg.stroops === splitAmounts[leg.role], 'split differs from approved terms');
    splitTotal += amount(leg.stroops);
  }
  requireThat(splitTotal === price, 'split differs from catalog price');
  requireThat(Array.isArray(orders) && orders.length === 2 && Array.isArray(observations) && observations.length === 4,
    'expected two orders and four fixture lookups');
  fields(inventory, ['source', 'before', 'whilePending', 'after', 'afterRetries']);
  requireThat(inventory.source === 'identity-inventory' && inventory.before === 0 && inventory.whilePending === inventory.before,
    'inventory changed before confirmation');

  const ids = new Set(), contexts = new Set(), quotes = new Set(), receipts = new Set();
  let feeCaps = 0n, fees = 0n, revenue = 0n, grants = 0;
  for (const [i, order] of orders.entries()) {
    fields(order, ['orderId', 'context', 'buyer', 'productPin', 'quoteDigest', 'receiptId', 'priceStroops', 'feeCapStroops',
      'approval', 'verification', 'grant', 'retry']);
    const { orderId, context, quoteDigest, receiptId, approval, verification, grant, retry } = order;
    requireThat(uuid(orderId) && hex(context) && hex(quoteDigest) && hex(receiptId) && !ids.has(orderId) &&
      !contexts.has(context) && !quotes.has(quoteDigest) && !receipts.has(receiptId), 'duplicated or invalid order, quote, context or receipt');
    ids.add(orderId);
    contexts.add(context);
    quotes.add(quoteDigest);
    receipts.add(receiptId);
    requireThat(order.buyer === buyer && order.productPin === catalog.productPin && amount(order.priceStroops) === price,
      'order differs from the buyer or item terms');
    const feeCap = amount(order.feeCapStroops);
    feeCaps += feeCap;
    fields(approval, ['buyer', 'quoteDigest', 'status', 'source']);
    requireThat(approval.buyer === order.buyer && approval.quoteDigest === quoteDigest && approval.status === 'approved' &&
      approval.source === 'checkout-order', 'approval does not bind this buyer and quote');
    fields(verification, ['initial', 'recovered', 'source', 'ledgerInclusion', 'payout']);
    requireThat(verification.initial === 'unconfirmed' && verification.recovered === 'confirmed' &&
      verification.source === source && verification.ledgerInclusion === 'not checked' && verification.payout === 'not established',
    'invalid fixture verification or implied live settlement');

    // The fixture reader records all order lookups; none occur after the two successful recoveries.
    const pending = observations[i], paid = observations[orders.length + i];
    for (const row of [pending, paid]) {
      fields(row, ['receiptId', 'status', 'feeStroops', 'source']);
      requireThat(row.receiptId === receiptId && row.source === 'controlled-archive', 'receipt lookup does not bind its order');
    }
    requireThat(pending.status === 'NOT_FOUND' && pending.feeStroops === null && paid.status === 'SUCCESS',
      'lookup history does not show one recovered fixture charge');
    const fee = amount(paid.feeStroops);
    requireThat(fee <= feeCap, 'fee exceeds its quote');
    fees += fee;
    revenue += price;

    fields(grant, ['source', 'orderId', 'buyer', 'itemId', 'quantity', 'revision', 'receiptId', 'productPin', 'context']);
    requireThat(grant.source === 'purchase' && grant.orderId === orderId && grant.receiptId === receiptId && grant.context === context &&
      grant.buyer === order.buyer && grant.productPin === catalog.productPin && grant.itemId === itemId && grant.quantity === 1 &&
      grant.revision === i + 1, 'grant does not bind its confirmed purchase');
    grants += grant.quantity;
    fields(retry, ['pendingExecute', 'execute', 'reconcile', 'fulfill', 'grantRevision']);
    requireThat(retry.pendingExecute === 'refused' && retry.execute === 'refused' &&
      retry.reconcile === 'confirmed' && retry.fulfill === 'duplicate' &&
      retry.grantRevision === grant.revision, 'retry did not preserve the confirmed grant');
  }
  requireThat(feeCaps <= totalFeeCap, 'aggregate quote fees exceed the fixture bound');
  requireThat(inventory.after === inventory.before + grants && inventory.afterRetries === inventory.after, 'inventory differs from grants');
  return { mode, projectId, seasonId, itemId, asset: catalog.asset, unit: 'stroops', purchaseCount: ids.size,
    grantCount: grants, chargeCount: receipts.size, revenueStroops: String(revenue), feesStroops: String(fees),
    split: catalog.split.map(({ role, stroops }) => ({ role, stroops: String(amount(stroops) * BigInt(receipts.size)) })),
    inventory: { before: inventory.before, after: inventory.after, afterRetries: inventory.afterRetries }, proof: { ...proof } };
}

/** Fresh, local-only practice. Scope labels never name or mutate the desk's actual buyer or season inventory. */
export async function runPurchaseExercise({ projectId = 'alpha', seasonId = 'winter-cup' } = {}) {
  requireThat(scope(projectId) && scope(seasonId), 'invalid fixture scope');
  const [{ deployment, participants, rpcTransaction }, { Networks, ordinaryRecord, signed, xdr },
    { verifyLocal }, { openIdentity }, { openPurchasedInventory }] = await Promise.all([
    import('../../kit/ledger-fixture.mjs'), import('../checkout/fixture.mjs'), import('../../kit/verify.mjs'),
    import('../identity/index.mjs'), import('../inventory/index.mjs'),
  ]);
  await verifyLocal(await readFile(proofFile), exampleDigest, proofContext);
  const directory = await mkdtemp(join(tmpdir(), 'bagle-console-purchases-'));
  let identity, checkout;
  try {
    const parties = participants();
    const { pins, payer } = parties;
    const installed = deployment(parties);
    const address = payer.publicKey();
    let now = 1000;
    identity = openIdentity({ storePath: join(directory, 'identity.sqlite'), clock: () => now * 1000 });
    const { host, players } = identity;
    const { projectId: localProject } = host.createProject({ progressKeys: [], itemIds: [itemId] });
    const { participantId, sessionToken } = players.createGuest(localProject);
    const members = { owner: ['owner', null], creator: ['creator', null], operator: ['operator', null], auditor: ['auditor', null],
      buyer: ['buyer', address], author: ['payee', pins.author], artist: ['payee', pins.artist] };
    const principals = new Map();
    const actors = Object.fromEntries(Object.entries(members).map(([principalId, [role, address]]) => {
      const credential = {};
      principals.set(credential, { principalId, role, address, projectId: localProject });
      return [principalId, credential];
    }));
    const buyerParticipants = new Map([[actors.buyer, participantId]]);
    const archive = new Map(), observations = [];
    const selector = { projectId: localProject, buildId: 'reviewed', productId: itemId, version: 1 };
    function fixtureRead({ method, params }) {
      switch (method) {
        case 'getNetwork': return { passphrase: Networks.TESTNET };
        case 'getHealth': return { status: 'healthy' };
        case 'getLedgerEntries': return installed.ledgerEntries(params.keys);
        case 'getLatestLedger': return { id: 'dd'.repeat(32), sequence: 15, closeTime: now };
        case 'getTransaction': {
          if (params.hash === pins.deployHash) return rpcTransaction(installed.record);
          const result = archive.get(params.hash) ?? { status: 'NOT_FOUND' };
          const feeStroops = result.resultXdr ? String(xdr.TransactionResult.fromXDR(result.resultXdr, 'base64').feeCharged) : null;
          observations.push({ receiptId: params.hash, status: result.status, feeStroops, source: 'controlled-archive' });
          return result;
        }
        default: throw new Error('No external operations in the purchase fixture.');
      }
    }
    function open() {
      const store = openPurchasedInventory({ identityHost: host, buyerParticipants,
        checkoutOptions: { directory, clock: () => now, principals, fixtureRead } });
      checkout = store.checkout;
      return store.bindCosmetic;
    }
    const bind = open();
    checkout.pinRelease(actors.owner, { projectId: localProject, buildId: selector.buildId, buildDigest: 'a4'.repeat(32),
      release: pins, maxPriceStroops: '150000', maxFeeStroops: 200, aggregateFeeStroops: Number(totalFeeCap), expiresAt: 1400, events: [] });
    const terms = checkout.pinProduct(actors.creator, selector, { kind: 'ordinary',
      recipients: splitRoles.map(role => ({ address: pins[role], stroops: splitAmounts[role] })) });
    for (const role of splitRoles) checkout.acceptSplit(actors[role], selector, terms.pin);
    let cosmetic = bind(actors.creator, selector);
    const quantity = () => players.readPlayer(localProject, sessionToken).inventory[itemId] ?? 0;
    const grantFor = orderId => host.inventoryGrant(localProject, sessionToken, 'purchase', orderId);
    const before = quantity();
    const purchases = [];
    const execute = ({ quote, envelope }) => checkout.execute(actors.operator, selector, quote.orderId, { resume: null, signedXdr: envelope });
    const reconcile = orderId => checkout.reconcile(actors.operator, selector, orderId, null);
    for (const number of ['1', '2']) {
      const { quote } = await cosmetic.prepare(sessionToken, actors.buyer, number, { sequence: String(9 + Number(number)), feeStroops: 200 });
      purchases.push({ number, quote, envelope: signed(quote, payer) });
    }
    const [{ quote: first }, { quote: second }] = purchases;
    assert.throws(() => checkout.approve(actors.buyer, selector, second.orderId, first.digest), /unused exact quote/);
    for (const purchase of purchases) {
      const { number, quote } = purchase;
      checkout.approve(actors.buyer, selector, quote.orderId, quote.digest);
      purchase.approved = checkout.status(actors.auditor, selector, quote.orderId).status;
      purchase.initial = (await execute(purchase)).status;
      await assert.rejects(execute(purchase), /unused, live approved/);
      assert.equal(cosmetic.fulfill(sessionToken, quote.orderId, number).status, 'unconfirmed');
      assert.equal(grantFor(quote.orderId), null);
    }
    const whilePending = quantity();
    now += 181; // Original quotes are expired; only independent archive lookup can recover them.
    await checkout.close();
    cosmetic = open()(actors.creator, selector);
    const orders = [];
    for (const purchase of purchases) {
      const { quote, number, envelope, initial, approved } = purchase;
      archive.set(quote.hash, ordinaryRecord(quote, envelope));
      const recovered = await reconcile(quote.orderId);
      assert.equal(recovered.status, 'confirmed');
      const { fixtureReceipt: receiptId, ledgerInclusion, payout } = recovered.entitlement;
      assert.equal(cosmetic.fulfill(sessionToken, quote.orderId, number).status, 'granted');
      const { source: grantSource, grantId, itemId: grantedItem, quantity: grantedQuantity, revision, evidence } = grantFor(quote.orderId);
      assert.equal(evidence.payer, address);
      orders.push({ orderId: quote.orderId, context: quote.context, buyer, productPin: quote.pin, quoteDigest: quote.digest,
        receiptId, priceStroops: quote.priceStroops, feeCapStroops: quote.feeStroops,
        approval: { buyer, quoteDigest: quote.digest, status: approved, source: 'checkout-order' },
        verification: { initial, recovered: recovered.status, source: recovered.evidence, ledgerInclusion, payout },
        grant: { source: grantSource, orderId: grantId, buyer, itemId: grantedItem, quantity: grantedQuantity, revision,
          receiptId: evidence.receiptId, productPin: evidence.productPin, context: evidence.context } });
    }
    const after = quantity();
    for (const [i, purchase] of purchases.entries()) {
      const { quote, number } = purchase;
      await assert.rejects(execute(purchase), /unused, live approved/);
      const reconciled = await reconcile(quote.orderId);
      assert.equal(reconciled.entitlement.fixtureReceipt, orders[i].receiptId);
      const retry = cosmetic.fulfill(sessionToken, quote.orderId, number);
      orders[i].retry = { pendingExecute: 'refused', execute: 'refused', reconcile: reconciled.status,
        fulfill: retry.status, grantRevision: retry.revision };
    }
    const cut = { format, mode, projectId, seasonId, orders, observations,
      catalog: { itemId, version: terms.version, kind: terms.kind, competitive: false, productPin: terms.pin, asset: terms.asset,
        priceStroops: terms.priceStroops, split: terms.recipients.map(({ stroops }, i) => ({ role: splitRoles[i], stroops })),
        source: 'pinned-product' },
      inventory: { source: 'identity-inventory', before, whilePending, after, afterRetries: quantity() }, proof: { ...proofEvidence } };
    reconcilePurchases(cut);
    return cut;
  } finally {
    try { await checkout?.close(); }
    finally {
      try { identity?.host.close(); }
      finally { await rm(directory, { recursive: true, force: true }); }
    }
  }
}
