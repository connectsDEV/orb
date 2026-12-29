# Purchased cosmetics

Use this Node interface in a trusted private host with [local identity](../identity/README.md) and the [offline checkout](../../kit/README.md#configure-a-private-product). Quotes use fixed testnet XLM amounts in stroops. Receipt validation uses the checkout's independent synthetic archive reader; neither a client success flag nor an inventory grant proves live settlement. This interface cannot dispatch payments and grants no operational authority.

1. Open identity and `openPurchasedInventory`. Give `checkoutOptions` the private checkout directory, principal `Map` and controlled `fixtureRead`. Give `buyerParticipants` a `Map` from checkout buyer capability objects to participant IDs verified by the host through identity. Keep these capabilities and the archive reader out of the game client. Signing in as a player does not approve an order.
2. On the returned `checkout`, pin the release and an `ordinary` product version, and collect each payee's acceptance. Use the same ID for the product and the project's declared noncompetitive inventory item. Keep certification, provider charges and campaign credit outside this flow.
3. Bind that product version and prepare an unsigned quote for a fresh purchase number (a positive decimal string). Only a product bound to a declared project item can quote through this interface. Retain the purchase number and order ID together. Buyer approval is separate and must match this exact quote; the operator observes only independently supplied offline evidence.

```js
import { openPurchasedInventory } from './platform/inventory/index.mjs';

const { checkout, bindCosmetic } = openPurchasedInventory({
  checkoutOptions, identityHost: identity.host, buyerParticipants,
});
// After the release, product and payee terms have been pinned as above:
const product = { projectId, buildId, productId: 'lantern', version: 1 };
const cosmetic = bindCosmetic(creator, product);
const purchaseNumber = '1';
const { quote } = await cosmetic.prepare(playerSession, buyer, purchaseNumber, { sequence, feeStroops: 200 });
checkout.approve(buyer, product, quote.orderId, quote.digest); // only after the buyer accepts this quote
await checkout.execute(operator, product, quote.orderId, { resume: null, signedXdr }); // offline fixture envelope only
const result = cosmetic.fulfill(playerSession, quote.orderId, purchaseNumber);
```

An `unconfirmed` result has no grant; after interruption or reopen, call `checkout.reconcile(operator, product, orderId, null)` and retry `fulfill` with the same purchase number and an authenticated session for the original participant. Do not re-execute to recover. A confirmed order yields one `granted` result, then `duplicate` on exact retries; a second separately approved order for the same item adds a distinct grant. The checkout enforces Stop, cancellation and split withdrawal for unused orders. These controls do not erase an already claimed unknown order; reconcile it independently.

`identity.players.readPlayer` reads inventory with no checkout or wallet credential. The host can inspect a player's attributable grant with `identity.host.inventoryGrant(projectId, playerSession, 'purchase', orderId)`. After an identity-only rollback, use the surviving checkout records to reconcile and fulfill the original orders: grants already present are duplicates, and missing grants can be restored only for the original participant. Follow the [identity restore procedure](../identity/README.md): while the host is closed, replace only the primary identity database and retain its current restore safety fence. A backup predating an account deletion is unsafe; do not bypass the refusal by restoring the fence. Checkout never restores an identity or its credentials. Close the checkout and identity host on exit.

Local public-interface check: `node --test platform/inventory/purchased.test.mjs`.
