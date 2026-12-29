import { OFFLINE_NETWORK_ID } from '../index.mjs';
import { checkBindings, exact, requireCondition, sdk, sha256 } from './bindings.mjs';
import { checkContractInterface } from './spec.mjs';

export const TESTNET_NETWORK_ID = sha256(sdk.Networks.TESTNET);
// #120's independently reviewed CLI-built executable. The constructor rejects a
// hybrid key on any network except the offline fixture. The ABI alone cannot prove that guard.
const OFFLINE_POLICY_WASM = 'd1aac7abcde475b55335188ce22b593627bf70b5cf06d59d63fde1eac91ca1ac';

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

  const bindingSha256 = sha256(bindingJson);
  requireCondition(bindingSha256 === review.bindingSha256, 'Binding evidence SHA-256 differs from the independent pin.');
  let bundle;
  try {
    bundle = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bindingJson));
  } catch (cause) {
    throw new Error('Binding evidence must be a UTF-8 JSON bundle.', { cause });
  }
  const bindings = checkBindings(bundle, wasmSha256, review.ceilings);
  return { status: 'offline-binding-checked', testnet: 'held', networkId: OFFLINE_NETWORK_ID,
    wasmSha256, bindingSha256, ...bindings };
}
