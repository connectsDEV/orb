import { routes } from '@bagle/treasury';
import { digest } from '../policy.mjs';

const { forward, sharedUnit, target } = routes.cctp;
const STELLAR_PER_CANONICAL_UNIT = BigInt(target.unit) / BigInt(sharedUnit);
const BURN_FIELDS = ['method', 'destinationDomain', 'burnToken', 'mintRecipient', 'destinationCaller',
  'hookData', 'minFinalityThreshold', 'maxFee', 'amount'];

function requireThat(condition, message) {
  if (!condition) throw new Error(message);
}

function stellarUnits(decimal) {
  requireThat(typeof decimal === 'string' && /^(0|[1-9]\d{0,11})\.\d{7}$/.test(decimal),
    'CCTP trustline requires an exact seven-decimal amount.');
  const units = BigInt(decimal.replace('.', ''));
  requireThat(units <= 9223372036854775807n, 'CCTP trustline amount exceeds Stellar range.');
  return units;
}

function checkDestination(destination, snapshot, shortfall) {
  const account = destination?.account;
  requireThat(destination?.epoch === target.epoch && destination.at === snapshot.at &&
    account?.account_id === target.account && account.id === target.account && Array.isArray(account.balances),
    'CCTP requires a current account observation for the intended recipient and network.');
  const lines = account.balances.filter(line => line?.asset_code === 'USDC' && line.asset_issuer === target.asset);
  const [line] = lines;
  requireThat(lines.length === 1 && line.asset_type === 'credit_alphanum4' && line.is_authorized === true,
    'CCTP requires one authorized USDC trustline.');
  const balance = stellarUnits(line.balance);
  const buying = stellarUnits(line.buying_liabilities);
  const selling = stellarUnits(line.selling_liabilities);
  const limit = stellarUnits(line.limit);
  requireThat(balance - selling === BigInt(snapshot.targetAvailable), 'CCTP spendable reserve differs from destination.');
  requireThat(balance + buying + (shortfall > 0n ? BigInt(target.unit) : 0n) <= limit,
    'CCTP destination has insufficient trustline capacity.');
  return digest(line.balance, line.buying_liabilities, line.selling_liabilities, line.limit);
}

function checkFee(quote, at) {
  requireThat(quote?.at === at && quote.sourceDomain === forward.sourceDomain &&
    quote.destinationDomain === forward.targetDomain && Array.isArray(quote.rows),
    'CCTP fee observation is stale or for another route.');
  const thresholds = new Set();
  for (const row of quote.rows) {
    requireThat(row && Object.keys(row).length === 2 && [1000, forward.standardFinality].includes(row.finalityThreshold) &&
      !thresholds.has(row.finalityThreshold) && Number.isFinite(row.minimumFee) && row.minimumFee >= 0,
      'CCTP requires unambiguous protocol fee rows without forwarding extras.');
    thresholds.add(row.finalityThreshold);
    if (row.finalityThreshold === forward.standardFinality) {
      requireThat(row.minimumFee === 0, 'CCTP protocol fee must be zero.');
    }
  }
  requireThat(thresholds.has(forward.standardFinality), 'CCTP Standard protocol fee missing.');
}

function reviewedSnapshot({ snapshot, burn, quote, destination }) {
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
  requireThat(burn.maxFee === '0', 'CCTP protocol fee must be zero.');
  checkFee(quote, snapshot.at);

  const available = snapshot.targetAvailable;
  requireThat(typeof available === 'string' && /^(0|[1-9][0-9]{0,35})$/.test(available),
    'CCTP reserve balance must use exact Stellar subunits.');
  const shortfall = 2n * BigInt(target.unit) - BigInt(available);
  // A Stellar remainder cannot appear in the six-decimal CCTP amount; never round it away.
  requireThat(shortfall <= 0n || shortfall % STELLAR_PER_CANONICAL_UNIT === 0n,
    'Stellar shortfall is not representable in CCTP six-decimal units.');
  requireThat(burn.amount === sharedUnit, 'CCTP burn amount must match the approved one-unit principal.');
  return { ...snapshot, trustlineDigest: checkDestination(destination, snapshot, shortfall) };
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
