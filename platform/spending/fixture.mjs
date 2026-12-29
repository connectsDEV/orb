import { createRequire } from 'node:module';
import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import { openSpendingPolicy, OFFLINE_NETWORK_ID, SOURCE, spendingPolicyDigest } from './index.mjs';

const { StrKey } = createRequire(new URL('../../tools/stellar/package.json', import.meta.url))('@stellar/stellar-sdk');
export const contractAddress = octet => StrKey.encodeContract(Buffer.alloc(32, octet));
const accountAddress = octet => StrKey.encodeEd25519PublicKey(Buffer.alloc(32, octet));

export function offlineFixture(terms = {}) {
  const policy = {
    source: SOURCE, projectId: 'beacon', buildId: 'beacon-offline-v1', networkId: OFFLINE_NETWORK_ID,
    account: contractAddress(1), asset: contractAddress(2), merchant: contractAddress(3),
    administratorAccount: contractAddress(4), policySignerAccount: contractAddress(5), coApproverAccount: contractAddress(8),
    transactionSource: accountAddress(6), feePayerAccount: accountAddress(7),
    total: '100', daily: '50', maximumTotal: '150', maximumDaily: '100',
    perResourceFee: '4', perInclusionFee: '2', totalFees: '18',
    expiresAt: 500_000, expiresLedger: 2000, ...terms,
  };
  const actors = { administrator: {}, coApprover: {}, sponsor: {}, player: {}, operator: {}, signer: {}, feePayer: {}, transactionSigner: {}, auditor: {} };
  const now = { at: 100_000, ledger: 100 };
  function open(path = ':memory:') {
    return openSpendingPolicy({ path, policy, approvedDigest: spendingPolicyDigest(policy) }, actors, () => ({ ...now }));
  }
  function intent(controller, { nonce, amount = '20', ...partial }) {
    return { scope: controller.scope, networkId: policy.networkId, revision: controller.snapshot(actors.operator).revision,
      obligation: `generation-${nonce}`, nonce,
      invocation: { contract: policy.asset, function: 'transfer', from: policy.account, to: policy.merchant, amount, children: [] },
      transactionSource: policy.transactionSource, feePayerAccount: policy.feePayerAccount,
      resourceFee: '4', inclusionFee: '2', expiresAt: now.at + 1000, expiresLedger: now.ledger + 100, ...partial };
  }
  function approvals(controller, request) {
    controller.consent(actors.player, request);
    controller.approveFee(actors.feePayer, request);
    controller.approveTransaction(actors.transactionSigner, request);
  }
  return { policy, actors, now, open, intent, approvals };
}

// A separate trusted process-local operator `DatabaseSync` connection for the contention test.
if (!isMainThread && workerData?.kind === 'spending-reservation') {
  const f = offlineFixture();
  const book = f.open(workerData.path);
  try {
    parentPort.postMessage('ready');
    Atomics.wait(new Int32Array(workerData.barrier), 0, 0, 10_000);
    try {
      parentPort.postMessage(book.reserve(f.actors.operator, workerData.intent).phase);
    } catch (error) {
      parentPort.postMessage(error.message);
    }
  } finally { book.close(); }
}
