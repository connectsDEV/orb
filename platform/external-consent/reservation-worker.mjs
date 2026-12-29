import { parentPort, workerData } from 'node:worker_threads';
import { openExternalConsentRegistry } from './index.mjs';

const { path, approval, barrier, intent, now } = workerData;
const registry = openExternalConsentRegistry(path);
try {
  const principals = { owner: {}, creator: {}, walletOwner: {}, feePayer: {}, operator: {}, auditor: {} };
  const adapter = registry.openPolicy(approval, principals, () => now);
  parentPort.postMessage('ready');
  if (Atomics.wait(new Int32Array(barrier), 0, 0, 5000) === 'timed-out') throw new Error('Reservation race did not start.');
  try {
    parentPort.postMessage(adapter.reserve(principals.operator, intent));
  } catch (error) {
    parentPort.postMessage({ denial: error.message });
  }
} finally {
  registry.close();
}
