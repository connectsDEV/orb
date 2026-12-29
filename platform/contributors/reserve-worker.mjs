import { parentPort, workerData } from 'node:worker_threads';
import { contributorRoles, openContributors } from '@bagle/contributors';

const { path, policy, now, preview, grant, gate } = workerData;
const principals = Object.fromEntries(contributorRoles.map(role => [role, {}]));
const book = openContributors({ path, policy, principals, clock: () => now });
try {
  parentPort.postMessage({ ready: true });
  Atomics.wait(new Int32Array(gate), 0, 0);
  try {
    parentPort.postMessage(book.reserve(principals.operator, preview, grant));
  } catch (error) {
    parentPort.postMessage({ denied: error.message });
  }
} finally {
  book.close();
}
