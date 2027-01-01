import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { isDeepStrictEqual as same } from 'node:util';
import { ARTIFACT, EXERCISE, PROJECT, amount, digest, id, insist, keys, proposalFor, time } from '../policy.mjs';

const { Asset, Networks, StrKey } = createRequire(new URL('../../../kit/package.json', import.meta.url))('@stellar/stellar-sdk/base');
const stellarNativeSac = Asset.native().contractId(Networks.TESTNET);

// Catalog identities, not a claim of an available path, deployed token, or configured peers.
// https://docs.layerzero.network/v2/deployments/chains/stellar-testnet
// https://docs.layerzero.network/v2/deployments/chains/sepolia
const networks = {
  stellar: { eid: 40600, endpoint: 'CALTBA5S6GRJEHAXFP45LGGLKWWAF7HTZCPNUBUJF2HWWRRLQNV35AIV',
    decimals: 7, native: 'XLM' },
  sepolia: { eid: 40161, endpoint: '0x6edce65403992e310a62460808c4b910d972f10f', decimals: 18, native: 'ETH' },
};
const maxShared = (1n << 64n) - 1n;
const zero32 = '0'.repeat(64);
const zeroEvm = `0x${'0'.repeat(40)}`;
const hex32 = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value) && value !== zero32;
const evm = value => typeof value === 'string' && /^0x[0-9a-f]{40}$/.test(value) && value !== zeroEvm;
const contract = (network, value) => typeof value === 'string' &&
  (network === 'stellar' ? StrKey.isValidContract(value) : evm(value));
const holder = (network, value) => contract(network, value) ||
  (network === 'stellar' && typeof value === 'string' && StrKey.isValidEd25519PublicKey(value));
const addressBytes = (network, address) => network === 'sepolia' ? address.slice(2).padStart(64, '0') :
  Buffer.from(address[0] === 'C' ? StrKey.decodeContract(address) : StrKey.decodeEd25519PublicKey(address)).toString('hex');

const fixtureContract = byte => StrKey.encodeContract(Buffer.alloc(32, byte));
const fixtureAccount = byte => StrKey.encodeEd25519PublicKey(Buffer.alloc(32, byte));
const fixtureEvm = byte => `0x${byte.repeat(20)}`;
const fixtureIssuer = fixtureAccount(0x53);
const fixtureSepoliaAccount = fixtureEvm('61');
const fixtureNetworks = {
  // The two holder addresses encode the reverse and forward recipients accepted by OFT preflight.
  stellar: { eid: networks.stellar.eid, endpoint: networks.stellar.endpoint, epoch: 'synthetic-stellar-cut',
    oft: fixtureContract(0x51), asset: new Asset('OFTLOCAL', fixtureIssuer).contractId(Networks.TESTNET),
    issuer: fixtureIssuer, assetCode: 'OFTLOCAL', account: fixtureAccount(0x60), decimals: networks.stellar.decimals },
  sepolia: { eid: networks.sepolia.eid, endpoint: networks.sepolia.endpoint, epoch: 'synthetic-sepolia-cut',
    oft: fixtureEvm('54'), asset: fixtureEvm('55'), issuer: null, assetCode: null, account: fixtureSepoliaAccount,
    decimals: networks.sepolia.decimals },
};
const fixtureStellarFeePayer = fixtureAccount(0x57);
const fixtureChannels = {
  forward: { sendLibrary: fixtureContract(0x56), options: '0003',
    sourceFeePayer: fixtureStellarFeePayer, destinationFeePayer: fixtureSepoliaAccount },
  reverse: { sendLibrary: fixtureEvm('59'), options: '0003',
    sourceFeePayer: fixtureSepoliaAccount, destinationFeePayer: fixtureStellarFeePayer },
};

