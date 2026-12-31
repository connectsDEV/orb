import { createHash } from 'node:crypto';

export const PROJECT = 'reserve-test';
export const ARTIFACT = 'bagle/treasury/offline-v1';
export const EXERCISE = 'sponsor-treasury';
export const DAY = 86_400_000;
export const FRESH = 60_000;
export const GRANT_WINDOW = 900_000;
export const BATCH = Object.freeze({ stellar: '12000000', arc: '40000000000000000', sepolia: '8000000000000000' });
const STELLAR = 'stellar';
const ARC = 'arc';
const SEPOLIA = 'sepolia';
const G_TARGET = `G${'T'.repeat(55)}`;
const FORWARDER = 'f1'.repeat(32);
const MESSENGER = 'f2'.repeat(32);
const BURN_TOKEN = `${'00'.repeat(12)}${'a2'.repeat(20)}`;
const BURN_SENDER = `${'00'.repeat(12)}${'a1'.repeat(20)}`;
const CCTP_HOOK = `${'00'.repeat(28)}00000038${Buffer.from(G_TARGET).toString('hex')}`;

export function insist(condition, message) {
  if (!condition) throw new Error(message);
}

export const digest = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
export const id = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,127}$/.test(value);
export const time = value => Number.isSafeInteger(value) && value >= 0;
export const keys = (value, names) => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));
export function same(value, expected) {
  if (expected === null || typeof expected !== 'object') return value === expected;
  return keys(value, Object.keys(expected)) && Object.keys(expected).every(key => same(value[key], expected[key]));
}
export function amount(value) {
  insist(typeof value === 'string' && /^(0|[1-9][0-9]{0,35})$/.test(value), 'Use exact nonnegative subunits.');
  return BigInt(value);
}

function endpoint(network, account, asset, unit) {
  return Object.freeze({ network, epoch: `fixture-${network}-1`, account, asset, unit });
}
function fee(kind, network, cap) {
  return Object.freeze({ kind, network, cap });
}
function route(id, sharedUnit, source, target, fees, forward, reverse) {
  return Object.freeze({ id, sharedUnit, source, target, fees: Object.freeze(fees),
    forward: Object.freeze(forward), reverse: Object.freeze(reverse) });
}

export const routes = Object.freeze({
  cctp: route('cctp', '1000000',
    endpoint(ARC, `0x${'a1'.repeat(20)}`, 'fixture-arc-native-usdc', '1000000'),
    endpoint(STELLAR, G_TARGET, 'fixture-stellar-native-usdc', '10000000'),
    [fee('arc-approval', ARC, '10000000000000000'), fee('arc-execution', ARC, '10000000000000000'),
      fee('stellar-approval', STELLAR, '1000000'), fee('stellar-execution', STELLAR, '1000000')],
    { version: 'CCTP-V2', sourceDomain: 26, targetDomain: 27, standardFinality: 2000,
      sender: 'f3'.repeat(32), messenger: MESSENGER, burnToken: BURN_TOKEN, messageSender: BURN_SENDER,
      mintRecipient: FORWARDER, destinationCaller: FORWARDER, hook: CCTP_HOOK, protocolFee: '0' },
    { version: 'CCTP-V2', sourceDomain: 27, targetDomain: 26, standardFinality: 2000,
      mintRecipient: BURN_SENDER, hook: '', protocolFee: '0' }),
  oft: route('oft', '1000000',
    endpoint(STELLAR, 'fixture-oft-sponsor', 'fixture-stellar-oft-sac', '10000000'),
    endpoint(SEPOLIA, 'fixture-oft-treasury', 'fixture-sepolia-oft-erc20', '1000000000000000000'),
    [fee('stellar-messaging', STELLAR, '1000000'), fee('stellar-execution', STELLAR, '1000000'),
      fee('sepolia-messaging', SEPOLIA, '1000000000000000'), fee('sepolia-execution', SEPOLIA, '1000000000000000')],
    { version: 'OFT-V2', sourceEid: 40600, targetEid: 40161, sourcePeer: 'fixture-stellar-oft',
      targetPeer: 'fixture-sepolia-oft', security: 'fixture-mutual-oft-path-1', sharedDecimals: 6,
      recipientEncoding: 'padded-evm', refund: 'fixture-oft-sponsor', compose: false, tokenFee: '0', zro: '0' },
    { version: 'OFT-V2', sourceEid: 40161, targetEid: 40600, sourcePeer: 'fixture-sepolia-oft',
      targetPeer: 'fixture-stellar-oft', security: 'fixture-mutual-oft-path-1', sharedDecimals: 6,
      recipientEncoding: 'stellar-payload', refund: 'fixture-oft-treasury', compose: false, tokenFee: '0', zro: '0' }),
  its: route('its', '10000000',
    endpoint(STELLAR, 'fixture-its-sponsor', 'fixture-stellar-its-token', '10000000'),
    endpoint(SEPOLIA, 'fixture-its-treasury', 'fixture-sepolia-its-token', '10000000'),
    [fee('stellar-relay', STELLAR, '1000000'), fee('stellar-execution', STELLAR, '1000000'),
      fee('sepolia-relay', SEPOLIA, '1000000000000000'), fee('sepolia-execution', SEPOLIA, '1000000000000000')],
    { version: 'ITS', sourceChain: 'fixture-stellar', targetChain: 'fixture-sepolia', sourceId: 'fixture-its-id',
      targetId: 'fixture-its-id', sourceManager: 'fixture-stellar-its-manager', targetManager: 'fixture-sepolia-its-manager',
      managerMode: 'burn-mint', recipientEncoding: 'evm20', express: false, tokenFee: '0' },
    { version: 'ITS', sourceChain: 'fixture-sepolia', targetChain: 'fixture-stellar', sourceId: 'fixture-its-id',
      targetId: 'fixture-its-id', sourceManager: 'fixture-sepolia-its-manager', targetManager: 'fixture-stellar-its-manager',
      managerMode: 'burn-mint', recipientEncoding: 'stellar-strkey', express: false, tokenFee: '0' }),
});

