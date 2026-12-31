import { digest, intentFor, isDigest, ledger, time, validLimits } from '../binding.mjs';
import { canonicalProposal, checkedKey, hybridScope } from '../hybrid.mjs';
import { checkCeilings, exact, fits, limitKeys, quantity, readBinding, requireCondition, sdk, select, sha256 } from './bindings.mjs';
import { OFFLINE_POLICY_WASM, checkContractInterface } from './spec.mjs';

export const TESTNET_NETWORK_ID = sha256(sdk.Networks.TESTNET);
export const TESTNET_BINDING_PROFILE = 'testnet-hybrid-review-only-v1';
const policyKeys = ['projectId', 'buildId', 'networkId', 'account', 'asset', 'merchant',
  'administratorAccount', 'coApproverAccount', 'policySignerAccount', 'transactionSource', 'feePayerAccount',
  ...limitKeys, 'expiresAt', 'expiresLedger', 'total', 'daily', 'hybridPublicKey'];
const transferKeys = ['obligation', 'nonce', 'amount', 'resourceFee', 'inclusionFee', 'expiresAt', 'expiresLedger'];
const identifier = value => typeof value === 'string' && /^[a-zA-Z0-9_.:-]{1,128}$/.test(value);
const account = value => typeof value === 'string' && sdk.StrKey.isValidEd25519PublicKey(value);
const contract = value => typeof value === 'string' && sdk.StrKey.isValidContract(value);
const address = value => account(value) || contract(value);

/** Read-only candidate binding. The trusted digest must come from independent
 * review of the constructor harness and exact executable, not the input bundle. */
export function preflightTestnetHybridAccount({ review, wasm, bindingJson, reviewedTestnetWasmSha256 }) {
  requireCondition(exact(review, ['networkId', 'wasmSha256', 'bindingSha256', 'ceilings']) &&
    review.networkId === TESTNET_NETWORK_ID, 'Specify the exact Stellar Testnet network ID.');
  requireCondition(isDigest(reviewedTestnetWasmSha256) && reviewedTestnetWasmSha256 !== OFFLINE_POLICY_WASM,
    'A distinct independently reviewed Testnet Wasm SHA-256 is required.');
  requireCondition(wasm instanceof Uint8Array && bindingJson instanceof Uint8Array, 'Wasm and binding evidence must be supplied as bytes.');
  const wasmSha256 = sha256(wasm);
  requireCondition(wasmSha256 === reviewedTestnetWasmSha256 && review.wasmSha256 === reviewedTestnetWasmSha256,
    'Wasm SHA-256 differs from the independent Testnet Wasm pin.');
  checkContractInterface(sdk.contract.Spec, wasm);
  const { bindingSha256, bundle } = readBinding(bindingJson, review.bindingSha256);
  requireCondition(exact(bundle, ['profile', 'wasmSha256', 'policy', 'anchor', 'transfer', 'budgetChange']) &&
    bundle.profile === TESTNET_BINDING_PROFILE, 'Expected the separate Testnet binding profile.');
  requireCondition(bundle.wasmSha256 === wasmSha256, 'Binding evidence does not identify the reviewed Testnet Wasm.');
  const policy = checkedPolicy(bundle.policy);
  checkCeilings(policy, review.ceilings);

  const { anchor, transfer, budgetChange } = bundle;
  requireCondition(exact(anchor, ['at', 'ledger']) && time(anchor.at) && ledger(anchor.ledger) &&
    anchor.at < policy.expiresAt && anchor.ledger < policy.expiresLedger, 'Expected a declared anchor within the policy lifetime.');
  // Constructor scope is specific to both the intended terms and these reviewed bytes.
  const scope = digest('bagle/spending/testnet-hybrid-scope/v1', [wasmSha256, hybridScope(policy)]);
  const transferIntentSha256 = transferDigest(policy, scope, anchor, transfer);
  requireCondition(budgetChange?.action?.kind === 'budget' && (budgetChange.action.total !== policy.total ||
    budgetChange.action.daily !== policy.daily), 'Budget proposal must change a limit via hybrid co-approval.');
  const genesis = { revision: 1, active_key: policy.hybridPublicKey, total: policy.total, daily: policy.daily };
  const proposal = canonicalProposal(policy, scope, genesis, anchor, budgetChange);
  return { status: 'testnet-binding-checked', testnet: 'held', networkId: TESTNET_NETWORK_ID, wasmSha256, bindingSha256, scope,
    transferIntentSha256, budgetProposalSha256: sha256(Buffer.from(proposal.message, 'hex')) };
}

function checkedPolicy(value) {
  requireCondition(exact(value, policyKeys) && value.networkId === TESTNET_NETWORK_ID, 'Expected an exact Stellar Testnet hybrid policy.');
  requireCondition(identifier(value.projectId) && identifier(value.buildId) && contract(value.account) && contract(value.asset) &&
    address(value.merchant) && address(value.administratorAccount) && address(value.coApproverAccount) && address(value.policySignerAccount) &&
    account(value.transactionSource) && account(value.feePayerAccount), 'Invalid candidate build or Stellar address.');
  requireCondition(new Set([value.account, value.administratorAccount, value.coApproverAccount, value.policySignerAccount,
    value.transactionSource, value.feePayerAccount]).size === 6 && new Set([value.account, value.asset, value.merchant]).size === 3,
  'Account principals, and the account, asset and recipient, must be distinct.');
  requireCondition(validLimits(value.total, value.daily) && validLimits(value.maximumTotal, value.maximumDaily) &&
    fits(value.total, value.maximumTotal) && fits(value.daily, value.maximumDaily) && fits(value.perResourceFee, (2n ** 63n) - 1n) &&
    fits(value.perInclusionFee, (2n ** 63n) - 1n) && quantity(value.totalFees) && value.totalFees !== '0' &&
    time(value.expiresAt) && ledger(value.expiresLedger), 'Invalid candidate spending, fee or expiry terms.');
  checkedKey(value.hybridPublicKey);
  return select(value, policyKeys);
}

function transferDigest(policy, scope, anchor, transfer) {
  requireCondition(exact(transfer, transferKeys), 'Expected unsigned transfer review terms.');
  const intent = intentFor(policy, scope, { scope, networkId: TESTNET_NETWORK_ID, revision: 1,
    obligation: transfer.obligation, nonce: transfer.nonce,
    invocation: { contract: policy.asset, function: 'transfer', from: policy.account, to: policy.merchant, amount: transfer.amount, children: [] },
    transactionSource: policy.transactionSource, feePayerAccount: policy.feePayerAccount,
    resourceFee: transfer.resourceFee, inclusionFee: transfer.inclusionFee, expiresAt: transfer.expiresAt, expiresLedger: transfer.expiresLedger });
  requireCondition(fits(transfer.amount, policy.daily), 'Transfer exceeds the starting budget.');
  requireCondition(BigInt(transfer.resourceFee) + BigInt(transfer.inclusionFee) <= BigInt(policy.totalFees), 'Plan exceeds a fee ceiling.');
  requireCondition(anchor.at < transfer.expiresAt && anchor.ledger < transfer.expiresLedger, 'Transfer expires at or before the declared anchor.');
  return digest('bagle/spending/testnet-hybrid-transfer-review/v1', intent);
}