/** Require the controlled synthetic corridor before attaching a capture to the treasury journal. */
function assertFixtureOftPath(review) {
  const refusal = 'Unreviewed OFT path: expected the controlled synthetic corridor.';
  insist(review?.provenance === 'synthetic' && same(review.networks, fixtureNetworks) &&
    Array.isArray(review.selections) && review.selections.length > 0, refusal);
  const directions = new Set();
  for (const selection of review.selections) {
    const direction = selection?.proposal?.direction;
    insist(direction === 'forward' || direction === 'reverse', refusal);
    directions.add(direction);
  }
  insist(keys(review.channels, [...directions]), refusal);
  for (const direction of directions) insist(same(review.channels[direction], fixtureChannels[direction]), refusal);
}

// PacketV1Codec.sol (LayerZero-Labs/LayerZero-v2, evm/protocol/contracts/messagelib/libs)
// followed by OFTMsgCodec.sol (LayerZero-Labs/devtools, packages/oft-evm/contracts/libs).
// Stellar oft-core/src/codec/oft_msg_codec.rs has the same bytes32/u64 plain message format.
// Decode the emitted GUID; do not synthesize or recompute it.
function decodePacket(raw) {
  insist(typeof raw === 'string' && /^[0-9a-f]{306}$/.test(raw) && raw.startsWith('01'),
    'Expected a standard PacketV1, plain OFT message with no compose bytes.');
  const wire = Buffer.from(raw, 'hex');
  const field = (start, end) => raw.slice(2 * start, 2 * end);
  return { nonce: wire.readBigUInt64BE(1).toString(), srcEid: wire.readUInt32BE(9), sender: field(13, 45),
    dstEid: wire.readUInt32BE(45), receiver: field(49, 81), guid: field(81, 113),
    recipient: field(113, 145), shared: wire.readBigUInt64BE(145) };
}

function networkPin(network, pin) {
  const official = networks[network];
  insist(keys(pin, ['eid', 'endpoint', 'epoch', 'oft', 'asset', 'issuer', 'assetCode', 'account', 'decimals']) &&
    pin.eid === official.eid && pin.endpoint === official.endpoint && pin.decimals === official.decimals && id(pin.epoch) &&
    contract(network, pin.oft) && pin.oft !== pin.endpoint && contract(network, pin.asset) && pin.asset !== pin.endpoint &&
    pin.asset !== stellarNativeSac && holder(network, pin.account), 'Invalid OFT network identity pins.');
  // A null issuer relies on the reviewer's ERC-20/custom SEP-41 classification.
  if (pin.issuer === null) {
    insist(pin.assetCode === null, 'An OFT classic asset code requires its exact Stellar issuer.');
  } else {
    insist(network === 'stellar' && typeof pin.issuer === 'string' && StrKey.isValidEd25519PublicKey(pin.issuer) &&
      pin.issuer !== pin.account && typeof pin.assetCode === 'string' && /^[A-Za-z0-9]{1,12}$/.test(pin.assetCode) &&
      new Asset(pin.assetCode, pin.issuer).contractId(Networks.TESTNET) === pin.asset,
    'OFT Stellar classic asset, issuer and testnet SAC do not match.');
  }
  return { ...pin, network, oftBytes: addressBytes(network, pin.oft), accountBytes: addressBytes(network, pin.account),
    native: official.native };
}

function selectionPlan(selection) {
  insist(keys(selection, ['snapshot', 'selectedAt', 'proposal']) && time(selection.selectedAt) &&
    selection.snapshot?.lane === 'oft' && hex32(selection.proposal?.planId), 'Exact published OFT selection required.');
  const { snapshot, selectedAt, proposal } = selection;
  const chosen = proposalFor(snapshot, selectedAt);
  const operation = digest(ARTIFACT, PROJECT, snapshot.obligation);
  insist(chosen.status === 'proposed' && same(proposal, { ...chosen, operation, project: PROJECT, exercise: EXERCISE,
    artifact: ARTIFACT, planId: proposal.planId }), 'Published OFT proposal does not match the selected treasury rules.');
  return proposal;
}

function unique(seen, coordinate) {
  insist(!seen.has(coordinate), `Repeated OFT coordinate in this cut: ${coordinate}.`);
  seen.add(coordinate);
}

