import { parentPort, workerData } from 'node:worker_threads';
import { openMeteringRegistry } from '@bagle/service-metering';

const { path, review, principals, request, gate } = workerData;
const registry = openMeteringRegistry(path);
let result;
try {
  const meter = registry.openAllocation(review, principals, () => 1);
  parentPort.postMessage('ready');
  Atomics.wait(gate, 0, 0);
  try {
    const reservation = meter.reserve(principals.operator, request);
    result = { decisionId: reservation.decisionId };
  } catch (error) {
    result = { denial: error.message };
  }
} finally {
  registry.close();
}
parentPort.postMessage(result);
