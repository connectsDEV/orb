import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { Networks, Transaction, xdr } from '@stellar/stellar-sdk';
import { decodeTransfers, verifyLedger } from './xdr.mjs';

function replaceOperation(transaction, replace) {
  const envelope = xdr.TransactionEnvelope.fromXDR(transaction.envelopeXdr, 'base64');
  const body = envelope.v1.tx;
  const [op] = body.operations;
  const updated = xdr.TransactionEnvelope.envelopeTypeTx(new xdr.TransactionV1Envelope({ ...envelope.v1,
    tx: new xdr.Transaction({ ...body, operations: [new xdr.Operation({ ...op,
      body: xdr.OperationBody.invokeHostFunction(new xdr.InvokeHostFunctionOp(replace(op.body.value))),
    })] }),
  }));
  transaction.envelopeXdr = updated.toXDR('base64');
  transaction.hash = Buffer.from(new Transaction(updated, Networks.TESTNET).hash()).toString('hex');
}

const fixture = readFileSync(new URL('../../evidence/stellar-synthetic.json', import.meta.url), 'utf8');
const sample = () => JSON.parse(fixture);
const formatOnly = () => JSON.parse(readFileSync(new URL('../../evidence/synthetic.json', import.meta.url), 'utf8'));

test('verifies synthetic testnet deposits, release, funding, payout and treasury refund', () => {
  const { transfers, closeAmountStroops, balanceStroops } = verifyLedger(sample());
  assert.deepEqual(transfers.map(({ amountStroops, routeId, ledger, eventIndex }) =>
    [amountStroops, routeId, ledger, eventIndex]), [
    ['1000', '1', '90', 0], ['1000', '18446744073709551615', '91', 0], ['100', null, '92', 0],
    ['100', null, '93', 0], ['37', null, '94', 0], ['63', null, '94', 3],
  ]);
  assert.equal(closeAmountStroops, '37');
  assert.equal(balanceStroops, '0');
});

test('decodes a confirmed Bell deposit before any channel or operator evidence exists', () => {
  const run = sample();
  const [movement] = decodeTransfers(run.ledger.chain, run.ledger.transactions[1], [run.operator.credits[1].deposit]);
  assert.equal(movement.from, 'GARCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCFRVX');
  assert.equal(movement.to, run.ledger.chain.receivingContract);
  assert.equal(movement.routeId, '18446744073709551615');
  assert.equal(movement.amountStroops, '1000');
});

test('refuses format-only evidence', () => assert.throws(() => verifyLedger(formatOnly()), /native XLM SAC/));

test('rejects a claimed transaction hash that differs from the envelope', () => {
  const run = sample();
  run.ledger.transactions[0].hash = '9'.repeat(64);
  assert.throws(() => verifyLedger(run), /transaction hash mismatch/);
});

test('rejects a failed transaction result even with matching capture metadata', () => {
  const run = sample();
  const tx = run.ledger.transactions[0];
  const original = xdr.TransactionResult.fromXDR(tx.resultXdr, 'base64');
  tx.resultXdr = new xdr.TransactionResult({ ...original, result: xdr.TransactionResultResult.txBadAuth() }).toXDR('base64');
  assert.throws(() => verifyLedger(run), /expected txSuccess, got txBadAuth/);
});

test('rejects successful result XDR spliced from an unrelated transaction', () => {
  const run = sample();
  run.ledger.transactions[1].resultXdr = run.ledger.transactions[0].resultXdr;
  assert.throws(() => verifyLedger(run), /do not match the successful result/);
});

test('rejects an RPC event ID inconsistent with the XDR event coordinate', () => {
  const run = sample();
  const ref = run.operator.credits[0].deposit;
  ref.eventId = `${ref.eventId.slice(0, 19)}-0000000001`;
  assert.throws(() => verifyLedger(run), /RPC event ID does not match/);
});

