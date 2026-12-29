import { readFileSync } from 'node:fs';
import { preflightHybridAccount } from './index.mjs';

const [reviewFile, wasmFile, bindingFile, ...extra] = process.argv.slice(2);
if (!reviewFile || !wasmFile || !bindingFile || extra.length) {
  console.error('Usage: node platform/spending/preflight/cli.mjs <review.json> <policy.wasm> <binding.json>');
  process.exitCode = 2;
} else {
  let stage = 'read review';
  try {
    const review = JSON.parse(readFileSync(reviewFile, 'utf8'));
    stage = 'read policy Wasm';
    const wasm = readFileSync(wasmFile);
    stage = 'read operator binding';
    const bindingJson = readFileSync(bindingFile);
    stage = 'verify offline policy and binding';
    const result = preflightHybridAccount({ review, wasm, bindingJson });
    console.log(JSON.stringify(result, null, 2));
  } catch {
    console.error(`Hybrid preflight refused: could not ${stage}.`);
    process.exitCode = 1;
  }
}