function transaction(tx, pin, peer, earliest, eventFields, cut) {
  insist(keys(tx, ['network', 'epoch', 'height', 'blockHash', 'at', 'txIndex', 'txHash', 'success', 'final', 'peer',
    'token', 'native', 'fees', ...eventFields]) && tx.network === pin.network && tx.epoch === pin.epoch &&
    tx.peer === peer.oftBytes && tx.success === true && tx.final === true && time(tx.height) && tx.height > 0 &&
    (pin.network !== 'stellar' || tx.height <= 0xffffffff) && time(tx.txIndex) && hex32(tx.blockHash) &&
    hex32(tx.txHash) && time(tx.at) && tx.at >= earliest, 'Final OFT transaction or configured peer does not match pinned path.');
  const scope = `${pin.network}:${pin.epoch}`;
  const height = `${scope}:height:${tx.height}`;
  const hash = `${scope}:hash:${tx.blockHash}`;
  insist((!cut.blocks.has(height) || cut.blocks.get(height) === hash) &&
    (!cut.blocks.has(hash) || cut.blocks.get(hash) === height), 'Conflicting OFT block or ledger coordinates.');
  cut.blocks.set(height, hash);
  cut.blocks.set(hash, height);
  unique(cut.seen, `tx:${scope}:${tx.txHash}`);
  const slot = `${height}:${tx.txIndex}`;
  unique(cut.seen, `slot:${slot}`);
  // EVM logIndex is block-wide; Stellar's event ordinal is local to the ledger transaction.
  return pin.network === 'sepolia' ? hash : slot;
}

function event(row, fields, emitter, scope, seen) {
  insist(keys(row, ['emitter', 'index', ...fields]) && row.emitter === emitter && time(row.index),
    'OFT event is not at the pinned emitter and transaction.');
  unique(seen, `event:${scope}:${row.index}`);
}

function balances(row, account, asset) {
  insist(keys(row, ['account', 'asset', 'before', 'after', 'usableBefore', 'usableAfter']) &&
    row.account === account && row.asset === asset, 'OFT balances do not name the pinned asset and holder.');
  const before = amount(row.before), after = amount(row.after);
  const usableBefore = amount(row.usableBefore), usableAfter = amount(row.usableAfter);
  insist(usableBefore <= before && usableAfter <= after, 'Usable OFT balance exceeds account balance.');
  return { delta: after - before, usableDelta: usableAfter - usableBefore, usableAfter };
}

function nativeFees(tx, pin, account, plan, kinds) {
  insist(keys(tx.fees, kinds), 'Exact native OFT fee actions required.');
  let total = 0n;
  for (const { kind, max } of plan.fees) {
    if (!Object.hasOwn(tx.fees, kind)) continue;
    const charged = amount(tx.fees[kind]);
    insist(charged > 0n && charged <= amount(max), 'Native OFT fee exceeds selected bound or is missing.');
    total += charged;
  }
  const payer = balances(tx.native, account, pin.native);
  insist(payer.delta === -total && payer.usableDelta === -total, 'Native OFT fee does not reconcile with payer balances.');
}

function position({ network, height, blockHash, txIndex, txHash, at }, eventIndex, oftEventIndex) {
  return { network, height, blockHash, txIndex, txHash, at, eventIndex, oftEventIndex };
}

