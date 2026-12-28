import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { checkAccounting } from './accounting.mjs';
import { corroborate } from './rpc.mjs';
import { verifyCapture } from './verify.mjs';

const example = new URL('../../evidence/stellar-synthetic.json', import.meta.url);
const raw = readFileSync(example, 'utf8');
const syntheticPin = '8c250c86b1e6e1dfe089fe76a7cc211754de3f834dc91c8c51a7c21628aadd74';
const sample = () => JSON.parse(raw);
function verify(input, ...args) {
  return spawnSync(process.execPath, ['verify.mjs', '-', ...args], {
    cwd: import.meta.dirname, input, encoding: 'utf8', timeout: 15000,
  });
}

test('the independent CLI matches the synthetic pin and reports its action receipt without claiming live inclusion', () => {
  const result = verify(raw, '--sha256', syntheticPin);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^Capture: synthetic.*\(matched pin\)$/m);
  assert.match(result.stdout, /allocation 100, tariff and payout 37, refund 63/);
  const actionLinks = result.stdout.split(/\r?\n/).filter(line => line.startsWith('Action link'));
  assert.deepEqual(actionLinks, [
    'Action link (operator assertion), receipt 000000000000: 22 prompt and 3 output tokens (gateway report); tariff charge 37 stroops.',
  ]);
  assert.match(result.stdout, /not queried/i);
});

for (const [label, mutate] of [
  ['same deposit in two campaigns', op => { op.credits[1].deposit = op.credits[0].deposit; }],
  ['route IDs exchanged', op => { [op.routes[0].routeId, op.routes[1].routeId] = [op.routes[1].routeId, op.routes[0].routeId]; }],
  ['missing hosted attempt', op => { op.attempts.length = 0; }],
  ['duplicate authorization', op => op.authorizations.push(op.authorizations[0])],
  ['receipt charged twice', op => op.actions.push({ ...op.actions[0], actionId: 'f'.repeat(32) })],
  ['unmeasured output', (_, run) => { delete run.gateway.measurements[0].totals.outputTokens; }],
  ['different measured quantity', (_, run) => { run.gateway.measurements[0].totals.outputTokens = '42'; }],
  ['overstated cumulative', op => { op.authorizations[0].cumulativeStroops = '1'; }],
  ['wrong channel', (_, run) => { run.ledger.channel.instance = run.ledger.chain.receivingContract; }],
  ['missing refund', op => { op.accounting.movements = op.accounting.movements.filter(m => m.kind !== 'refund'); }],
  ['different settlement', op => { op.accounting.movements.find(m => m.kind === 'payout').amountStroops = '1'; }],
  ['private data smuggled into bundle', op => { op.actions[0].dialogue = 'secret-example'; }],
]) {
  test(`rejects ${label}`, () => {
    const run = sample();
    mutate(run.operator, run);
    assert.throws(() => verifyCapture(Buffer.from(JSON.stringify(run))), error =>
      !error.message.includes('secret-example') && !error.cause?.message.includes('Native reader unavailable'));
  });
}

for (const [label, mutate] of [
  ['missing action', op => { op.actions = []; }],
  ['swapped decision', op => { op.actions[0].decisionId = 'f'.repeat(32); }],
  ['swapped receipt', op => { op.actions[0].receiptId = 'f'.repeat(32); }],
]) {
  test(`the unpinned CLI rejects a settled payment with a ${label}`, () => {
    const run = sample();
    mutate(run.operator);
    const result = verify(JSON.stringify(run));
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.doesNotMatch(result.stderr, /digest|f{32}/i);
  });
}

test('unknown refund status cannot become a balanced close', () => {
  const run = sample();
  run.operator.accounting.refundStatus = 'unknown';
  assert.throws(() => checkAccounting(run), /refund/i);
});

test('a second admission cannot reuse the entire cap after the first positive charge', () => {
  const run = sample();
  const { attempts, receipts, authorizations, decisions } = run.operator;
  const attemptId = '2'.repeat(32), decisionId = '3'.repeat(32), authorizationId = '4'.repeat(32);
  // Split the original 37-stroop charge in two, leaving the settlement unchanged.
  run.gateway.measurements[0].totals.promptTokens = '21';
  receipts[0].chargeStroops = authorizations[0].cumulativeStroops = '36';
  decisions.push({ decisionId, seatId: decisions[0].seatId });
  attempts.push({ ...attempts[0], attemptId, decisionId });
  run.gateway.measurements.push({ attemptId, totals: {promptTokens:'1', outputTokens:'0'} });
  receipts.push({ receiptId:'5'.repeat(32), attemptId, authorizationId, chargeStroops:'1' });
  authorizations.push({ authorizationId, cumulativeStroops:'37' });
  assert.throws(() => checkAccounting(run), /remaining cap/);
  attempts[1].maximumTokens = {promptTokens:'14', outputTokens:'10'};
  attempts[1].reservationStroops = '64';
  assert.equal(checkAccounting(run).authorized, 37n);
});

test('comparing a capture with a caller-supplied digest fails closed', () => {
  const result = verify(raw, '--sha256', '0'.repeat(64));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /digest/i);
});

test('synthetic evidence cannot be sent to an RPC as a real run', () => {
  const result = verify(raw, '--rpc', 'https://example.invalid');
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /cannot corroborate synthetic/i);
});

function rpcFixture(run, override = {}) {
  const { chain, transactions } = run.ledger;
  const { accounting, credits } = run.operator;
  const refs = [...credits.map(c => c.deposit), accounting.release, ...accounting.movements.map(m => m.evidence)];
  return async (method, params) => {
    if (method in override) return override[method](params);
    switch (method) {
      case 'getNetwork': return { passphrase: chain.networkPassphrase };
      case 'getHealth': return { status: 'healthy' };
      case 'getLedgers': return { ledgers: [{sequence: params.startLedger, hash: String(params.startLedger) === chain.resetAnchor.ledger ? chain.resetAnchor.ledgerHash : chain.evidenceLedgerHash}] };
      case 'getTransaction': {
        const tx = transactions.find(t => t.hash === params.hash);
        return { ...tx, status: 'SUCCESS', ledger: Number(tx.ledger), resultMetaXdr: tx.metaXdr };
      }
      case 'getEvents': return { events: refs.map(e => ({id:e.eventId, txHash:e.transactionHash, contractId:chain.xlmSac, ledger:Number(transactions.find(t=>t.hash===e.transactionHash).ledger)})).filter(e=>e.ledger===params.startLedger) };
      default: throw new Error('Unexpected RPC call');
    }
  };
}

test('fresh comparison distinguishes missing history from conflicting returned records', async () => {
  const run = sample();
  assert.equal(await corroborate(run, rpcFixture(run)), 'corroborated');
  assert.equal(await corroborate(run, rpcFixture(run,{getTransaction: () => ({status:'NOT_FOUND'})})), 'unavailable');
  await assert.rejects(corroborate(run, rpcFixture(run,{getTransaction: () => ({status:'FAILED'})})), /conflict/i);
  await assert.rejects(corroborate(run, rpcFixture(run,{getNetwork: () => ({passphrase:'other'})})), /conflict/i);
});
