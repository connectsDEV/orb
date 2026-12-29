import { parentPort, workerData } from 'node:worker_threads';
import { curves, groth16 } from 'snarkjs';

const { key, signals, proof } = workerData;
const curve = await curves.getCurveFromName(key.curve);
let valid;
try {
  valid = await groth16.verify(key, signals, proof);
} finally {
  await curve.terminate();
}
parentPort.postMessage(valid);
