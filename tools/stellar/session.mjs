import { createChannelOps } from './channel-ops.mjs';
import { ChannelJournal } from './journal.mjs';
import { challenge, verifyVoucher } from './voucher.mjs';
import { channelObservation, decodeTransfers, validateObservation } from './xdr.mjs';

// One operator, one approved release, one channel. This module prepares unsigned
// operations only. Never accept pins, journal paths or RPC captures from a player.
export function openChannel(path, configuration, book) {
  return open(path, configuration, book, null);
}

/** Trusted fixture code only. This store never contains a signature or executable operation. */
export function openSyntheticChannel(path, configuration, book, routes) {
  if (!Array.isArray(routes)) throw new TypeError('Expected pinned fixture routes.');
  return open(path, configuration, book, structuredClone(routes));
}

function open(path, configuration, book, fixtureRoutes) {
  const synthetic = fixtureRoutes !== null;
  const pins = structuredClone(configuration);
  if ('syntheticFixture' in pins) throw new Error('Unexpected channel pin.');
  const ops = createChannelOps(pins);
  if (!path || path === ':memory:' || !/^[0-9a-f]{64}$/.test(pins.receiverCodeHash) ||
      !/^[0-9a-f]{64}$/.test(pins.resetAnchor?.ledgerHash) || !/^[1-9][0-9]*$/.test(pins.resetAnchor?.ledger) ||
      Number(pins.resetAnchor.ledger) > 0xffffffff || !pins.campaignId) throw new Error('Invalid persistent channel pins.');
  const {releaseId, campaignId, capStroops} = pins;
  const journal = new ChannelJournal(path,synthetic ? {...pins, syntheticFixture:true} : pins);
  const operationFor = (kind, xdr) => synthetic ? { kind, source:'synthetic-offline' } : { kind, operationXdr:xdr() };

  function status() {
    const {phase, highest, effectiveAt, observations} = journal.read();
    return {phase, releaseId, capStroops, authorizedStroops:highest?.cumulativeStroops ?? '0', effectiveAt, observations};
  }

  function prepareRelease() {
    const state = journal.read();
    if (state.phase !== 'initial') throw new Error('Allocation already reserved. Reconcile the existing operation.');
    const operation = operationFor('release', () => ops.release());
    const release = book.reserveRelease({releaseId, campaignId, amountStroops:capStroops}, pins);
    if (release.state !== 'reserved') throw new Error('Allocation has already left the receiver.');
    journal.reserve(operation);
    if (!release.applied) throw new Error('Existing allocation: check the ledger before recovery.');
    return operation;
  }

  function prepareOpen(salt) {
    const operation = operationFor('open', () => ops.deploy(salt));
    journal.deploy(operation);
    return operation;
  }

  function readMeter(meter) {
    const state = meter.snapshot();
    if (meter.sessionId !== releaseId || state.capStroops !== capStroops) throw new Error('Wrong meter allocation.');
    return state;
  }

  function request(meter, attemptId) {
    if (attemptId !== undefined && !synthetic) throw new Error('Unexpected fixture attempt.');
    const state = readMeter(meter);
    const current = status();
    if (current.phase !== 'active' || state.stopReason || state.authorizedStroops !== current.authorizedStroops ||
        book.balance(campaignId).stopped) throw new Error('Cannot request a new signature on a stopped or divergent session.');
    if (meter.offeredAuthorization()) throw new Error('Outstanding intent: reconcile before requesting another signature.');
    const intent = meter.beginAuthorization(attemptId);
    if (!intent) return null;
    if (BigInt(intent.cumulativeStroops) !== BigInt(current.authorizedStroops) + BigInt(intent.incrementStroops))
      throw new Error('Meter increment does not follow the accepted commitment.');
    return synthetic ? intent : challenge(pins,intent);
  }

  function accept(meter, credential) {
    if (synthetic) throw new Error('Fixture journals cannot accept a voucher.');
    const state = readMeter(meter);
    const intent = meter.offeredAuthorization();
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

  function acceptFixture(meter, assertion) {
    if (!synthetic || typeof meter.platformEvidence !== 'function') throw new Error('Expected an offline fixture meter.');
    const state = readMeter(meter);
    const intent = meter.offeredAuthorization();
    const highest = journal.read().highest;
    if (!intent || status().phase !== 'active' || !assertion || Object.keys(assertion).length !== 3 ||
        ['authorizationId','incrementStroops','cumulativeStroops'].some(key => assertion[key] !== intent[key])) {
      throw new Error('No matching fixture authorization.');
    }
    if (highest?.authorizationId !== intent.authorizationId) {
      if (state.authorizedStroops !== (highest?.cumulativeStroops ?? '0')) throw new Error('Unexpected meter total.');
      journal.recordVerified(intent);
    } else if (highest.incrementStroops !== intent.incrementStroops || highest.cumulativeStroops !== intent.cumulativeStroops) {
      throw new Error('Mismatch recovering fixture authorization.');
    }
    if (meter.acknowledgeAuthorization(intent) !== 'acknowledged') throw new Error('Meter acknowledgment requires recovery.');
    return status();
  }

  function prepareClose(meter) {
    const state = readMeter(meter);
    if (!state.stopReason || state.heldStroops !== '0' || meter.pendingAuthorization())
      throw new Error('Stop the meter and reconcile pending authorizations before closing.');
    const {highest} = journal.read();
    const operation = highest ? operationFor('close', () => ops.close(highest.cumulativeStroops, highest.signature))
      : operationFor('close_start', () => ops.closeStart());
    journal.fence(state.authorizedStroops,operation);
    return operation;
  }

  function prepareRefund(currentLedger) {
    const operation = operationFor('refund', () => ops.refund());
    journal.refund(currentLedger,operation);
    return operation;
  }

  // Explicit operator attestation after checking both the original submission and its
  // ledger effects. Never retry an uncertain operation or mint a new voucher on restart.
  function recoverPrepared({allocation, kind, confirmedNotExecuted}) {
    const {pending} = journal.read();
    if (confirmedNotExecuted !== true || allocation !== releaseId || !pending || pending.kind !== kind)
      throw new Error('No matching operation with confirmed non-execution.');
    return pending;
  }

  function observe(kind, capture, archive) {
    const {highest} = journal.read();
    const observation = synthetic ? validateObservation(pins,kind,capture,fixtureRoutes) : channelObservation(pins,kind,capture,highest);
    if (synthetic && kind === 'close') {
      const payout = decodeTransfers(capture.chain,capture.transaction,capture.coordinates)
        .find(transfer => transfer.from === pins.instance && transfer.to === pins.recipient);
      if (payout?.amountStroops !== highest?.cumulativeStroops || !payout) {
        throw new Error('Fixture payout does not match the cumulative fixture authorization.');
      }
    }
    journal.observe(kind,observation,state => {
      archive?.();
      if (kind === 'release') book.confirmRelease(releaseId,observation.transfer);
      if (state.phase === 'reconciled') {
        const paidStroops = state.highest?.cumulativeStroops ?? '0';
        book.reconcileReturn(releaseId, {channel:pins.instance,paidStroops,
          returnedStroops:observation.transfer?.amountStroops ?? '0', transfer:observation.transfer});
      }
    });
    return status();
  }

  return {status, prepareRelease, prepareOpen, request, accept, prepareClose, prepareRefund, recoverPrepared, observe,
    ...(synthetic ? {acceptFixture} : {}), close:() => journal.close()};
}
