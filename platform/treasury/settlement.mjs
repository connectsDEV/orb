import { ARTIFACT, EXERCISE, PROJECT, amount, digest, feeLimits, insist, keys, laneFor, same, time } from './policy.mjs';

export function dispatchEnvelope(journal, planId, plan, grantId, expiresAt, at) {
  const dispatch = digest('treasury-dispatch', journal, planId, grantId);
  return { synthetic: true, journal, dispatch, planId, plan, grantId, expiresAt, at,
    sourceTx: digest(dispatch, 'source'), message: digest(dispatch, 'message'), destinationTx: digest(dispatch, 'destination') };
}

function checkCctp(raw, envelope) {
  const { plan, message } = envelope;
  const { route } = plan;
  insist(typeof raw === 'string' && /^[0-9a-f]{928}$/.test(raw), 'Original synthetic CCTP bytes required.');
  const wire = Buffer.from(raw, 'hex');
  const slice = (start, end) => raw.slice(start * 2, end * 2);
  insist(wire.readUInt32BE(0) === 1 && wire.readUInt32BE(148) === 1 &&
    wire.readUInt32BE(4) === route.sourceDomain && wire.readUInt32BE(8) === route.targetDomain &&
    slice(12, 44) === message && slice(44, 76) === route.sender && slice(76, 108) === route.messenger &&
    slice(108, 140) === route.destinationCaller && slice(184, 216) === route.mintRecipient &&
    slice(152, 184) === route.burnToken && slice(248, 280) === route.messageSender &&
    wire.readUInt32BE(140) === route.standardFinality && wire.readUInt32BE(144) === route.standardFinality &&
    BigInt(`0x${slice(216, 248)}`) === amount(plan.canonical) && BigInt(`0x${slice(280, 344)}`) === 0n &&
    slice(376, 464) === route.hook, 'CCTP wire identity, forwarding, amount or fee mismatch.');
}

function balance(row, endpoint, operation, transaction, message) {
  insist(keys(row, ['account', 'asset', 'network', 'epoch', 'operation', 'transaction', 'message', 'final', 'before', 'after', 'spendable']) &&
    row.account === endpoint.account && row.asset === endpoint.asset && row.network === endpoint.network &&
    row.epoch === endpoint.epoch && row.operation === operation && row.transaction === transaction && row.message === message &&
    row.final === true && typeof row.spendable === 'boolean', 'Final asset receipt does not match this operation.');
  return { before: amount(row.before), after: amount(row.after) };
}

function evidenceDigest(...parts) {
  return digest(JSON.stringify(parts, (_, value) => value && typeof value === 'object' && !Array.isArray(value) ?
    Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value));
}

export function evidenceContinuity(evidence, report, previous) {
  const { decoded: _ignored, ...packet } = evidence.packet;
  const audit = { evidenceId: evidenceDigest({ ...evidence, packet }), observedAt: evidence.observedAt,
    sourceId: evidenceDigest(evidence.source, packet.raw) };
  if (!previous || previous.evidenceId === audit.evidenceId) return audit;
  insist(previous.reason === 'pending' && report.reason !== 'source-rejected' && previous.sourceId === audit.sourceId,
    'Final source or terminal evidence cannot be replaced.');
  insist(audit.observedAt > previous.observedAt && previous.fees.every((fee, i) =>
    fee.network !== evidence.source.network || fee.amount === report.fees[i].amount),
    'Evidence cannot regress or change a final fee.');
  return audit;
}