function inspectCapture(record, selection, { source, target, channel }, cut) {
  const { proposal: plan, snapshot, selectedAt } = selection;
  insist(keys(record, ['operation', 'planId', 'direction', 'source', 'destination']) &&
    record.operation === plan.operation && record.direction === plan.direction,
    'Capture does not name the selected treasury operation and leg.');
  const tx = record.source;
  const sourceScope = transaction(tx, source, target, selectedAt, ['packetSent', 'oftSent', 'send'], cut);
  insist(tx.at < plan.dueAt, 'Source OFT send is outside the selected window.');
  event(tx.packetSent, ['bytes', 'sendLibrary', 'options'], source.endpoint, sourceScope, cut.seen);
  insist(tx.packetSent.sendLibrary === channel.sendLibrary && tx.packetSent.options === channel.options,
    'OFT send library or options differ from the directional pins.');
  const packet = decodePacket(tx.packetSent.bytes);
  insist(packet.nonce !== '0' && packet.srcEid === plan.route.sourceEid && packet.srcEid === source.eid &&
    packet.dstEid === plan.route.targetEid && packet.dstEid === target.eid && packet.sender === source.oftBytes &&
    packet.receiver === target.oftBytes && packet.recipient === target.accountBytes && hex32(packet.guid),
    'Packet EIDs, OFT peers, nonce, recipient or GUID do not match the selected path.');
  unique(cut.seen, `guid:${packet.guid}`);
  unique(cut.seen, `nonce:${packet.srcEid}:${packet.sender}:${packet.dstEid}:${packet.receiver}:${packet.nonce}`);

  event(tx.oftSent, ['guid', 'dstEid', 'from', 'sentLd', 'receivedLd'], source.oft, sourceScope, cut.seen);
  insist(tx.oftSent.guid === packet.guid && tx.oftSent.dstEid === packet.dstEid && tx.oftSent.from === source.account,
    'OFTSent GUID, endpoint or sender does not bind the PacketSent bytes.');
  insist(keys(tx.send, ['amountLd', 'minAmountLd', 'lzTokenFee']) && tx.send.lzTokenFee === '0',
    'Expected a standard OFT send paid in native fees.');
  const sourceRate = 10n ** BigInt(source.decimals - plan.route.sharedDecimals);
  const targetRate = 10n ** BigInt(target.decimals - plan.route.sharedDecimals);
  const input = amount(tx.send.amountLd), minimum = amount(tx.send.minAmountLd);
  const shared = input / sourceRate, debit = shared * sourceRate, credit = shared * targetRate;
  insist(shared > 0n && shared <= maxShared && shared === packet.shared && shared === amount(plan.canonical) &&
    debit === amount(plan.debit) && minimum === debit && credit === amount(plan.credit) &&
    amount(tx.oftSent.sentLd) === debit && amount(tx.oftSent.receivedLd) === debit,
    'Post-dust OFT send, minimum, shared amount or receipt differs from the selected principal.');
  const sourceBalance = balances(tx.token, source.account, source.asset);
  insist(tx.token.usableBefore === snapshot.sourceAvailable && sourceBalance.delta === -debit &&
    sourceBalance.usableDelta === -debit && sourceBalance.usableAfter >= amount(plan.floor),
    'OFT debit or usable source reserve does not reconcile.');
  nativeFees(tx, source, channel.sourceFeePayer, plan, [`${source.network}-messaging`, `${source.network}-execution`]);

  let reason = 'no-destination-evidence', destination = null;
  let usableCredit = 0n;
  const rx = record.destination;
  if (rx !== null) {
    const destScope = transaction(rx, target, source, tx.at, ['packetDelivered', 'oftReceived'], cut);
    const delivery = rx.packetDelivered;
    event(delivery, ['origin', 'receiver'], target.endpoint, destScope, cut.seen);
    // PacketDelivered has no GUID: bind its Origin and receiver, and the OFTReceived GUID below.
    insist(same(delivery.origin, { srcEid: packet.srcEid, sender: packet.sender, nonce: packet.nonce }) &&
      delivery.receiver === target.oft, 'PacketDelivered origin or receiver does not link the source packet.');
    nativeFees(rx, target, channel.destinationFeePayer, plan, [`${target.network}-execution`]);
    const targetBalance = balances(rx.token, target.account, target.asset);
    insist(rx.token.usableBefore === snapshot.targetAvailable, 'Destination starting balance does not link the selected reserve.');
    if (rx.oftReceived === null) {
      insist(targetBalance.delta === 0n && targetBalance.usableDelta === 0n, 'Unlinked OFT destination credit.');
      reason = 'delivered-without-oft-credit';
    } else {
      const received = rx.oftReceived;
      event(received, ['guid', 'srcEid', 'to', 'receivedLd'], target.oft, destScope, cut.seen);
      // Stellar clears at the endpoint before the OFT credit; EVM EndpointV2 emits delivery after the OFT callback.
      insist(target.network === 'stellar' ? delivery.index < received.index : received.index < delivery.index,
        'OFTReceived and PacketDelivered event order does not match the destination network.');
      insist(received.guid === packet.guid && received.srcEid === packet.srcEid && received.to === target.account &&
        amount(received.receivedLd) === credit, 'OFTReceived GUID, sender endpoint, recipient or amount does not match.');
      insist(targetBalance.delta === credit && targetBalance.usableDelta >= 0n && targetBalance.usableDelta <= credit,
        'OFT recipient balance does not match the credited amount.');
      usableCredit = targetBalance.usableDelta;
      reason = usableCredit === credit ? null : 'destination-credit-not-fully-usable';
    }
    destination = position(rx, delivery.index, rx.oftReceived?.index ?? null);
  }
  return { operation: plan.operation, planId: plan.planId, direction: plan.direction,
    status: reason === null ? 'linked' : 'held', reason, guid: packet.guid, nonce: packet.nonce,
    sourceDebit: debit.toString(), dust: (input - debit).toString(), usableCredit: usableCredit.toString(),
    fees: { ...tx.fees, ...rx?.fees }, source: position(tx, tx.packetSent.index, tx.oftSent.index), destination };
}

