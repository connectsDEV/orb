import { CampaignBook } from './campaign.mjs';

// Replay a single release using decoded transfers, never the amounts asserted by a receipt.
// Source account *eligibility* still belongs to the operator; the capture only shows who sent.
export function replayCampaign(run, transfers, balance) {
  const {routes, credits, accounting} = run.operator;
  const {chain, channel} = run.ledger;
  const events = new Map(transfers.map(t => [t.eventId, t]));
  function observed(ref) {
    const transfer = events.get(ref.eventId);
    if (!transfer || transfer.transactionHash !== ref.transactionHash || transfer.scope !== ref.scope ||
        transfer.operationIndex !== ref.operationIndex || transfer.eventIndex !== ref.eventIndex)
      throw new Error('Missing or mismatched transfer coordinates.');
    return transfer;
  }
  const deposits = credits.map(c => observed(c.deposit));
  const book = new CampaignBook(':memory:', {
    networkPassphrase:chain.networkPassphrase, resetAnchor:chain.resetAnchor, xlmSac:chain.xlmSac,
    receivingContract:chain.receivingContract, routes,
    allowedSources:[...new Set(deposits.map(t => t.from))],
  });
  try {
    for (const deposit of deposits) book.credit(deposit);
    const releaseId = run.manifest.runId;
    const {campaignId, allocationStroops} = accounting;
    book.reserveRelease({releaseId, campaignId, amountStroops:allocationStroops});
    book.confirmRelease(releaseId, observed(accounting.release));
    const refunds = accounting.movements.filter(m => m.kind === 'refund');
    if (refunds.length > 1) throw new Error('Expected a single channel refund.');
    book.reconcileReturn(releaseId, {channel:channel.instance, paidStroops:String(balance.authorized),
      returnedStroops:String(balance.refund), transfer:refunds.length ? observed(refunds[0].evidence) : null});
    for (const credit of credits) {
      const replay = book.balance(credit.campaignId);
      const selected = campaignId === credit.campaignId;
      const allocated = selected ? BigInt(allocationStroops) : 0n;
      const spent = selected ? balance.authorized : 0n;
      const returned = selected ? balance.refund : 0n;
      if (replay.stopped || BigInt(replay.spentStroops) !== spent ||
          BigInt(replay.releasableStroops) !== BigInt(credit.amountStroops) - allocated ||
          BigInt(replay.treasuryHeldStroops) !== returned)
        throw new Error('Replayed campaign balance does not reconcile.');
    }
  } finally {
    book.close();
  }
}
