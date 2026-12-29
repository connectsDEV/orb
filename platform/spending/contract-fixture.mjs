// Trusted offline conformance input. The Rust host runs the account and verifies the resulting balance.
import assert from 'node:assert/strict';
import { offlineFixture } from './fixture.mjs';

const [account, asset, merchant, administratorAccount, coApproverAccount, policySignerAccount] = process.argv.slice(2);
const f = offlineFixture({ account, asset, merchant, administratorAccount, coApproverAccount, policySignerAccount });
const a = f.actors;
const book = f.open();
try {
  const proposal = book.proposeBudget(a.administrator, { total: '120', daily: '80', expiresAt: f.now.at + 100 });
  const prior = f.intent(book, { nonce: '1', amount: '60' });
  f.approvals(book, prior);
  assert.throws(() => book.reserve(a.operator, prior), /Spending budget/);
  assert.throws(() => book.approveBudget(a.administrator, proposal), /role required/);
  book.approveBudget(a.coApprover, proposal);
  const excessive = f.intent(book, { nonce: '2', amount: '81' });
  f.approvals(book, excessive);
  assert.throws(() => book.reserve(a.operator, excessive), /Spending budget/);
  const approved = f.intent(book, { nonce: '3', amount: '60' });
  assert.throws(() => book.approveFee(a.feePayer, { ...approved, resourceFee: '5' }), /Fee limit/);
  f.approvals(book, approved);
  book.reserve(a.operator, approved);
  const plan = book.authorize(a.signer, approved);
  process.stdout.write(JSON.stringify({ proposal, plan }));
} finally { book.close(); }