function checkOftCut(review, captureBytes, original) {
  insist(keys(review, ['provenance', 'captureSha256', 'networks', 'channels', 'selections']) &&
    ['synthetic', 'external-assertions'].includes(review.provenance) && hex32(review.captureSha256) &&
    captureBytes instanceof Uint8Array && captureBytes.buffer instanceof ArrayBuffer &&
    createHash('sha256').update(captureBytes).digest('hex') === review.captureSha256,
    'An independently pinned raw OFT export is required.');
  insist(keys(review.networks, ['stellar', 'sepolia']) &&
    Array.isArray(review.selections) && review.selections.length > 0, 'Exact reviewed OFT pair and published selections required.');
  const capture = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(captureBytes));
  insist(keys(capture, ['format', 'provenance', 'records']) && capture.format === 'oft-evidence/v1' &&
    capture.provenance === review.provenance && Array.isArray(capture.records) &&
    capture.records.length === review.selections.length,
    'Capture must cover the exact published OFT selections.');
  if (original !== undefined && review.selections.at(-1)?.proposal?.direction === 'reverse') {
    const [forward] = capture.records;
    insist(original && same(review.selections[0], original.selection) &&
      digest(review.networks, { forward: review.channels?.forward }) === original.laneDigest &&
      forward?.direction === 'forward' && digest(forward) === original.receiptDigest,
      'Original OFT selection, path or receipt differs from the credited forward observation.');
  }
  const stellar = networkPin('stellar', review.networks.stellar);
  const sepolia = networkPin('sepolia', review.networks.sepolia);
  const cut = { seen: new Set(), blocks: new Map() };
  const selections = new Map();
  const directions = new Set();
  for (const selection of review.selections) {
    const plan = selectionPlan(selection);
    unique(cut.seen, `operation:${plan.operation}:${plan.direction}`);
    unique(cut.seen, `selection:${plan.planId}`);
    selections.set(plan.planId, selection);
    directions.add(plan.direction);
  }
  insist(keys(review.channels, [...directions]), 'Exact directional channel pins required for the selected legs.');
  const paths = new Map();
  for (const direction of directions) {
    const [source, target] = direction === 'forward' ? [stellar, sepolia] : [sepolia, stellar];
    const channel = review.channels[direction];
    insist(keys(channel, ['sendLibrary', 'options', 'sourceFeePayer', 'destinationFeePayer']) &&
      contract(source.network, channel.sendLibrary) && holder(source.network, channel.sourceFeePayer) &&
      holder(target.network, channel.destinationFeePayer) && typeof channel.options === 'string' &&
      /^0003(?:[0-9a-f]{2})*$/.test(channel.options), 'Exact OFT directional channel pins required.');
    paths.set(direction, { source, target, channel });
  }
  const forwards = new Map();
  const transfers = capture.records.map(record => {
    const selection = selections.get(record?.planId);
    insist(selection, 'Unknown or repeated published OFT selection in capture.');
    selections.delete(record.planId);
    const { direction, operation } = selection.proposal;
    const forward = direction === 'forward';
    if (!forward) {
      insist(forwards.has(operation) && forwards.get(operation) <= selection.selectedAt,
        'OFT return lacks an earlier linked original credit for this operation.');
    }
    const transfer = inspectCapture(record, selection, paths.get(direction), cut);
    if (forward && transfer.status === 'linked') forwards.set(operation, transfer.destination.at);
    return transfer;
  });
  return { records: capture.records, inspection: { provenance: review.provenance, captureSha256: review.captureSha256,
    externallyVerified: false, transferPass: false, transfers } };
}

