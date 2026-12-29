import { parentPort, workerData } from 'node:worker_threads';
import { openIdentity } from '../identity/index.mjs';
import { AchievementError, TARGET_NETWORK, openAchievement } from './index.mjs';

const { storePath, now, gate, operation, sessionToken, claim } = workerData;
const identity = openIdentity({ storePath, clock: () => now });
try {
  const target = openAchievement({ identity, network: TARGET_NETWORK });
  parentPort.postMessage('ready');
  if (Atomics.wait(gate, 0, 0, 5000) === 'timed-out') throw new Error('Race start timed out');
  try {
    parentPort.postMessage(target[operation](sessionToken, claim).status);
  } catch (error) {
    if (!(error instanceof AchievementError)) throw error;
    parentPort.postMessage(error.code);
  }
} finally {
  identity.host.close();
}
