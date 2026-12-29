import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import { openSpendingRegistry, OFFLINE_NETWORK_ID, SOURCE, spendingPolicyDigest } from './index.mjs';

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
  const clock = () => ({ ...now });
  const approval = registry => ({ policy, approvedDigest: spendingPolicyDigest(registry.id, policy) });
  function open(path, fixtureClock = clock) {
    const directory = path === undefined ? mkdtempSync(join(tmpdir(), 'bagle-spending-fixture-')) : undefined;
    let registry;
    function dispose() {
      registry?.close();
      if (directory) rmSync(directory, { force: true, recursive: true });
    }
    try {
      registry = openSpendingRegistry(path ?? join(directory, 'registry.sqlite'));
      const book = registry.openPolicy(approval(registry), actors, fixtureClock);
      return { ...book, close() { book.close(); dispose(); } };
    } catch (error) {
      dispose();
      throw error;
    }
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
  return { policy, actors, now, clock, approval, open, intent, approvals };
}

// Each contender opens the same registry on its own SQLite connection.
if (!isMainThread && workerData?.kind === 'spending-reservation') {
  const { path, approval, barrier, intent } = workerData;
  const f = offlineFixture(approval.policy);
  const registry = openSpendingRegistry(path);
  try {
    const book = registry.openPolicy(approval, f.actors, f.clock);
    parentPort.postMessage('ready');
    if (Atomics.wait(new Int32Array(barrier), 0, 0, 10_000) === 'timed-out') {
      throw new Error('Reservation race did not start.');
    }
    try {
      parentPort.postMessage(book.reserve(f.actors.operator, intent).phase);
    } catch (error) {
      parentPort.postMessage(error.message);
    }
  } finally { registry.close(); }
}

if (!isMainThread && workerData?.kind === 'spending-expiry') {
  const f = offlineFixture();
  const ticks = new Int32Array(workerData.ticks);
  const book = f.open(workerData.path, () => ({ at: Atomics.load(ticks, 1), ledger: Atomics.load(ticks, 2) }));
  try {
    parentPort.postMessage('ready');
    Atomics.wait(ticks, 0, 0, 10_000);

    // One test-only probe reports real SQLite contention before allowing the call's
    // normal blocking acquisition. The parent moves the clock only after that probe.
    const exec = DatabaseSync.prototype.exec;
    DatabaseSync.prototype.exec = function (sql) {
      DatabaseSync.prototype.exec = exec;
      exec.call(this, 'PRAGMA busy_timeout = 0');
      try {
        exec.call(this, sql);
        throw new Error('Expected the other adapter to hold the writer lock.');
      } catch (error) {
        if (error.errcode !== 5) throw error; // SQLITE_BUSY
        parentPort.postMessage('blocked');
      } finally {
        exec.call(this, 'PRAGMA busy_timeout = 5000');
      }
      Atomics.wait(ticks, 0, 1, 10_000);
      return exec.call(this, sql);
    };

    const { method, intent } = workerData;
    const actor = method === 'reserve' ? f.actors.operator : f.actors.signer;
    try {
      book[method](actor, intent);
      parentPort.postMessage('accepted');
    } catch (error) {
      parentPort.postMessage(error.message);
    }
  } finally { book.close(); }
}