/**
 * Check a reviewed OFT cut. `review` is trusted operator input, separately obtained from the exact UTF-8
 * `captureBytes` JSON export (one normalized record per published selection). A pin binds bytes
 * relative to the review, not chain inclusion, canonical finality, balance attribution or spendability.
 * The reviewer supplies transaction-isolated balance observations, deployment/readback validity and
 * the selection's publication. The check is limited to the treasury's 7/18 local and 6 shared decimals,
 * standard lossless token accounting, native fees, no compose and the selected testnet direction(s).
 * Catalog endpoints and library support do not identify an active test asset or security configuration.
 * No network, dispatch, reconciliation or writes.
 */
export function inspectOftCut(review, captureBytes) {
  return checkOftCut(review, captureBytes).inspection;
}

/**
 * Project a checked cut onto an independently supplied journal publication ({ proposal, selectedAt }).
 * Standalone diagnostics may report dust; the controlled journal requires exact sends.
 */
export function readOftObservation(review, captureBytes, selection) {
  return projectObservation(review, checkOftCut(review, captureBytes), selection);
}

export function readFixtureOftObservation(review, captureBytes, selection, original, excludeSimulated) {
  assertFixtureOftPath(review);
  insist(selection.proposal.direction === 'forward' || original, 'Original OFT publication required.');
  const cut = checkOftCut(review, captureBytes, original);
  insist(cut.inspection.transfers.every(transfer => transfer.dust === '0'), 'OFT preflight requires a dust-free send.');
  const coordinates = [];
  for (const [index, record] of cut.records.entries()) {
    const { snapshot, proposal } = review.selections[index];
    coordinates.push(record.source.oftSent.guid);
    for (const tx of [record.source, record.destination]) {
      if (!tx) continue;
      coordinates.push(tx.blockHash, tx.txHash);
      const { payer } = proposal.fees.find(fee => fee.network === tx.network);
      insist(tx.native.usableBefore === snapshot.feeBalances[payer], 'OFT opening fee balance differs from the reservation.');
    }
  }
  excludeSimulated(coordinates);
  return projectObservation(review, cut, selection);
}

function projectObservation(review, { records, inspection }, selection) {
  const { provenance, captureSha256: evidenceDigest, externallyVerified, transferPass, transfers } = inspection;
  const { proposal, selectedAt } = review.selections.at(-1);
  const { operation, direction, planId, guid: packetId, source, destination, status } = transfers.at(-1);
  insist(keys(selection, ['proposal', 'selectedAt']) && same(selection.proposal, proposal) &&
    selection.selectedAt === selectedAt && proposal.planId === planId &&
    transfers.length === (direction === 'forward' ? 1 : 2),
  'OFT observation requires the exact selected journal publication with no later or replacement leg.');

  const record = records.at(-1);
  return { operation, direction, planId, sourceEpoch: review.networks[proposal.source.network].epoch,
    destinationEpoch: review.networks[proposal.target.network].epoch, sourceTx: source.txHash, packetId,
    destinationTx: destination?.txHash ?? null, status: destination === null ? 'pending' : status === 'linked' ? 'observed' : 'held',
    sourceDigest: digest(record.source), receiptDigest: digest(record), sourceAt: source.at, destinationAt: destination?.at ?? null,
    evidenceDigest, provenance, externallyVerified, transferPass };
}
