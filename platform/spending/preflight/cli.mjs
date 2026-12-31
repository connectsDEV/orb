import { readFileSync } from 'node:fs';
import { preflightHybridAccount, preflightTestnetHybridAccount } from './index.mjs';

const args = process.argv.slice(2);
const testnet = args[0] === '--testnet';
const reviewedTestnetWasmSha256 = testnet ? args[2] : undefined;
const [reviewFile, wasmFile, bindingFile, ...extra] = testnet ? args.slice(3) : args;
if ((testnet && (args[1] !== '--reviewed-wasm-sha256' || !reviewedTestnetWasmSha256)) ||
    !reviewFile || !wasmFile || !bindingFile || extra.length) {
  console.error('Usage: node platform/spending/preflight/cli.mjs [--testnet --reviewed-wasm-sha256 <digest>] <review.json> <policy.wasm> <binding.json>');
  process.exitCode = 2;
} else {
  let stage = 'read review';
  try {
    const review = JSON.parse(readFileSync(reviewFile, 'utf8'));
    stage = 'read policy Wasm';
    const wasm = readFileSync(wasmFile);
    stage = 'read operator binding';
    const bindingJson = readFileSync(bindingFile);
    stage = testnet ? 'verify Testnet candidate and binding' : 'verify offline policy and binding';
    const result = testnet ? preflightTestnetHybridAccount({ review, wasm, bindingJson, reviewedTestnetWasmSha256 })
      : preflightHybridAccount({ review, wasm, bindingJson });
    console.log(JSON.stringify(result, null, 2));
  } catch {
    console.error(`Hybrid preflight refused: could not ${stage}.`);
    process.exitCode = 1;
  }
}
