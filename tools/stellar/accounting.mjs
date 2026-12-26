// The codec checks identifiers and one-to-one references. Recompute values independently
// of the operator's billing implementation; do not trust its reported receipt totals.
const price = tokens => BigInt(tokens.promptTokens) + 5n * BigInt(tokens.outputTokens);
const sum = values => values.reduce((a, b) => a + BigInt(b), 0n);

export function checkAccounting(run) {
  const op = run.operator;
  const channel = run.ledger.channel;
  const accounting = op.accounting;
  const allocation = BigInt(accounting.allocationStroops);
  const cap = BigInt(channel.capStroops);
  if (op.routes[0].treasury === op.routes[1].treasury || op.credits[0].amountStroops !== op.credits[1].amountStroops ||
      allocation > BigInt(op.credits[0].amountStroops) || cap !== allocation) {
    throw new Error('Invalid campaign isolation, equal deposits or allocation cap.');
  }
  const usage = new Map(run.gateway.measurements.map(m => [m.attemptId, m.totals]));
  const receipts = new Map(op.receipts.map(r => [r.attemptId, r]));
  const charges = new Map();
  const paidDecisions = new Map();
  // Attempts are recorded in admission order. Regardless of when earlier calls finished,
  // their final charges were already covered by a hold or an authorization at admission.
  let committed = 0n;
  for (const attempt of op.attempts) {
    const reserved = BigInt(attempt.reservationStroops);
    if (reserved !== price(attempt.maximumTokens) || committed + reserved > cap)
      throw new Error('Reservation does not fit the remaining cap or token envelope.');
    if (attempt.status === 'uncertain') throw new Error('An attempt still needs reconciliation.');
    if (attempt.status !== 'measured') continue;
    const totals = usage.get(attempt.attemptId);
    const receipt = receipts.get(attempt.attemptId);
    if (!totals || !receipt || BigInt(totals.promptTokens) > BigInt(attempt.maximumTokens.promptTokens) ||
        BigInt(totals.outputTokens) > BigInt(attempt.maximumTokens.outputTokens)) throw new Error('Missing or out-of-bounds token measurement.');
    const charge = price(totals);
    if (charge !== BigInt(receipt.chargeStroops)) throw new Error('Token tariff does not match receipt.');
    if (charge === 0n) continue;
    committed += charge;
    if (paidDecisions.has(attempt.decisionId)) throw new Error('Duplicate charge for one decision.');
    paidDecisions.set(attempt.decisionId, receipt.receiptId);
    charges.set(receipt.authorizationId, charge);
  }
  if (!op.actions.length) throw new Error('No confirmed sponsored action.');
  for (const action of op.actions) {
    if (paidDecisions.get(action.decisionId) !== action.receiptId) throw new Error('Missing, reused or swapped sponsored action receipt.');
    paidDecisions.delete(action.decisionId);
  }
  let authorized = 0n;
  for (const voucher of op.authorizations) {
    const increment = charges.get(voucher.authorizationId);
    if (increment === undefined) throw new Error('Missing or duplicated authorization.');
    charges.delete(voucher.authorizationId);
    authorized += increment;
    if (authorized !== BigInt(voucher.cumulativeStroops) || authorized > cap) throw new Error('Cumulative authorization mismatch or overrun.');
  }
  if (charges.size || !accounting.closeTransactionHash) throw new Error('Incomplete authorization or close evidence.');
  const movements = accounting.movements;
  const total = kind => sum(movements.filter(m => m.kind === kind).map(m => m.amountStroops));
  if (total('other-inflow') || total('other-outflow') || total('funding') !== allocation || total('payout') !== authorized) {
    throw new Error('Channel movements do not reconcile to the allocation and authorizations.');
  }
  const refund = total('refund');
  if (accounting.refundStatus !== (refund ? 'confirmed' : 'not-needed') ||
      BigInt(accounting.residualStroops) !== 0n || refund + authorized !== allocation) {
    throw new Error('Channel refund pending, unverified or inconsistent.');
  }
  const fees = sum(run.ledger.transactions.map(t => t.feeStroops));
  return { allocation, authorized, refund, fees, providerCosts: op.attempts.map(a => a.providerCost) };
}
