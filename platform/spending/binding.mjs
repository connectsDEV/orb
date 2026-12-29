import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';

// Use the approved, separately locked Stellar SDK; this package cannot install another copy.
const { Address, StrKey, buildAuthorizationEntryPreimage, hash, nativeToScVal, xdr } =
  createRequire(new URL('../../tools/stellar/package.json', import.meta.url))('@stellar/stellar-sdk');
export { Address, hash, nativeToScVal, xdr };

export const SOURCE = 'synthetic-offline-unaudited';
export const DAY = 86_400;
export const MAX_DAILY_TRANSFERS = 64;
const passphrase = 'Bagle spending policy offline fixture v1';
export const OFFLINE_NETWORK_ID = Buffer.from(hash(passphrase)).toString('hex');
const policyKeys = ['source', 'projectId', 'buildId', 'networkId', 'account', 'asset', 'merchant',
  'administratorAccount', 'coApproverAccount', 'policySignerAccount', 'transactionSource', 'feePayerAccount',
  'maximumTotal', 'maximumDaily', 'perResourceFee', 'perInclusionFee', 'totalFees', 'expiresAt', 'expiresLedger',
  'total', 'daily'];
const invocationKeys = ['contract', 'function', 'from', 'to', 'amount', 'children'];
const intentKeys = ['scope', 'networkId', 'revision', 'obligation', 'nonce', 'invocation', 'transactionSource',
  'feePayerAccount', 'resourceFee', 'inclusionFee', 'expiresAt', 'expiresLedger'];
const identifier = value => typeof value === 'string' && /^[a-zA-Z0-9_.:-]{1,128}$/.test(value);
export const isDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
export const time = value => Number.isSafeInteger(value) && value >= 0;
export const ledger = value => Number.isInteger(value) && value >= 0 && value <= 0xffff_ffff;
const amount = value => typeof value === 'string' && /^(0|[1-9][0-9]{0,38})$/.test(value) && BigInt(value) < (1n << 127n);
const positive = value => amount(value) && value !== '0';
const i64 = value => amount(value) && BigInt(value) < (1n << 63n);
const gAddress = value => typeof value === 'string' && StrKey.isValidEd25519PublicKey(value);
const cAddress = value => typeof value === 'string' && StrKey.isValidContract(value);
const address = value => gAddress(value) || cAddress(value);
export const exact = (value, keys) => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const select = (value, keys) => Object.fromEntries(keys.map(key => [key, value[key]]));
export const digest = (domain, value) => createHash('sha256').update(JSON.stringify([domain, value])).digest('hex');
export const requireCondition = (condition, denial) => { if (!condition) throw new Error(denial); };

export function checkedPolicy(value) {
  const keys = value && Object.hasOwn(value, 'hybridPublicKey') ? [...policyKeys, 'hybridPublicKey'] : policyKeys;
  requireCondition(exact(value, keys) && value.source === SOURCE && value.networkId === OFFLINE_NETWORK_ID &&
    identifier(value.projectId) && identifier(value.buildId) && cAddress(value.account) && cAddress(value.asset) &&
    address(value.merchant) && address(value.administratorAccount) && address(value.coApproverAccount) && address(value.policySignerAccount) &&
    gAddress(value.transactionSource) && gAddress(value.feePayerAccount) && new Set([value.account,
      value.administratorAccount, value.coApproverAccount, value.policySignerAccount, value.transactionSource, value.feePayerAccount]).size === 6 &&
    new Set([value.account, value.asset, value.merchant]).size === 3 && positive(value.total) && positive(value.daily) &&
    positive(value.maximumTotal) && positive(value.maximumDaily) && BigInt(value.daily) <= BigInt(value.total) &&
    BigInt(value.total) <= BigInt(value.maximumTotal) && BigInt(value.daily) <= BigInt(value.maximumDaily) &&
    BigInt(value.maximumDaily) <= BigInt(value.maximumTotal) && i64(value.perResourceFee) && i64(value.perInclusionFee) &&
    positive(value.totalFees) && time(value.expiresAt) && ledger(value.expiresLedger), 'Invalid offline policy.');
  return select(value, keys);
}

