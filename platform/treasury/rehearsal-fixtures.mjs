import { createHash } from 'node:crypto';
import { openTreasury, PROJECT, routes, treasuryRoles } from './index.mjs';

const quotes = {
  cctp: { 'arc-approval': '5000000000000000', 'arc-execution': '9000000000000000', 'stellar-execution': '1000000' },
  oft: { 'stellar-messaging': '1000000', 'stellar-execution': '1000000', 'sepolia-execution': '1000000000000000' },
  its: { 'stellar-relay': '1000000', 'stellar-execution': '1000000', 'sepolia-execution': '1000000000000000' },
};
const reverseOft = { 'sepolia-messaging': '1000000000000000', 'sepolia-execution': '1000000000000000', 'stellar-execution': '1000000' };
const observedFees = {
  'arc-approval': '4000000000000000', 'arc-execution': '8000000000000000',
  'stellar-messaging': '200000', 'stellar-execution': '300000', 'stellar-relay': '200000',
  'sepolia-messaging': '400000000000000', 'sepolia-execution': '500000000000000',
};
const units = (unit, count) => (BigInt(unit) * count).toString();
const purse = (lane, network) => `fixture-${lane}-${network}-fee-purse`;

export function journalFixture(path) {
  const roles = Object.fromEntries(treasuryRoles.map(role => [role, Object.freeze({})]));
  const fixture = { now: 1_000_000, path, roles, host: undefined, open, close() { fixture.host?.close(); } };
  function open() {
    fixture.close();
    fixture.host = openTreasury({ path, principals: roles, clock: () => fixture.now });
  }
  open();
  return fixture;
}

export function snapshot(lane, obligation, at, changes = {}) {
  const direction = changes.direction ?? 'forward';
  const rail = routes[lane];
  const [source, target] = direction === 'forward' ? [rail.source, rail.target] : [rail.target, rail.source];
  return { project: PROJECT, obligation, at, dueAt: at + 300_000, lane, direction,
    purpose: direction === 'forward' ? 'reserve' : 'return', source, target, route: rail[direction], ready: true,
    sourceAvailable: source.network === 'arc' ? '3030000' : units(source.unit, 3n),
    targetAvailable: target.unit, uncovered: '0', fees: { ...(direction === 'reverse' ? reverseOft : quotes[lane]) },
    feeBalances: { [purse(lane, target.network)]: '4000000000000000',
      ...(source.network === 'arc' ? {} : { [purse(lane, source.network)]: '4000000000000000' }) },
    ...changes };
}

export function consentRoles({ lane, source, target }) {
  return [`${lane}:sponsor`, `${lane}:recipient`, `${source.network}:asset-signer`,
    `${source.network}:fee-signer`, `${target.network}:fee-signer`];
}

export function cctpObservations(snapshot) {
  const { target, forward } = routes.cctp;
  const balance = snapshot.targetAvailable.padStart(8, '0');
  return {
    snapshot, burn: cctpBurn(),
    quote: { at: snapshot.at, sourceDomain: forward.sourceDomain, destinationDomain: forward.targetDomain,
      rows: [{ finalityThreshold: 1000, minimumFee: 1 }, { finalityThreshold: 2000, minimumFee: 0 }] },
    destination: { epoch: target.epoch, at: snapshot.at, account: {
      id: target.account, account_id: target.account, balances: [{
        asset_code: 'USDC', asset_issuer: target.asset, asset_type: 'credit_alphanum4', is_authorized: true,
        balance: `${balance.slice(0, -7)}.${balance.slice(-7)}`, limit: '2.0000000',
        buying_liabilities: '0.0000000', selling_liabilities: '0.0000000',
      }],
    } },
  };
}

function cctpBurn() {
  const { forward, sharedUnit } = routes.cctp;
  return { method: 'depositForBurnWithHook', destinationDomain: forward.targetDomain,
    burnToken: `0x${forward.burnToken.slice(24)}`, mintRecipient: `0x${forward.mintRecipient}`,
    destinationCaller: `0x${forward.destinationCaller}`, hookData: `0x${forward.hook}`,
    minFinalityThreshold: forward.standardFinality, maxFee: '0', amount: sharedUnit };
}

