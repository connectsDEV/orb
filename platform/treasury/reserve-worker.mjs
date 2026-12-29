import { parentPort, workerData } from 'node:worker_threads';
import { openTreasury, treasuryRoles } from '@bagle/treasury';

const { path, now, planId, grant, gate } = workerData;
const principals = Object.fromEntries(treasuryRoles.map(role => [role, {}]));
const host = openTreasury({ path, principals, clock: () => now });
try {
  parentPort.postMessage({ ready: true });
  Atomics.wait(new Int32Array(gate), 0, 0);
  try {
    parentPort.postMessage(host.reserve(principals.operator, planId, grant));
  } catch (error) {
    parentPort.postMessage({ denied: error.message });
  }
} finally {
  host.close();
}
