import { parentPort, workerData } from 'node:worker_threads';
import { openPortableDestination } from './destination.mjs';

const { options, at, credential, subject, gate } = workerData;
const destination = openPortableDestination({ ...options, clock: () => at });
const start = new Int32Array(gate);
parentPort.postMessage('ready');
try {
  Atomics.wait(start, 0, 0);
  parentPort.postMessage(destination.accept(credential, subject));
} catch (error) {
  parentPort.postMessage({ status: error.code });
} finally {
  destination.close();
}
