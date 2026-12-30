import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';

const prefix = 'BAGLE_QUALIFIED ';

export function openHost(wasmPath, executable, args) {
  const child = spawn(executable, args, { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, CARGO_NET_OFFLINE: 'true', BAGLE_MARKET_TEST_WASM: wasmPath } });
  const exit = new Promise(resolve => {
    child.once('error', error => resolve(error));
    child.once('close', (code, signal) => resolve(code === 0 ? null : new Error(`Wasm host exited (${code ?? signal})`)));
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  // Any write error is handled by that write's callback; don't leave an unhandled stream error.
  child.stdin.on('error', () => {});
  return {
    async request(command) {
      await new Promise((done, fail) => child.stdin.write(`${JSON.stringify(command)}\n`, error => error ? fail(error) : done()));
      for (let next; !(next = await lines.next()).done;) {
        const line = next.value;
        const i = line.indexOf(prefix);
        if (i === -1) continue;
        const reply = JSON.parse(line.slice(i + prefix.length));
        assert(!reply.error, reply.error);
        return reply;
      }
      throw (await exit) ?? new Error('Wasm host ended before its reply');
    },
    async close() {
      child.stdin.end();
      const error = await exit;
      if (error) throw error;
    },
  };
}

if (import.meta.main) {
  try {
    const [mode, capturePath, wasmArg, separator, executable, ...args] = process.argv.slice(2);
    assert(capturePath && wasmArg && ((mode === 'verify' && separator === undefined) ||
        (mode === 'run' && separator === '--' && executable)),
      'Usage: qualified-run.mjs verify CAPTURE.json EXACT.wasm | run CAPTURE.json EXACT.wasm -- HOST [ARGS...]');
    const { runQualifiedExercise, verifyQualifiedCapture } = await import('@bagle/market-evidence/qualified');
    const wasmPath = resolve(wasmArg);
    const wasm = readFileSync(wasmPath);
    if (mode === 'run') {
      const { evidence, summary } = await runQualifiedExercise({ openHost: () => openHost(wasmPath, executable, args), wasm });
      writeFileSync(capturePath, JSON.stringify(evidence, null, 2), { flag: 'wx' });
      console.log(JSON.stringify(summary));
    } else {
      const evidence = JSON.parse(readFileSync(capturePath, 'utf8'));
      console.log(JSON.stringify(verifyQualifiedCapture(evidence, { wasm })));
    }
  } catch (error) {
    console.error(`Qualified market refused: ${error.message}`);
    process.exitCode = 1;
  }
}