export function laneFor(name) {
  insist(typeof name === 'string' && Object.hasOwn(routes, name), 'Unapproved treasury route.');
  return routes[name];
}

export function feeLimits(lane, direction) {
  const source = direction === 'forward' ? lane.source : lane.target;
  const target = direction === 'forward' ? lane.target : lane.source;
  return lane.fees.filter(({ kind, network }) => network === source.network || kind === `${target.network}-execution`)
    .map(limit => ({ ...limit, payer: source.network === ARC && limit.network === ARC ? source.account :
      `fixture-${lane.id}-${limit.network}-fee-purse` }));
}

export function readSnapshot(value, now) {
  const hasTrustline = value?.lane === 'cctp' && value.direction === 'forward' && value.purpose === 'reserve' &&
    typeof value.trustlineDigest === 'string' && /^[0-9a-f]{64}$/.test(value.trustlineDigest);
  insist(keys(value, ['project', 'obligation', 'lane', 'direction', 'purpose', 'at', 'dueAt', 'source', 'target',
    'route', 'ready', 'sourceAvailable', 'targetAvailable', 'uncovered', 'fees', 'feeBalances',
    ...(hasTrustline ? ['trustlineDigest'] : [])]) &&
    value.project === PROJECT && id(value.obligation) && ['forward', 'reverse'].includes(value.direction) &&
    (value.direction === 'reverse' ? value.purpose === 'return' : ['reserve', 'verified-obligation', 'rebalance'].includes(value.purpose)) &&
    time(value.at) && time(value.dueAt) && value.at <= now && now - value.at <= FRESH && now < value.dueAt &&
    typeof value.ready === 'boolean', 'Fresh structured treasury evidence required.');
  const lane = laneFor(value.lane);
  const forward = value.direction === 'forward';
  const source = forward ? lane.source : lane.target;
  const target = forward ? lane.target : lane.source;
  insist(same(value.source, source) && same(value.target, target) && same(value.route, lane[value.direction]),
    'Source, recipient, asset, route or epoch is not approved.');
  const limits = feeLimits(lane, value.direction);
  insist(keys(value.fees, limits.map(x => x.kind)), 'Exact fee actions required.');
  const fees = limits.map(({ kind, network, payer, cap }) => {
    const max = value.fees[kind];
    insist(amount(max) <= amount(cap), 'Per-action fee cap exceeded.');
    return { kind, network, payer, max };
  });
  const feePurses = [...new Set(fees.filter(fee => fee.payer !== source.account).map(fee => fee.payer))];
  insist(keys(value.feeBalances, feePurses), 'Independent fee balances required.');
  for (const purse of feePurses) amount(value.feeBalances[purse]);
  const sourceAvailable = amount(value.sourceAvailable);
  const targetAvailable = amount(value.targetAvailable);
  const uncovered = amount(value.uncovered);
  insist(value.purpose === 'verified-obligation' ? uncovered === amount(target.unit) : uncovered === 0n,
    'Only one independently uncovered unit may increase the required reserve.');
  return { lane, source, target, sourceAvailable, targetAvailable, uncovered, fees };
}

export function proposalFor(snapshot, now) {
  const { lane, source, target, sourceAvailable, targetAvailable, uncovered, fees } = readSnapshot(snapshot, now);
  const abstain = reason => ({ status: 'abstain', reason });
  if (!snapshot.ready) return abstain('route-not-ready');
  const targetUnit = amount(target.unit);
  const shortage = 2n * targetUnit + uncovered - targetAvailable;
  if (shortage <= 0n) return abstain('reserve-covered');
  if (shortage !== targetUnit) return abstain('not-an-exact-one-unit-shortfall');
  const arcGas = fees.filter(fee => fee.payer === source.account).reduce((sum, fee) => sum + amount(fee.max), 0n);
  const floor = 2n * amount(source.unit);
  // Arc's asset is six-decimal USDC; native gas uses the same balance at 18 decimals.
  const nativeScale = source.network === ARC ? 10n ** 12n : 1n;
  if (sourceAvailable * nativeScale - amount(source.unit) * nativeScale - arcGas < floor * nativeScale) {
    return abstain('source-floor-after-fees');
  }
  for (const [purse, balance] of Object.entries(snapshot.feeBalances)) {
    const required = fees.filter(fee => fee.payer === purse).reduce((sum, fee) => sum + amount(fee.max), 0n);
    if (amount(balance) < required) return abstain('fee-purse-shortfall');
  }
  const feeOf = kind => amount(snapshot.fees[kind]);
  if (feeOf(`${source.network}-execution`) === 0n || feeOf(`${target.network}-execution`) === 0n ||
      (lane.id === 'its' && feeOf(`${source.network}-relay`) === 0n) ||
      (lane.id === 'oft' && feeOf(`${source.network}-messaging`) === 0n)) return abstain('missing-execution-fees');
  return { status: 'proposed', lane: lane.id, direction: snapshot.direction, purpose: snapshot.purpose,
    source, target, route: lane[snapshot.direction], canonical: lane.sharedUnit, debit: source.unit,
    credit: target.unit, floor: floor.toString(), fees, dueAt: snapshot.dueAt };
}
