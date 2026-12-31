import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { OFFLINE_NETWORK_ID, SOURCE, spendingPolicyDigest } from '../index.mjs';

export const sdk = createRequire(new URL('../../../tools/stellar/package.json', import.meta.url))('@stellar/stellar-sdk');
const { Address, buildAuthorizationEntryPreimage, nativeToScVal, xdr } = sdk;
export const offlinePassphrase = 'Bagle spending policy offline fixture v1';
export const sha256 = value => createHash('sha256').update(value).digest('hex');
export const exact = (value, keys) => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
export function requireCondition(condition, message) {
  if (!condition) throw new Error(message);
}
export const select = (value, keys) => Object.fromEntries(keys.map(key => [key, value[key]]));
const bindingDigest = (domain, value) => sha256(JSON.stringify([domain, value]));
export const quantity = value => typeof value === 'string' && /^(0|[1-9][0-9]{0,38})$/.test(value) && BigInt(value) < 2n ** 127n;
export const fits = (value, bound) => quantity(value) && BigInt(value) <= BigInt(bound);
const expiry = (value, bound) => Number.isSafeInteger(value) && value > 0 && value <= bound;
export const limitKeys = ['maximumTotal', 'maximumDaily', 'perResourceFee', 'perInclusionFee', 'totalFees'];
const immutableKeys = ['source', 'projectId', 'buildId', 'networkId', 'account', 'asset', 'merchant',
  'administratorAccount', 'coApproverAccount', 'policySignerAccount', 'transactionSource', 'feePayerAccount',
  ...limitKeys, 'expiresAt', 'expiresLedger'];
const intentKeys = ['scope', 'networkId', 'revision', 'obligation', 'nonce', 'invocation', 'transactionSource',
  'feePayerAccount', 'resourceFee', 'inclusionFee', 'expiresAt', 'expiresLedger'];
const transferKeys = ['contract', 'function', 'from', 'to', 'amount', 'children'];

export function readBinding(bindingJson, reviewedBindingSha256) {
  const bindingSha256 = sha256(bindingJson);
  requireCondition(bindingSha256 === reviewedBindingSha256, 'Binding evidence SHA-256 differs from the independent pin.');
  try {
    const bundle = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bindingJson));
    return { bindingSha256, bundle };
  } catch (cause) {
    throw new Error('Binding evidence must be a UTF-8 JSON bundle.', { cause });
  }
}

export function checkCeilings(policy, ceilings) {
  requireCondition(exact(ceilings, limitKeys) && limitKeys.every(key => quantity(ceilings[key]) && fits(policy[key], ceilings[key])),
    'Operator spending or fee ceilings exceed the independent review.');
}

export function checkBindings(bundle, wasmSha256, ceilings) {
  requireCondition(exact(bundle, ['wasmSha256', 'registryId', 'approvedDigest', 'policy', 'plan', 'proposal']) &&
    bundle.wasmSha256 === wasmSha256, 'Binding evidence does not identify the pinned Wasm.');
  const { policy, plan, proposal } = bundle;
  requireCondition(exact(policy, [...immutableKeys, 'total', 'daily', 'hybridPublicKey']) &&
    policy.networkId === OFFLINE_NETWORK_ID && policy.source === SOURCE, 'Expected an offline hybrid operator policy.');
  requireCondition(new Set([policy.account, policy.administratorAccount, policy.coApproverAccount,
    policy.policySignerAccount, policy.transactionSource, policy.feePayerAccount]).size === 6,
  'Hybrid account, administrator, co-approver, limited signer, transaction source and fee payer must be distinct.');
  requireCondition(spendingPolicyDigest(bundle.registryId, policy) === bundle.approvedDigest,
    'Operator genesis approval does not match its registry and policy.');
  checkCeilings(policy, ceilings);

  const scope = bindingDigest('bagle/spending/hybrid-scope/v1', select(policy, immutableKeys));
  checkPlan(policy, scope, plan);
  checkBudgetProposal(policy, scope, proposal);
  return { scope, planBinding: plan.binding, budgetProposalSha256: sha256(Buffer.from(proposal.message, 'hex')) };
}