export function oftQuote({ at, source, direction, fees }, pair) {
  return { at, pair, canSend: true, quote: { amountLd: source.unit, minAmountLd: source.unit,
    sentLd: source.unit, receivedLd: source.unit, tokenFeeLd: '0', zroFee: '0',
    nativeFee: fees[`${source.network}-messaging`], compose: false,
    recipient: direction === 'forward' ? `${'00'.repeat(12)}${'61'.repeat(20)}` : '60'.repeat(32) } };
}

function cctpWire(message) {
  const bytes = Buffer.alloc(464);
  bytes.writeUInt32BE(1, 0);
  bytes.writeUInt32BE(26, 4);
  bytes.writeUInt32BE(27, 8);
  bytes.write(message, 12, 'hex');
  bytes.fill(0xf3, 44, 76);
  bytes.fill(0xf2, 76, 108);
  bytes.fill(0xf1, 108, 140);
  bytes.writeUInt32BE(2000, 140);
  bytes.writeUInt32BE(2000, 144);
  bytes.writeUInt32BE(1, 148);
  bytes.fill(0xa2, 164, 184);
  bytes.fill(0xf1, 184, 216);
  bytes.writeUInt32BE(1_000_000, 244);
  bytes.fill(0xa1, 260, 280);
  bytes.writeUInt32BE(56, 404);
  bytes.write(`G${'T'.repeat(55)}`, 408, 'ascii');
  return bytes.toString('hex');
}

// Only correlation coordinates come from the dispatch. These balances and charges are controlled
// fixture readings, not reconstructed from planned effects or represented as network receipts.
export function receipts({ lane, direction, operation, purpose }, envelope, observedAt, state) {
  const { dispatch, sourceTx, destinationTx, message } = envelope;
  const rail = routes[lane];
  const [source, target] = direction === 'forward' ? [rail.source, rail.target] : [rail.target, rail.source];
  const delivered = state === 'delivered';
  const attempted = delivered || state === 'destination-failed';
  const initialTarget = purpose === 'verified-obligation' ? 2n : 1n;
  const ledger = ({ account, asset, network, epoch }, transaction, before, after, spendable) =>
    ({ account, asset, network, epoch, operation, transaction, message, final: true, before, after, spendable });
  const sourceDebit = source.network === 'arc'
    ? ledger(source, sourceTx, '3030000000000000000', '2018000000000000000', true)
    : ledger(source, sourceTx, units(source.unit, 3n), units(source.unit, 2n), true);
  const actions = Object.keys(direction === 'reverse' ? reverseOft : quotes[lane]);
  const fees = Object.fromEntries(actions.map(kind => {
    const network = kind.split('-')[0];
    const outgoing = network === source.network;
    const transaction = kind.endsWith('-approval')
      ? createHash('sha256').update(JSON.stringify([dispatch, kind])).digest('hex') : outgoing ? sourceTx : destinationTx;
    return [kind, { network, epoch: (outgoing ? source : target).epoch, transaction, dispatch, final: true,
      payer: network === 'arc' && outgoing ? source.account : purse(lane, network),
      amount: outgoing || attempted ? observedFees[kind] : '0' }];
  }));
  return { dispatch, observedAt, source: sourceDebit, fees,
    destination: attempted ? ledger(target, destinationTx, units(target.unit, initialTarget),
      units(target.unit, initialTarget + (delivered ? 1n : 0n)), delivered) : null,
    packet: { id: message, state, sourceTransaction: sourceTx, destinationTransaction: attempted ? destinationTx : null,
      route: rail[direction], consumed: delivered, attested: lane === 'cctp' ? attempted : null,
      raw: lane === 'cctp' ? cctpWire(message) : null } };
}
