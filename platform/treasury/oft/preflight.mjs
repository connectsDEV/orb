import { isDeepStrictEqual } from 'node:util';
import { routes } from '@bagle/treasury';

const stellar = routes.oft.source;
const sepolia = routes.oft.target;
const maxShared = (1n << 64n) - 1n;

function fixturePath(network, eid, peer, remoteEid, localDecimals) {
  const uln = {
    requiredDvns: Object.freeze([`fixture-${network}-dvn`]), optionalDvns: Object.freeze([]),
    optionalThreshold: 0, confirmations: 12,
  };
  const library = direction => `fixture-${network}-${network === 'stellar' ? '' : `${direction}-`}uln302`;
  return Object.freeze({ eid, peer, remoteEid, localDecimals, sharedDecimals: 6,
    endpoint: `fixture-${network}-endpoint-v2`,
    send: Object.freeze({ ...uln, library: library('send'), executor: `fixture-${network}-executor`,
      maxMessageSize: 128, receiveGas: '200000', receiveValue: '0' }),
    receive: Object.freeze({ ...uln, library: library('receive') }) });
}

// Explicit controlled channel observations, not a deployment manifest or a recommended live security stack.
export const controlledOftPair = Object.freeze({
  stellar: fixturePath('stellar', 40600, routes.oft.forward.targetPeer, 40161, 7),
  sepolia: fixturePath('sepolia', 40161, routes.oft.reverse.targetPeer, 40600, 18),
});

const recipientBytes = Object.freeze({
  forward: `${'00'.repeat(12)}${'61'.repeat(20)}`, // synthetic Sepolia EOA
  reverse: '60'.repeat(32), // synthetic Stellar G-account payload, not a StrKey string
});

function localUnits(value) {
  return typeof value === 'string' && /^(0|[1-9][0-9]{0,35})$/.test(value) ? BigInt(value) : null;
}

function refusal(snapshot, evidence) {
  if (snapshot.ready !== true || evidence?.at !== snapshot.at) return 'unconfirmed-oft-observation';
  const { pair, quote, canSend } = evidence;
  if (!isDeepStrictEqual(pair, controlledOftPair)) return 'oft-path-mismatch';
  const forward = snapshot.direction === 'forward';
  const source = forward ? stellar : sepolia;
  const target = forward ? sepolia : stellar;
  const sourceRate = 10n ** BigInt(pair[source.network].localDecimals - 6);
  const targetRate = 10n ** BigInt(pair[target.network].localDecimals - 6);
  const input = localUnits(quote?.amountLd);
  if (input === null || input === 0n) return 'invalid-oft-amount';
  if (input % sourceRate !== 0n) return 'oft-dust';
  const shared = input / sourceRate;
  if (shared > maxShared) return 'oft-shared-overflow';
  if (shared !== 1_000_000n || shared * targetRate !== BigInt(target.unit) || input !== BigInt(source.unit)) {
    return 'oft-principal-mismatch';
  }
  if (quote.recipient !== recipientBytes[snapshot.direction] || quote.compose !== false) return 'oft-recipient-mismatch';
  // minAmountLd and both OFTReceipt amounts are in source-local units, not destination units.
  if (quote.minAmountLd !== quote.amountLd || quote.sentLd !== quote.amountLd || quote.receivedLd !== quote.amountLd ||
      quote.tokenFeeLd !== '0' || quote.zroFee !== '0' || quote.nativeFee !== snapshot.fees[`${source.network}-messaging`]) {
    return 'oft-quote-mismatch';
  }
  return canSend === true ? null : 'oft-send-unavailable';
}

/** Publish a controlled observation through the treasury operator's observer capability. Never dispatches. */
export function observeOftPreflight(treasury, observer, snapshot, evidence) {
  if (snapshot.lane !== 'oft' || !['forward', 'reverse'].includes(snapshot.direction)) {
    throw new Error('An exact controlled OFT direction is required.');
  }
  const reason = refusal(snapshot, evidence);
  // A negative observation must fence an earlier quote even if policy rejects the snapshot itself.
  try {
    const operation = treasury.observe(observer, { ...snapshot, ready: reason === null });
    return { operation, ready: reason === null, reason };
  } catch (error) {
    treasury.refuseLane(observer, 'oft');
    throw error;
  }
}