function checkPlan(policy, scope, plan) {
  requireCondition(exact(plan, ['source', 'binding', 'intent', 'authorizationXdr', 'permit', 'passkey', 'policyAuthorization',
    'feePayment', 'transactionSigning', 'dispatch']) && plan.source === SOURCE && plan.passkey === 'fixture-consent-only' &&
    plan.policyAuthorization === 'fixture-only' && plan.feePayment === 'not-performed' && plan.transactionSigning === 'not-performed' &&
    plan.dispatch === 'not-performed', 'Expected a public, unsigned #120 operator plan.');
  const { intent, permit } = plan;
  requireCondition(exact(intent, intentKeys) && intent.networkId === OFFLINE_NETWORK_ID && intent.scope === scope &&
    intent.revision === 1 && intent.transactionSource === policy.transactionSource && intent.feePayerAccount === policy.feePayerAccount &&
    typeof intent.obligation === 'string' && /^[a-zA-Z0-9_.:-]{1,128}$/.test(intent.obligation) &&
    fits(intent.nonce, (2n ** 63n) - 1n) && intent.nonce !== '0' && expiry(intent.expiresAt, policy.expiresAt) &&
    expiry(intent.expiresLedger, policy.expiresLedger), 'Plan scope, approvals, or expiry do not match the genesis policy.');
  requireCondition(fits(intent.resourceFee, policy.perResourceFee) && fits(intent.inclusionFee, policy.perInclusionFee) &&
    BigInt(intent.resourceFee) + BigInt(intent.inclusionFee) <= BigInt(policy.totalFees), 'Plan exceeds a fee ceiling.');
  const call = intent.invocation;
  requireCondition(exact(call, transferKeys) && call.function === 'transfer' && call.contract === policy.asset &&
    call.from === policy.account && call.to === policy.merchant && fits(call.amount, policy.daily) && call.amount !== '0' &&
    Array.isArray(call.children) && call.children.length === 0, 'Plan is not an in-budget direct transfer to the pinned merchant.');
  const canonicalIntent = select(intent, intentKeys);
  canonicalIntent.invocation = select(call, transferKeys);
  requireCondition(plan.binding === bindingDigest('bagle/spending/intent/v1', canonicalIntent), 'Plan intent binding differs.');

  let entry;
  try {
    entry = xdr.SorobanAuthorizationEntry.fromXdr(plan.authorizationXdr, 'base64');
  } catch (cause) {
    throw new Error('Invalid relay authorization XDR.', { cause });
  }
  const { credentials, rootInvocation } = entry;
  const relay = credentials.value;
  const invoked = rootInvocation.function.value;
  const args = [address(call.from), address(call.to), i128(call.amount)];
  requireCondition(credentials.type === 'sorobanCredentialsAddressV2' && Address.fromScAddress(relay.address).toString() === policy.account &&
    relay.nonce.toString() === intent.nonce && relay.signature.toXdr('hex') === u64(intent.nonce).toXdr('hex') &&
    relay.signatureExpirationLedger === intent.expiresLedger && rootInvocation.subInvocations.length === 0 &&
    rootInvocation.function.type === 'sorobanAuthorizedFunctionTypeContractFn' && invoked.functionName.toStringStrict() === 'transfer' &&
    Address.fromScAddress(invoked.contractAddress).toString() === policy.asset && invoked.args.length === args.length &&
    invoked.args.every((arg, index) => arg.toXdr('hex') === args[index].toXdr('hex')),
  'Relay XDR does not bind the pinned address, selector and direct transfer.');
  const payload = sha256(buildAuthorizationEntryPreimage(entry, intent.expiresLedger, offlinePassphrase).toXdr());
  const expectedPermit = { scope, obligation: bindingDigest('bagle/spending/obligation/v1',
    [policy.projectId, policy.buildId, intent.obligation]), payload, revision: 1, nonce: intent.nonce,
    amount: call.amount, expiresAt: intent.expiresAt, expiresLedger: intent.expiresLedger };
  requireCondition(exact(permit, Object.keys(expectedPermit)) && Object.entries(expectedPermit).every(([key, value]) => permit[key] === value),
    'Relay permit does not bind the offline authorization preimage.');
}

const vec = (...values) => xdr.ScVal.scvVec(values);
const bytes = hex => xdr.ScVal.scvBytes(Buffer.from(hex, 'hex'));
const address = value => new Address(value).toScVal();
const text = value => xdr.ScVal.scvString(value);
const u32 = value => xdr.ScVal.scvU32(value);
const u64 = value => nativeToScVal(BigInt(value), { type: 'u64' });
const i128 = value => nativeToScVal(BigInt(value), { type: 'i128' });

function checkBudgetProposal(policy, scope, proposal) {
  requireCondition(exact(proposal, ['networkId', 'account', 'scope', 'policyDigest', 'keyDigest', 'revision', 'expiresAt',
    'expiresLedger', 'action', 'message']) && proposal.networkId === OFFLINE_NETWORK_ID && proposal.account === policy.account &&
    proposal.scope === scope && proposal.revision === 2 && expiry(proposal.expiresAt, policy.expiresAt) &&
    expiry(proposal.expiresLedger, policy.expiresLedger), 'Budget proposal does not bind the genesis account and revision.');
  const { action } = proposal;
  requireCondition(exact(action, ['kind', 'total', 'daily']) && action.kind === 'budget' && fits(action.total, policy.maximumTotal) &&
    fits(action.daily, policy.maximumDaily) && action.daily !== '0' && BigInt(action.daily) <= BigInt(action.total) &&
    (action.total !== policy.total || action.daily !== policy.daily), 'Budget proposal must change a limit within the sponsor ceilings.');

  const context = vec(bytes(policy.networkId), address(policy.account), bytes(scope));
  const keyDigest = sha256(Buffer.from(policy.hybridPublicKey, 'hex'));
  const policyDigest = sha256(vec(text('bagle/spending/active-policy/xdr/v1'), context,
    vec(address(policy.administratorAccount), address(policy.coApproverAccount), address(policy.policySignerAccount),
      address(policy.asset), address(policy.merchant)),
    vec(i128(policy.total), i128(policy.daily), i128(policy.maximumTotal), i128(policy.maximumDaily),
      u64(policy.expiresAt), u32(policy.expiresLedger)), u32(1), bytes(keyDigest)).toXdr());
  const expected = vec(text('bagle/spending/hybrid-change/xdr/v1'), context, vec(bytes(policyDigest), bytes(keyDigest), u32(2)),
    vec(u64(proposal.expiresAt), u32(proposal.expiresLedger)), vec(u32(0), vec(i128(action.total), i128(action.daily))));
  requireCondition(proposal.keyDigest === keyDigest && proposal.policyDigest === policyDigest && proposal.message === expected.toXdr('hex'),
    'Budget proposal bytes do not bind the pinned policy, key and requested change.');
}
