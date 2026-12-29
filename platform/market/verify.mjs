import { readFileSync } from 'node:fs';
import { verifyCapacityCapture } from './index.mjs';

const [capturePath, executable, ...extra] = process.argv.slice(2);
if (!capturePath || extra.length) {
  console.error('Usage: node platform/market/verify.mjs CAPTURE.json [EXACT_MARKET.wasm]');
  process.exitCode = 2;
} else {
  try {
    const capture = JSON.parse(readFileSync(capturePath, 'utf8'));
    const wasm = executable === undefined ? undefined : readFileSync(executable);
    console.log(JSON.stringify(verifyCapacityCapture(capture, { wasm })));
  } catch (error) {
    console.error(`Market verification refused: ${error.message}`);
    process.exitCode = 1;
  }
}
