import { Address, Asset, Networks, StrKey, encodeMuxedContractAddress, xdr } from '@stellar/stellar-sdk';
import { decodeTransfers, validateObservation } from './xdr.mjs';

export const ROUTE_VERSION = 'bagle/sponsor-routes/v2';
export const TESTNET = Networks.TESTNET;
export const XLM_SAC = Asset.native().contractId(TESTNET);
export const isAccount = value => typeof value === 'string' && StrKey.isValidEd25519PublicKey(value);
export const isContract = value => typeof value === 'string' && StrKey.isValidContract(value);
export const wAddress = encodeMuxedContractAddress;
export const isHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
export const ledgerNumber = value => uint(value, 31) && value !== '0';

export function uint(value, bits) {
  return typeof value === 'string' && value.length <= Math.ceil(bits * Math.LOG10E * Math.LN2) &&
    /^(0|[1-9][0-9]*)$/.test(value) && BigInt(value) < (1n << BigInt(bits));
}

function requireEvidence(condition, message) {
  if (!condition) throw new Error(`Route evidence: ${message}`);
}

function chainFor(pins, capture) {
  const { version, chain } = capture;
  requireEvidence(version === ROUTE_VERSION && chain?.networkPassphrase === TESTNET && chain.xlmSac === XLM_SAC &&
    chain.receivingContract === pins.receivingContract && chain.resetAnchor?.ledger === pins.resetAnchor.ledger &&
    chain.resetAnchor.ledgerHash === pins.resetAnchor.ledgerHash && ledgerNumber(chain.evidenceLedger) &&
    isHash(chain.evidenceLedgerHash) && BigInt(chain.evidenceLedger) >= BigInt(pins.resetAnchor.ledger) &&
    (chain.evidenceLedger !== pins.resetAnchor.ledger || chain.evidenceLedgerHash === pins.resetAnchor.ledgerHash),
  'wrong version, chain or reset epoch');
  return chain;
}

/** Check operator-pinned XDR evidence, not ledger inclusion. No RPC, transaction building or signing. */
export function readRouteDeposit(pins, capture) {
  const chain = chainFor(pins, capture);
  const [transfer] = decodeTransfers(chain, capture.transaction, capture.coordinates, { directDeposit: true });
  return transfer;
}

/** The on-chain release route selects a treasury, not a sponsor's deposit reference. */
export function readRouteRelease(pins, capture, { releaseId, treasury, treasuryRouteId, amountStroops }) {
  chainFor(pins, capture);
  // The pinned reader constructs unused channel keys and delay even for its release stage.
  return validateObservation({ ...pins, networkPassphrase: TESTNET, xlmSac: XLM_SAC, releaseId,
    instance: pins.receivingContract, refundDelay: '0', treasury, routeId: treasuryRouteId,
    capStroops: amountStroops }, 'release', capture).transfer;
}

function canonical(type, text) {
  const result = type.fromXDR(text, 'base64');
  requireEvidence(result.toXDR('base64') === text, 'noncanonical snapshot XDR');
  return result;
}

function poolKey(contract) {
  return new xdr.LedgerKeyContractData({ contract: Address.fromString(XLM_SAC).toScAddress(),
    key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Balance'), Address.fromString(contract).toScVal()]),
    durability: xdr.ContractDataDurability.persistent });
}

function poolBalance(data, key) {
  requireEvidence(data.type === 'contractData' &&
    new xdr.LedgerKeyContractData(data.value).toXDR('base64') === key.toXDR('base64') &&
    data.value.val.type === 'scvMap', 'wrong pool entry');
  const fields = new Map();
  for (const { key, val } of data.value.val.value) {
    requireEvidence(key.type === 'scvSymbol' && !fields.has(key.value), 'invalid pool balance fields');
    fields.set(key.value, val);
  }
  const amount = fields.get('amount');
  requireEvidence(fields.size === 3 && amount?.type === 'scvI128' && amount.value.hi >= 0n &&
    fields.get('authorized')?.type === 'scvBool' && fields.get('authorized').value === true &&
    fields.get('clawback')?.type === 'scvBool' && fields.get('clawback').value === false, 'invalid pool balance');
  return (amount.value.hi << 64n) | amount.value.lo;
}

function treasuryKey(treasury) {
  return new xdr.LedgerKeyAccount({ accountId: Address.fromString(treasury).toScAddress().value });
}

/** Decode a single ledger cut of the pooled SAC balance and each recipient's classic XLM balance. */
export function readRouteBalances(pins, capture, treasuries, { openingKeys } = {}) {
  const chain = chainFor(pins, capture);
  const pool = poolKey(pins.receivingContract);
  const poolKeyXdr = xdr.LedgerKey.contractData(pool).toXDR('base64');
  const expected = new Map([[poolKeyXdr, null]]);
  for (const treasury of treasuries) expected.set(xdr.LedgerKey.account(treasuryKey(treasury)).toXDR('base64'), treasury);
  // A newly deployed receiver need not have a SAC balance entry yet. This exception
  // applies only to a reviewed opening read with the exact requested keys.
  const openingRead = openingKeys !== undefined;
  if (openingRead) {
    requireEvidence(Array.isArray(openingKeys) && openingKeys.length === expected.size &&
      new Set(openingKeys).size === expected.size && openingKeys.every(key => expected.has(key)), 'unexpected opening query keys');
  }
  requireEvidence(Array.isArray(capture.entries) && (capture.entries.length === expected.size ||
    (openingRead && capture.entries.length === expected.size - 1)), 'incomplete balance snapshot');
  let pooledStroops;
  const balances = new Map();
  for (const { keyXdr, entryXdr, lastModifiedLedger } of capture.entries) {
    requireEvidence(expected.has(keyXdr) && ledgerNumber(lastModifiedLedger) &&
      BigInt(lastModifiedLedger) <= BigInt(chain.evidenceLedger), 'unexpected balance key or modification ledger');
    const treasury = expected.get(keyXdr);
    expected.delete(keyXdr);
    const data = canonical(xdr.LedgerEntryData, entryXdr);
    if (treasury === null) pooledStroops = poolBalance(data, pool);
    else {
      requireEvidence(data.type === 'account' && data.value.balance >= 0n &&
        xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: data.value.accountId })).toXDR('base64') === keyXdr,
      'wrong recipient treasury entry');
      balances.set(treasury, data.value.balance);
    }
  }
  requireEvidence(expected.size === 0 || (openingRead && expected.size === 1 && expected.has(poolKeyXdr)),
    'missing treasury balance');
  return { ledger: chain.evidenceLedger, pool: pooledStroops ?? 0n, treasuries: balances };
}
