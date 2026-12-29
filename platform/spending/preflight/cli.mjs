import { readFileSync } from 'node:fs';
import { preflightHybridAccount } from './index.mjs';

const [reviewFile, wasmFile, bindingFile, ...extra] = process.argv.slice(2);
if (!reviewFile || !wasmFile || !bindingFile || extra.length) {
  console.error('Usage: node platform/spending/preflight/cli.mjs <review.json> <policy.wasm> <binding.json>');
  process.exitCode = 2;
} else {
  try {
    const result = preflightHybridAccount({
      review: JSON.parse(readFileSync(reviewFile, 'utf8')),
      wasm: readFileSync(wasmFile),
      bindingJson: readFileSync(bindingFile),
    });
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(`Hybrid preflight refused: ${error.message}`);
    process.exitCode = 1;
  }
}
