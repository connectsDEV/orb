import { OFFLINE_NETWORK_ID } from '../index.mjs';
import { checkBindings, exact, readBinding, requireCondition, sdk, sha256 } from './bindings.mjs';
import { OFFLINE_POLICY_WASM, checkContractInterface } from './spec.mjs';
import { TESTNET_NETWORK_ID } from './testnet.mjs';

export { preflightTestnetHybridAccount, TESTNET_NETWORK_ID, TESTNET_BINDING_PROFILE } from './testnet.mjs';

/** Inspect trusted local bytes; never deploy, instantiate, sign or authorize a run. */
export function preflightHybridAccount({ review, wasm, bindingJson }) {
  requireCondition(exact(review, ['networkId', 'wasmSha256', 'bindingSha256', 'ceilings']) &&
    [OFFLINE_NETWORK_ID, TESTNET_NETWORK_ID].includes(review.networkId), 'Specify the exact offline fixture or Stellar Testnet network ID.');
  requireCondition(wasm instanceof Uint8Array && bindingJson instanceof Uint8Array, 'Wasm and binding evidence must be supplied as bytes.');
  const wasmSha256 = sha256(wasm);
  requireCondition(wasmSha256 === review.wasmSha256, 'Wasm SHA-256 differs from the independent pin.');
  checkContractInterface(sdk.contract.Spec, wasm);
  requireCondition(wasmSha256 === OFFLINE_POLICY_WASM, 'No reviewed network guard for these executable bytes.');
  requireCondition(review.networkId !== TESTNET_NETWORK_ID,
    'The #120 Wasm is offline-only: its hybrid constructor rejects Stellar Testnet.');

  const { bindingSha256, bundle } = readBinding(bindingJson, review.bindingSha256);
  const bindings = checkBindings(bundle, wasmSha256, review.ceilings);
  return { status: 'offline-binding-checked', testnet: 'held', networkId: OFFLINE_NETWORK_ID,
    wasmSha256, bindingSha256, ...bindings };
}
