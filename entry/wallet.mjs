import assert from 'node:assert/strict';
import { captureDigest, createLocalWallet } from '../platform/wallet/local-wallet.mjs';
import { HOLD_REASON } from '../platform/wallet/policy.mjs';

export async function run() {
  const alice = 'creator-a';
  const bob = 'creator-b';
  const holders = [{ id: alice, consent: 'synthetic-a' }, { id: bob, consent: 'synthetic-b' }];
  const scope = { token: 'dedicated-creator-fixture', holders };
  const wallet = createLocalWallet(scope);
  const [a, b] = wallet.holders;
  wallet.deposit(alice, 100);
  wallet.deposit(bob, 20);
  wallet.submit(a, { type: 'merge' });
  const transfer = { type: 'transfer', to: bob, amount: 65 };
  wallet.submit(a, transfer);
  assert.throws(() => wallet.submit(a, transfer), /Insufficient spendable/);
  assert.throws(() => wallet.submit(a, { ...transfer, amount: 1, to: 'unrelated-holder' }), /outside the approved wallet scope/);
  wallet.submit(b, { type: 'merge' });
  wallet.submit(b, { type: 'withdraw', amount: 9 });
  wallet.submit(b, { type: 'transfer', to: alice, amount: 6 });
  wallet.submit(a, { type: 'transfer', to: bob, amount: 8 });

  const capture = wallet.capture();
  // The trusted fixture host supplies this approval separately from the bytes.
  const approvedDigest = captureDigest(capture);
  const auditor = wallet.openAuditor(approvedDigest);
  const { balances, through } = auditor.inspect(capture);
  assert.deepEqual(balances, new Map([
    [alice, { receiving: 6, spendable: 27 }],
    [bob, { receiving: 8, spendable: 70 }],
  ]));
  assert.equal(through, 10);
  assert.throws(() => wallet.submit(auditor, { type: 'withdraw', amount: 1 }), /authorized holder/);
  assert.throws(() => wallet.openAuditor(), /reviewed capture digest/);
  const wrongAuditor = createLocalWallet(scope).openAuditor(approvedDigest);
  assert.throws(() => wrongAuditor.inspect(capture), /ciphertext authentication failed/);

  const snapshot = JSON.parse(capture);
  const transfers = snapshot.history.filter(({ type }) => type === 'transfer');
  assert.equal(transfers.length, 3);
  for (const row of transfers) {
    assert.deepEqual(Object.keys(row).sort(), ['account', 'encrypted', 'sequence', 'to', 'type']);
  }
  const tag = Buffer.from(transfers[0].encrypted[2], 'base64');
  tag[0] ^= 1;
  transfers[0].encrypted[2] = tag.toString('base64');
  const tampered = Buffer.from(JSON.stringify(snapshot));
  assert.throws(() => auditor.inspect(tampered), /capture digest mismatch/);
  // Separately exercise authentication even when the fixture host pins the changed bytes.
  assert.throws(() => wallet.openAuditor(captureDigest(tampered)).inspect(tampered), /ciphertext authentication failed/);
  const incomplete = JSON.parse(capture);
  incomplete.history.pop();
  const shortened = Buffer.from(JSON.stringify(incomplete));
  assert.throws(() => auditor.inspect(shortened), /capture digest mismatch/);
  assert.throws(() => wallet.openAuditor(captureDigest(shortened)).inspect(shortened), /capture history is incomplete/);

  const other = createLocalWallet({ token: 'unrelated-token-fixture', holders });
  const unrelated = other.capture();
  assert.throws(() => wallet.openAuditor(captureDigest(unrelated)).inspect(unrelated), /outside the auditor scope/);
  assert.throws(() => other.submit(a, { type: 'merge' }), /authorized holder/);

  return [{
    title: 'Confidential creator wallet',
    outcome: `A read-only, separately scoped auditor authenticated ${transfers.length} AES-256-GCM-encrypted transfer amounts and replayed ${through} synthetic events to reconcile both holders’ encrypted receiving and spendable balances.`,
    refusal: 'Denied ciphertext tampering, changed or incomplete captures, unrelated scope, a wrong audit key, missing approval, auditor spending, and holder overspend.',
    limitation: `The trusted simulator sees plaintext. Capabilities are separate in one process, not separate browser profiles; the fixture host supplies synthetic consent and capture pins. Identities, event order, and deposit and withdrawal amounts remain visible. No authoritative history, browser SDK, proof, chain, persistence, real asset, or fee exercised. ${HOLD_REASON}`,
  }];
}
