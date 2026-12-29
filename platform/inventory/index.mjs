import { openCheckout } from '../../kit/products.mjs';

/**
 * Trusted Node host; offline fixture checkout only. `checkoutOptions.principals` is the
 * checkout principal Map. `buyerParticipants` maps those buyer capability objects to
 * project participant IDs verified by the host using identity, never by a game client.
 * Supply the same trusted bindings on reopen. Identity sign-in is not buyer approval.
 */
export function openPurchasedInventory({ checkoutOptions, identityHost, buyerParticipants }) {
  const creators = new Map();
  for (const [credential, { role, projectId }] of checkoutOptions.principals) {
    if (role === 'creator') creators.set(credential, projectId);
  }

  const projectBuyers = new Map();
  for (const [credential, participantId] of buyerParticipants) {
    const member = checkoutOptions.principals.get(credential);
    if (member?.role !== 'buyer' || typeof participantId !== 'string' || !participantId)
      throw new Error('Expected a checkout buyer bound to a project participant.');
    const { projectId, address: payer } = member;
    let buyers = projectBuyers.get(projectId);
    if (!buyers) projectBuyers.set(projectId, buyers = new Map());
    if (buyers.has(participantId)) throw new Error('A participant must have one checkout buyer per project.');
    buyers.set(participantId, { credential, payer });
  }

  const checkout = openCheckout(checkoutOptions);
  const { prepare, ...orderControls } = checkout;
  const { inspect, status, context } = orderControls;

  /** Bind one reviewed ordinary product version to its declared noncompetitive item ID. */
  function bindCosmetic(creator, selector) {
    if (!creators.has(creator) || creators.get(creator) !== selector?.projectId)
      throw new Error('Only the project creator can bind a cosmetic.');
    const { projectId, buildId, productId, version, kind } = inspect(creator, selector);
    if (kind !== 'ordinary') throw new Error('A cosmetic requires an ordinary checkout product.');
    if (!identityHost.hasItem(projectId, productId)) throw new Error('The cosmetic must be a declared project item.');
    const key = { projectId, buildId, productId, version };
    const buyers = projectBuyers.get(projectId);
    const purchase = (participantId, purchaseNumber) => ({
      roomId: participantId.replaceAll('-', ''), meetingId: purchaseNumber, event: null,
    });

    function buyerFor(sessionToken) {
      const { participantId } = identityHost.gamePlayer(projectId, sessionToken);
      const buyer = buyers?.get(participantId);
      if (!buyer) throw new Error('No checkout buyer is bound to this participant.');
      return { participantId, buyer };
    }

    return Object.freeze({
      async prepare(sessionToken, credential, purchaseNumber, terms) {
        const { participantId, buyer } = buyerFor(sessionToken);
        if (buyer.credential !== credential) throw new Error('Wrong checkout buyer for this participant.');
        return prepare(credential, key, purchase(participantId, purchaseNumber), 'purchase', terms);
      },

      // The quote's existing context durably binds it to the participant without a
      // second order store. A client cannot supply or override receipt facts.
      fulfill(sessionToken, orderId, purchaseNumber) {
        const { participantId, buyer } = buyerFor(sessionToken);
        const order = status(buyer.credential, key, orderId);
        if (order.status !== 'confirmed') return order;
        const { fixtureReceipt: receiptId, productPin, context: receiptContext } = order.entitlement;
        if (context(buyer.credential, key, purchase(participantId, purchaseNumber)).context !== receiptContext)
          throw new Error('Wrong participant or purchase context.');
        const grant = identityHost.grantInventory({ projectId, participantId, source: 'purchase',
          grantId: order.orderId, itemId: productId, quantity: 1,
          evidence: { receiptId, productPin, context: receiptContext, payer: buyer.payer },
        });
        return { orderId: order.orderId, ...grant, evidence: order.evidence };
      },
    });
  }

  return Object.freeze({ checkout: Object.freeze(orderControls), bindCosmetic });
}
