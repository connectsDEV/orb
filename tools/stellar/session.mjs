import { createChannelOps } from './channel-ops.mjs';
import { ChannelJournal } from './journal.mjs';
import { challenge, verifyVoucher } from './voucher.mjs';
import { channelObservation } from './xdr.mjs';

// One operator, one approved release, one channel. This module prepares unsigned
// operations only. Never accept pins, journal paths or RPC captures from a player.
export function openChannel(path, configuration, book) {
  const pins = structuredClone(configuration);
  const ops = createChannelOps(pins);
  if (!path || path === ':memory:' || !/^[0-9a-f]{64}$/.test(pins.receiverCodeHash) ||
      !/^[0-9a-f]{64}$/.test(pins.resetAnchor?.ledgerHash) || !/^[1-9][0-9]*$/.test(pins.resetAnchor?.ledger) ||
      Number(pins.resetAnchor.ledger) > 0xffffffff || !pins.campaignId) throw new Error('Invalid persistent channel pins.');
  const {releaseId, campaignId, capStroops} = pins;
  const journal = new ChannelJournal(path,pins);

  function status() {
    const {phase, highest, effectiveAt, observations} = journal.read();
    return {phase, authorizedStroops:highest?.cumulativeStroops ?? '0', effectiveAt, observations};
  }

  function prepareRelease() {
    const state = journal.read();
    if (state.phase !== 'initial') throw new Error('Allocation already reserved. Reconcile the existing operation.');
    const release = book.reserveRelease({releaseId, campaignId, amountStroops:capStroops});
    if (release.from !== pins.receivingContract || release.to !== pins.treasury || release.asset !== pins.xlmSac ||
        release.state !== 'reserved') throw new Error('Release does not match the campaign treasury and asset.');
    journal.reserve();
    if (!release.applied) throw new Error('Existing allocation: check the ledger before recovery.');
    return {kind:'release', operationXdr:ops.release()};
  }

  function prepareOpen(salt) {
    const operationXdr = ops.deploy(salt);
    journal.deploy();
    return {kind:'open', operationXdr};
  }

  function readMeter(meter) {
    const state = meter.snapshot();
    if (meter.sessionId !== releaseId || state.capStroops !== capStroops) throw new Error('Wrong meter allocation.');
    return state;
  }

  function request(meter) {
    const state = readMeter(meter);
    const current = status();
    if (current.phase !== 'active' || state.stopReason || state.authorizedStroops !== current.authorizedStroops ||
        book.balance(campaignId).stopped) throw new Error('Cannot request a new signature on a stopped or divergent session.');
    if (meter.pendingAuthorization()) throw new Error('Outstanding intent: reconcile before requesting another signature.');
    const intent = meter.beginAuthorization();
    if (!intent) return null;
    if (BigInt(intent.cumulativeStroops) !== BigInt(current.authorizedStroops) + BigInt(intent.incrementStroops))
      throw new Error('Meter increment does not follow the accepted commitment.');
    return challenge(pins,intent);
  }

  function accept(meter, credential) {
    const state = readMeter(meter);
    const intent = meter.pendingAuthorization();
    if (!intent || status().phase !== 'active') throw new Error('No outstanding channel intent.');
    // A stop disallows requesting a signature. A previously signed, unresolved intent
    // must still be reconciled, not forgotten or retried at a different amount.
    const highest = journal.read().highest;
    if (highest?.authorizationId === intent.authorizationId) {
      if (highest.cumulativeStroops !== intent.cumulativeStroops || highest.incrementStroops !== intent.incrementStroops)
        throw new Error('Mismatch recovering accepted authorization.');
      // After a crash between the journal commit and the meter acknowledgment,
      // reconstruct the challenge from the original intent. Never sign a replacement.
      verifyVoucher(pins,intent,{challenge:challenge(pins,intent).challenge,
        payload:{action:'voucher',amount:highest.cumulativeStroops,signature:highest.signature}});
    } else {
      if (state.authorizedStroops !== (highest?.cumulativeStroops ?? '0')) throw new Error('Unexpected meter total.');
      const signature = verifyVoucher(pins,intent,credential);
      journal.recordVerified({...intent,signature});
    }
    // Always commit the signed pair before exposing acknowledgment to the gateway.
    if (meter.acknowledgeAuthorization(intent) !== 'acknowledged') throw new Error('Meter acknowledgment requires recovery.');
    return status();
  }

  function prepareClose(meter) {
    const state = readMeter(meter);
    if (!state.stopReason || state.heldStroops !== '0' || meter.pendingAuthorization())
      throw new Error('Stop the meter and reconcile pending authorizations before closing.');
    const {highest} = journal.fence(state.authorizedStroops);
    return highest ? {kind:'close', operationXdr:ops.close(highest.cumulativeStroops, highest.signature)}
      : {kind:'close_start', operationXdr:ops.closeStart()};
  }

  function prepareRefund(currentLedger) {
    journal.refund(currentLedger);
    return {kind:'refund',operationXdr:ops.refund()};
  }

  function observe(kind, capture) {
    const observation = channelObservation(pins,kind,capture,journal.read().highest);
    journal.observe(kind,observation,state => {
      if (kind === 'release') book.confirmRelease(releaseId,observation.transfer);
      if (state.phase === 'reconciled') {
        const paidStroops = state.highest?.cumulativeStroops ?? '0';
        book.reconcileReturn(releaseId, {channel:pins.instance,paidStroops,
          returnedStroops:String(BigInt(capStroops) - BigInt(paidStroops)), transfer:observation.transfer});
      }
    });
    return status();
  }

  return {status, prepareRelease, prepareOpen, request, accept, prepareClose, prepareRefund, observe,
    close:() => journal.close()};
}