export function inspectSettlement(envelope, evidence) {
  const { plan, dispatch, sourceTx, destinationTx, message } = envelope;
  const lane = laneFor(plan.lane);
  const forward = plan.direction === 'forward';
  const sourceEndpoint = forward ? lane.source : lane.target;
  const targetEndpoint = forward ? lane.target : lane.source;
  const limits = feeLimits(lane, plan.direction);
  insist(envelope.synthetic === true && envelope.at < envelope.expiresAt &&
    plan.project === PROJECT && plan.artifact === ARTIFACT && plan.exercise === EXERCISE &&
    ['forward', 'reverse'].includes(plan.direction) && same(plan.source, sourceEndpoint) && same(plan.target, targetEndpoint) &&
    same(plan.route, lane[plan.direction]) && plan.canonical === lane.sharedUnit && plan.debit === sourceEndpoint.unit &&
    plan.credit === targetEndpoint.unit && amount(plan.floor) === 2n * amount(sourceEndpoint.unit) &&
    plan.fees.length === limits.length && limits.every(({ kind, network, payer, cap }, i) =>
      plan.fees[i].kind === kind && plan.fees[i].network === network && plan.fees[i].payer === payer &&
      amount(plan.fees[i].max) <= amount(cap)), 'Dispatch does not match the approved synthetic policy.');
  insist(keys(evidence, ['dispatch', 'source', 'packet', 'destination', 'fees', 'observedAt']) && evidence.dispatch === dispatch &&
    time(evidence.observedAt) && evidence.observedAt >= envelope.at, 'Independent dispatch evidence required.');
  const packet = evidence.packet;
  const packetKeys = ['id', 'state', 'sourceTransaction', 'destinationTransaction', 'route', 'raw', 'consumed', 'attested'];
  // Circle's decoded metadata can omit Stellar addresses and the hook; only raw bytes bind them.
  if (plan.lane === 'cctp' && packet && Object.hasOwn(packet, 'decoded')) packetKeys.push('decoded');
  insist(keys(packet, packetKeys) &&
    ['pending', 'delivered', 'destination-failed', 'source-rejected'].includes(packet.state) &&
    packet.sourceTransaction === sourceTx && same(packet.route, plan.route), 'Packet does not match the authorized rail.');
  const rejected = packet.state === 'source-rejected';
  const delivered = packet.state === 'delivered';
  const attemptedDestination = delivered || packet.state === 'destination-failed';
  const packetId = rejected ? null : message;
  insist(packet.id === packetId && packet.destinationTransaction === (attemptedDestination ? destinationTx : null) &&
    packet.consumed === delivered, 'Packet coordinates or execution state do not link source and destination.');
  insist(plan.lane === 'cctp' && !rejected ?
    typeof packet.attested === 'boolean' && (!attemptedDestination || packet.attested) : packet.attested === null,
    'CCTP destination execution requires a matching attestation observation.');
  if (!rejected && plan.lane === 'cctp' && plan.direction === 'forward') checkCctp(packet.raw, envelope);
  else insist(packet.raw === null, 'Unexpected CCTP bytes for this outcome or route.');

  const coordinates = [`${plan.source.network}:${plan.source.epoch}:${sourceTx}`];
  if (!rejected) coordinates.push(`${plan.lane}:${plan.source.epoch}:${message}`);
  const source = balance(evidence.source, plan.source, plan.operation, sourceTx, packetId);
  insist(evidence.source.spendable === !rejected, 'Source outcome does not match the packet.');
  if (attemptedDestination) {
    coordinates.push(`${plan.target.network}:${plan.target.epoch}:${destinationTx}`);
    const destination = balance(evidence.destination, plan.target, plan.operation, destinationTx, message);
    const credit = delivered ? amount(plan.credit) * (plan.target.network === 'arc' ? 10n ** 12n : 1n) : 0n;
    insist(evidence.destination.spendable === delivered && destination.after - destination.before === credit,
      'No exact, spendable credit for this operation.');
  } else insist(evidence.destination === null, 'Unlinked destination receipt.');

  insist(keys(evidence.fees, plan.fees.map(fee => fee.kind)), 'Complete independent fee evidence is required.');
  let arcGas = 0n;
  const fees = plan.fees.map(({ kind, network, payer, max }) => {
    const fee = evidence.fees[kind];
    const isSource = network === plan.source.network;
    const epoch = (isSource ? plan.source : plan.target).epoch;
    const transaction = kind.endsWith('-approval') ? digest(dispatch, kind) : (isSource ? sourceTx : destinationTx);
    insist(keys(fee, ['network', 'epoch', 'payer', 'transaction', 'dispatch', 'amount', 'final']) &&
      fee.network === network && fee.epoch === epoch && fee.payer === payer && fee.transaction === transaction &&
      fee.dispatch === dispatch && fee.final === true, 'Fee receipt does not match this dispatch.');
    const charged = amount(fee.amount);
    insist(charged <= amount(max) && (isSource || attemptedDestination || charged === 0n),
      'Fee exceeds the reservation or is not linked to an attempted action.');
    if (charged > 0n && kind.endsWith('-approval')) coordinates.push(`${network}:${epoch}:${transaction}`);
    if (payer === plan.source.account) arcGas += charged;
    return { kind, network, payer, amount: fee.amount };
  });

  const scale = plan.source.network === 'arc' ? 10n ** 12n : 1n;
  const debit = rejected ? 0n : amount(plan.debit);
  insist(source.before - source.after === debit * scale + arcGas && source.after >= amount(plan.floor) * scale,
    'Source debit, fees and reserve floor do not reconcile.');
  return { operation: plan.operation, leg: plan.direction, dispatch, lane: plan.lane, status: delivered ? 'credited' :
    rejected ? 'not-applied' : 'held', reason: packet.state, sourceDebit: debit.toString(),
    spendableCredit: delivered ? plan.credit : '0', fees, coordinates };
}
