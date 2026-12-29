import { routes } from '@bagle/treasury';

const { forward, sharedUnit, target } = routes.cctp;
const STELLAR_PER_CANONICAL_UNIT = BigInt(target.unit) / BigInt(sharedUnit);
const BURN_FIELDS = ['method', 'destinationDomain', 'burnToken', 'mintRecipient', 'destinationCaller',
  'hookData', 'minFinalityThreshold', 'maxFee', 'amount'];

function requireThat(condition, message) {
  if (!condition) throw new Error(message);
}

function reviewedSnapshot({ snapshot, burn, standardFee }) {
  requireThat(snapshot.lane === 'cctp' && snapshot.direction === 'forward' && snapshot.purpose === 'reserve',
    'CCTP preflight requires the forward Arc to Stellar reserve fixture.');
  requireThat(burn && Object.keys(burn).length === BURN_FIELDS.length && BURN_FIELDS.every(field => Object.hasOwn(burn, field)),
    'Exact CCTP burn arguments required.');
  requireThat(burn.method === 'depositForBurnWithHook', 'CCTP burn must use depositForBurnWithHook.');
  requireThat(burn.destinationDomain === forward.targetDomain, 'CCTP destination domain must be Stellar.');
  requireThat(burn.burnToken === `0x${forward.burnToken.slice(24)}`, 'CCTP burn token does not match the Arc fixture.');
  requireThat(burn.mintRecipient === `0x${forward.mintRecipient}`, 'CCTP mintRecipient must be the forwarder.');
  requireThat(burn.destinationCaller === `0x${forward.destinationCaller}`, 'CCTP destinationCaller must be the forwarder.');
  requireThat(burn.hookData === `0x${forward.hook}`, 'CCTP recipient hook must encode the exact approved Stellar account.');
  requireThat(burn.minFinalityThreshold === forward.standardFinality, 'CCTP requires Standard finality.');
  requireThat(burn.maxFee === '0' && standardFee === '0', 'CCTP protocol fee must be zero.');

  const available = snapshot.targetAvailable;
  requireThat(typeof available === 'string' && /^(0|[1-9][0-9]{0,35})$/.test(available),
    'CCTP reserve balance must use exact Stellar subunits.');
  const shortfall = 2n * BigInt(target.unit) - BigInt(available);
  // A Stellar remainder cannot appear in the six-decimal CCTP amount; never round it away.
  requireThat(shortfall <= 0n || shortfall % STELLAR_PER_CANONICAL_UNIT === 0n,
    'Stellar shortfall is not representable in CCTP six-decimal units.');
  requireThat(burn.amount === sharedUnit, 'CCTP burn amount must match the approved one-unit principal.');

  return snapshot;
}

/** Review decoded unsigned burn arguments before publishing an offline reserve observation.
 * The public operator still validates the snapshot, grants, reservations, and settlement.
 * These are synthetic identities: this function does not check deployed state or authorize a transaction.
 */
export function observeCctpReserve(treasury, observer, input) {
  let snapshot;
  try {
    snapshot = reviewedSnapshot(input);
  } catch (error) {
    treasury.refuseLane(observer, 'cctp', input?.snapshot?.at);
    throw error;
  }
  return treasury.observe(observer, snapshot, 'cctp');
}
