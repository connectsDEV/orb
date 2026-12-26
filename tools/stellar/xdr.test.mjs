import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { Address, Networks, StrKey, Transaction, hash, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { CampaignBook } from './campaign.mjs';
import { buildSynthetic } from './fixtures/build-synthetic.mjs';
import { decodeTransfers, verifyLedger } from './xdr.mjs';

function replaceOperation(transaction, replace, sourceAccount) {
  const envelope = xdr.TransactionEnvelope.fromXDR(transaction.envelopeXdr, 'base64');
  const body = envelope.v1.tx;
  const [op] = body.operations;
  const updated = xdr.TransactionEnvelope.envelopeTypeTx(new xdr.TransactionV1Envelope({ ...envelope.v1,
    tx: new xdr.Transaction({ ...body, operations: [new xdr.Operation({ ...op,
      sourceAccount: sourceAccount ?? op.sourceAccount,
      body: xdr.OperationBody.invokeHostFunction(new xdr.InvokeHostFunctionOp(replace(op.body.value))),
    })] }),
  }));
  transaction.envelopeXdr = updated.toXDR('base64');
  transaction.hash = Buffer.from(new Transaction(updated, Networks.TESTNET).hash()).toString('hex');
}

const fixture = readFileSync(new URL('../../evidence/stellar-synthetic.json', import.meta.url), 'utf8');
const sample = () => JSON.parse(fixture);
const formatOnly = () => JSON.parse(readFileSync(new URL('../../evidence/synthetic.json', import.meta.url), 'utf8'));
const batchSample = () => buildSynthetic({ batchDeposits: true });

function replaceBatchAuthorization(run, replace) {
  const tx = run.ledger.transactions[0];
  replaceOperation(tx, (op) => ({ ...op, auth: replace(op.auth) }));
  for (const { deposit } of run.operator.credits) deposit.transactionHash = tx.hash;
}

function decodeBatch(run) {
  return decodeTransfers(run.ledger.chain, run.ledger.transactions[0], run.operator.credits.map(({ deposit }) => deposit));
}

function replaceReceiverAuthority(run, authority) {
  const record = run.ledger.entries[0];
  const { value } = xdr.LedgerEntryData.fromXDR(record.entryXdr, 'base64');
  const instance = value.val.value;
  const [config] = instance.storage;
  const val = xdr.ScVal.scvMap(config.val.value.map((entry) => entry.key.value === 'authority'
    ? new xdr.ScMapEntry({ key: entry.key, val: Address.fromString(authority).toScVal() }) : entry));
  record.entryXdr = xdr.LedgerEntryData.contractData(new xdr.ContractDataEntry({
    ...value, val: xdr.ScVal.scvContractInstance(new xdr.ScContractInstance({
      ...instance, storage: [new xdr.ScMapEntry({ key: config.key, val })],
    })),
  })).toXDR('base64');
}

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

test('rejects an otherwise consistent direct deposit envelope without sender authority', () => {
  const run = sample();
  const [tx] = run.ledger.transactions;
  replaceOperation(tx, (op) => ({ ...op, auth: [] }));
  run.operator.credits[0].deposit.transactionHash = tx.hash;
  assert.throws(() => verifyLedger(run), /deposit.*sender authority/);
});

test('does not treat the transaction source as the sender when an operation source is set', () => {
  const run = sample();
  const [tx, , release] = run.ledger.transactions;
  const [{ deposit }] = run.operator.credits;
  const otherSource = xdr.TransactionEnvelope.fromXDR(release.envelopeXdr, 'base64').v1.tx.sourceAccount;
  replaceOperation(tx, (op) => op, otherSource);
  deposit.transactionHash = tx.hash;
  assert.throws(() => decodeTransfers(run.ledger.chain, tx, [deposit]), /deposit.*sender authority/);

  const sender = Address.fromString('GARCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCFRVX').toScAddress();
  replaceOperation(tx, (op) => ({
    ...op, auth: op.auth.map(({ rootInvocation }) => new xdr.SorobanAuthorizationEntry({
      rootInvocation,
      credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(new xdr.SorobanAddressCredentials({
        address: sender, nonce: 1n, signatureExpirationLedger: 100, signature: xdr.ScVal.scvVoid(),
      })),
    })),
  }));
  deposit.transactionHash = tx.hash;
  const [movement] = decodeTransfers(run.ledger.chain, tx, [deposit]);
  assert.equal(movement.from, Address.fromScAddress(sender).toString());
});

test('credits symmetric XDR deposits in one transaction to their distinct campaigns', () => {
  const run = batchSample();
  const { credits, routes } = run.operator;
  const deposits = decodeBatch(run);
  assert.deepEqual(verifyLedger(run).transfers.slice(0, 2), deposits);
  assert.equal(deposits[0].transactionHash, deposits[1].transactionHash);
  assert.notEqual(deposits[0].eventId, deposits[1].eventId);
  using book = new CampaignBook(':memory:', {
    ...run.ledger.chain, routes, allowedSources: ['GARCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCFRVX'],
  });
  for (const [index, deposit] of deposits.entries()) {
    const { campaignId, routeId } = credits[index];
    assert.deepEqual(book.credit(deposit), { applied: true, campaignId, routeId, amountStroops: '1000' });
    assert.equal(book.credit(deposit).applied, false);
    assert.equal(book.balance(campaignId).availableStroops, '1000');
  }

  const ref = { ...credits[0].deposit };
  ref.eventId = `${String(BigInt(ref.eventId.slice(0, 19)) + 4096n).padStart(19, '0')}${ref.eventId.slice(19)}`;
  const [repositioned] = decodeTransfers(run.ledger.chain, run.ledger.transactions[0], [ref]);
  assert.throws(() => book.credit(repositioned), /Conflicting ledger event identity or coordinates/);
});

test('does not reuse one authorized call for a later identical XDR event', () => {
  const run = batchSample();
  const tx = run.ledger.transactions[0];
  const { value: meta } = xdr.TransactionMeta.fromXDR(tx.metaXdr, 'base64');
  const [operation] = meta.operations;
  const events = operation.events.concat(operation.events[0]);
  tx.metaXdr = xdr.TransactionMeta.v4(new xdr.TransactionMetaV4({
    ...meta, operations: [new xdr.OperationMetaV2({ ...operation, events })],
  })).toXDR('base64');
  const result = xdr.TransactionResult.fromXDR(tx.resultXdr, 'base64');
  const success = hash(new xdr.InvokeHostFunctionSuccessPreImage({ returnValue: meta.sorobanMeta.returnValue, events }).toXDR());
  tx.resultXdr = new xdr.TransactionResult({
    ...result, result: xdr.TransactionResultResult.txSuccess([xdr.OperationResult.opInner(
      xdr.OperationResultTr.invokeHostFunction(xdr.InvokeHostFunctionResult.invokeHostFunctionSuccess(success)))]),
  }).toXDR('base64');
  const first = run.operator.credits[0].deposit;
  const extra = { ...first, eventIndex: 2, eventId: `${first.eventId.slice(0, 19)}-0000000002` };
  assert.throws(() => decodeTransfers(run.ledger.chain, tx, [extra]), /deposit.*sender authority/);
});

test('rejects an otherwise authorized batch whose nested transfer authorization is missing', () => {
  const run = batchSample();
  replaceBatchAuthorization(run, ([{ credentials, rootInvocation }, second]) => [
    new xdr.SorobanAuthorizationEntry({
      credentials, rootInvocation: new xdr.SorobanAuthorizedInvocation({ ...rootInvocation, subInvocations: [] }),
    }),
    second,
  ]);
  assert.throws(() => decodeBatch(run), /deposit.*sender authority/);
});

test('matches batch authorization against the exact SAC function, sender, W destination and amount', () => {
  const variants = {
    contractAddress: (run) => Address.fromString(run.ledger.chain.receivingContract).toScAddress(),
    functionName: () => 'burn',
    sender: (run, [, to, amount]) => [Address.fromString(run.ledger.channel.recipient).toScVal(), to, amount],
    receiver: (run, [from, , amount]) => [from, Address.fromString(run.ledger.chain.receivingContract).toScVal(), amount],
    route: (run, [from, , amount], first) =>
      [from, first.rootInvocation.subInvocations[0].subInvocations[0].function.value.args[1], amount],
    amount: (run, [from, to]) => [from, to, nativeToScVal(999n, { type: 'i128' })],
  };
  for (const [variant, transform] of Object.entries(variants)) {
    const run = batchSample();
    replaceBatchAuthorization(run, ([first, { credentials, rootInvocation }]) => {
      const call = rootInvocation.function.value;
      const field = variant === 'contractAddress' || variant === 'functionName' ? variant : 'args';
      const fn = xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(new xdr.InvokeContractArgs({
        ...call, [field]: transform(run, call.args, first),
      }));
      return [first, new xdr.SorobanAuthorizationEntry({
        credentials, rootInvocation: new xdr.SorobanAuthorizedInvocation({ ...rootInvocation, function: fn }),
      })];
    });
    assert.throws(() => decodeBatch(run), /deposit.*sender authority/, variant);
  }
});

test('rejects batch event replay, swapped routes and a non-testnet network pin', () => {
  const run = batchSample();
  const [first, second] = run.operator.credits;
  assert.throws(() => decodeTransfers(run.ledger.chain, run.ledger.transactions[0], [first.deposit, first.deposit]),
    /SAC transfer reused/);
  [first.deposit, second.deposit] = [second.deposit, first.deposit];
  assert.throws(() => verifyLedger(run), /deposit transfer does not match the approved route/);
  run.ledger.chain.networkPassphrase = Networks.PUBLIC;
  assert.throws(() => decodeBatch(run), /expected a testnet receiver/);
});

test('rejects any overlap among allocation authority, campaign treasuries, recipient and commitment key', () => {
  const run = sample();
  const { channel } = run.ledger;
  const treasuries = run.operator.routes.map(({ treasury }) => treasury);
  const commitmentAccount = StrKey.encodeEd25519PublicKey(Buffer.from(channel.commitmentPublicKey, 'hex'));
  for (const account of [...treasuries, channel.recipient, commitmentAccount]) {
    const changed = sample();
    replaceReceiverAuthority(changed, account);
    assert.throws(() => verifyLedger(changed), /overlapping operator and channel roles/);
  }
  for (const account of [...treasuries, channel.recipient]) {
    const changed = sample();
    changed.ledger.channel.commitmentPublicKey = Buffer.from(StrKey.decodeEd25519PublicKey(account)).toString('hex');
    assert.throws(() => verifyLedger(changed), /overlapping operator and channel roles/);
  }
  for (const account of [...treasuries, commitmentAccount]) {
    const changed = sample();
    changed.ledger.channel.recipient = account;
    assert.throws(() => verifyLedger(changed), /overlapping operator and channel roles/);
  }
});

test('requires the v1 channel cap to equal the entire allocation', () => {
  for (const capStroops of ['99', '101']) {
    const run = sample();
    run.ledger.channel.capStroops = capStroops;
    assert.throws(() => verifyLedger(run), /invalid channel delay, cap or allocation/);
  }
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
