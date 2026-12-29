import { parentPort, workerData } from 'node:worker_threads';
import { openIdentity } from '../identity/index.mjs';
import { openPurchasedInventory } from './index.mjs';

const { barrier, storePath, directory, now, principals, buyerParticipants, creator, key,
  orderId, sessionToken, purchaseNumber } = workerData;
const gate = new Int32Array(barrier);
const { host } = openIdentity({ storePath, clock: () => now * 1_000 });
try {
  const { checkout, bindCosmetic } = openPurchasedInventory({
    identityHost: host, buyerParticipants, checkoutOptions: {
      directory, principals, clock: () => now,
      fixtureRead() { throw new Error('Fulfillment must not contact the archive or dispatch.'); },
    },
  });
  try {
    const cosmetic = bindCosmetic(creator, key);
    parentPort.postMessage({ ready: true });
    if (Atomics.wait(gate, 0, 0, 5_000) === 'timed-out') throw new Error('Fulfillment start timed out.');
    parentPort.postMessage({ result: cosmetic.fulfill(sessionToken, orderId, purchaseNumber) });
  } finally {
    await checkout.close();
  }
} finally {
  host.close();
}