test('rejects replaying the same event with a different apparent RPC position', () => {
  const run = sample();
  const ref = structuredClone(run.operator.credits[0].deposit);
  const toid = BigInt(ref.eventId.slice(0, 19)) + 4096n;
  ref.eventId = `${String(toid).padStart(19, '0')}-0000000000`;
  run.operator.credits[1].deposit = ref;
  assert.throws(() => verifyLedger(run), /inconsistent RPC transaction position/);
});

test('rejects swapping valid deposit events between the approved W routes', () => {
  const run = sample();
  const [one, two] = run.operator.credits;
  [one.deposit, two.deposit] = [two.deposit, one.deposit];
  assert.throws(() => verifyLedger(run), /deposit transfer does not match the approved route/);
});

test('rejects a transfer from a substituted asset contract pin', () => {
  const run = sample();
  run.ledger.chain.xlmSac = run.ledger.chain.receivingContract;
  assert.throws(() => verifyLedger(run), /native XLM SAC/);
});

test('rejects a different amount attributed to the same funding event', () => {
  const run = sample();
  run.operator.accounting.movements[0].amountStroops = '99';
  assert.throws(() => verifyLedger(run), /wrong channel movement amount/);
});

test('rejects an otherwise consistent release envelope without receiver authority', () => {
  const run = sample();
  const release = run.ledger.transactions[2];
  replaceOperation(release, (op) => ({ ...op, auth: [] }));
  run.operator.accounting.release.transactionHash = release.hash;
  assert.throws(() => verifyLedger(run), /release invocation lacks the configured authority/);
});

test('rejects a close invoking another function despite a matching envelope hash', () => {
  const run = sample();
  const close = run.ledger.transactions.at(-1);
  const originalHash = close.hash;
  replaceOperation(close, (op) => ({
    ...op, hostFunction: xdr.HostFunction.hostFunctionTypeInvokeContract(
      new xdr.InvokeContractArgs({ ...op.hostFunction.value, functionName: 'settle' }),
    ),
  }));
  for (const movement of run.operator.accounting.movements) {
    if (movement.evidence.transactionHash === originalHash) movement.evidence.transactionHash = close.hash;
  }
  run.operator.accounting.closeTransactionHash = close.hash;
  assert.throws(() => verifyLedger(run), /expected close invocation/);
});

test('rejects channel Wasm bytes that disagree with the captured executable hash', () => {
  const run = sample();
  const record = run.ledger.entries.find(({ entryXdr }) => {
    const entry = xdr.LedgerEntryData.fromXDR(entryXdr, 'base64');
    return entry.type === 'contractCode' && Buffer.from(entry.value.hash.value).toString('hex') === run.ledger.channel.codeHash;
  });
  const { value } = xdr.LedgerEntryData.fromXDR(record.entryXdr, 'base64');
  record.entryXdr = xdr.LedgerEntryData.contractCode(new xdr.ContractCodeEntry({ ...value, code: Buffer.alloc(8) })).toXDR('base64');
  assert.throws(() => verifyLedger(run), /code bytes differ/);
});

test('rejects refund confirmation based on close alone without the treasury transfer claim', () => {
  const run = sample();
  run.operator.accounting.movements.pop();
  assert.throws(() => verifyLedger(run), /balance, payout or refund does not reconcile/);
});

test('rejects the zero residual claim if the captured SAC balance is nonzero', () => {
  const run = sample();
  const record = run.ledger.entries.at(-1);
  const { value } = xdr.LedgerEntryData.fromXDR(record.entryXdr, 'base64');
  const fields = value.val.map.map((entry) => entry.key.value !== 'amount' ? entry : new xdr.ScMapEntry({
    key: entry.key, val: xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: 0n, lo: 1n })),
  }));
  record.entryXdr = xdr.LedgerEntryData.contractData(new xdr.ContractDataEntry({ ...value, val: xdr.ScVal.scvMap(fields) })).toXDR('base64');
  assert.throws(() => verifyLedger(run), /balance, payout or refund does not reconcile/);
});