export function scopeDigest(registry, policy) {
  return digest('bagle/spending/scope/v1', [registry, select(policy, policyKeys.slice(0, policyKeys.indexOf('total')))]);
}

export function obligationDigest(policy, obligation) {
  return digest('bagle/spending/obligation/v1', [policy.projectId, policy.buildId, obligation]);
}

export function intentFor(policy, scope, value) {
  requireCondition(exact(value, intentKeys) && value.scope === scope && value.networkId === policy.networkId &&
    value.transactionSource === policy.transactionSource && value.feePayerAccount === policy.feePayerAccount &&
    ledger(value.revision) && value.revision > 0 && identifier(value.obligation) &&
    i64(value.nonce) && value.nonce !== '0', 'Wrong spending scope or principal.');
  const call = value.invocation;
  requireCondition(exact(call, invocationKeys) && call.function === 'transfer' && call.contract === policy.asset &&
    call.from === policy.account && call.to === policy.merchant && positive(call.amount) &&
    Array.isArray(call.children) && call.children.length === 0, 'Invocation is not the approved direct asset transfer.');
  requireCondition(i64(value.resourceFee) && i64(value.inclusionFee) && BigInt(value.resourceFee) <= BigInt(policy.perResourceFee) &&
    BigInt(value.inclusionFee) <= BigInt(policy.perInclusionFee), 'Fee limit exceeded.');
  requireCondition(time(value.expiresAt) && value.expiresAt <= policy.expiresAt &&
    ledger(value.expiresLedger) && value.expiresLedger <= policy.expiresLedger, 'Invalid authorization expiry.');
  // Copy only scalar terms. The only supported tree is the single transfer, without children.
  return { ...select(value, intentKeys), invocation: { ...select(call, invocationKeys), children: [] } };
}

export function planFor(policy, binding, intent) {
  const { from, to, amount: transferAmount, contract } = intent.invocation;
  const rootInvocation = new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(new xdr.InvokeContractArgs({
      contractAddress: new Address(contract).toScAddress(), functionName: 'transfer',
      args: [new Address(from).toScVal(), new Address(to).toScVal(), nativeToScVal(BigInt(transferAmount), { type: 'i128' })],
    })),
    subInvocations: [],
  });
  const addressCredentials = new xdr.SorobanAddressCredentials({
    address: new Address(policy.account).toScAddress(), nonce: xdr.Int64(BigInt(intent.nonce)),
    signatureExpirationLedger: intent.expiresLedger,
    // Public relay selector, not a cryptographic signature or a Stellar transaction signature.
    signature: nativeToScVal(BigInt(intent.nonce), { type: 'u64' }),
  });
  const entry = new xdr.SorobanAuthorizationEntry({ rootInvocation,
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddressV2(addressCredentials) });
  const payload = hash(buildAuthorizationEntryPreimage(entry, intent.expiresLedger, passphrase).toXdr());
  return {
    source: SOURCE, binding, intent, authorizationXdr: entry.toXdr('base64'),
    permit: { scope: intent.scope, obligation: obligationDigest(policy, intent.obligation),
      payload: Buffer.from(payload).toString('hex'), revision: intent.revision, nonce: intent.nonce, amount: transferAmount,
      expiresAt: intent.expiresAt, expiresLedger: intent.expiresLedger },
    passkey: 'fixture-consent-only', policyAuthorization: 'fixture-only', feePayment: 'not-performed',
    transactionSigning: 'not-performed', dispatch: 'not-performed',
  };
}

export const validLimits = (total, daily) => positive(total) && positive(daily) && BigInt(daily) <= BigInt(total);

export function proposedLimits(value) {
  requireCondition(exact(value, ['total', 'daily', 'expiresAt']) && validLimits(value.total, value.daily) &&
    time(value.expiresAt), 'Invalid budget proposal.');
  return select(value, ['total', 'daily', 'expiresAt']);
}
