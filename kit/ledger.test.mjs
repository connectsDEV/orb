import assert from 'node:assert/strict';
import test from 'node:test';
import { Address, Networks, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { checkDeployment, corroborateLedger, invocationArgs, parseRelease, rpcClient, transactionEvidence,
  sameDeployment, validateConfirmed, validateDeployment, validateInvocation, xlmSac } from './ledger.mjs';
import { b64, deployment, envelope, event, evidence, firstSix, meeting, participants, proof, rpcEvents, rpcTransaction,
  source, transaction, withNodeTiming } from './ledger-fixture.mjs';

test('release metadata is separate, bounded and does not accept URLs or shared payout identities', () => {
  const {pins} = participants();
  const json = record => Buffer.from(JSON.stringify(record));
  assert.deepEqual(parseRelease(json(pins)), pins);
  assert.throws(() => parseRelease(json({...pins, rpc:'https://rpc.invalid/'})), /fields/);
  assert.throws(() => parseRelease(json({...pins, artist:pins.host})), /configuration/);
  assert.throws(() => parseRelease(json({...pins, contractId:xlmSac})), /configuration/);
  assert.throws(() => rpcClient('https://rpc.invalid/?token=nonsecret'), /HTTPS RPC URL/);
  assert.throws(() => rpcClient('http://rpc.invalid/'), /HTTPS RPC URL/);
});

test('seal preparation is scoped to exactly one ordinary authorized invocation', () => {
  const parties = participants();
  const {pins, payer} = parties;
  const {expected, signer, func, authorization} = meeting(parties, 'seal');
  const prepared = envelope(signer, func, authorization);
  assert.equal(validateInvocation(b64(prepared.toEnvelope()), pins, expected).source, pins.host);
  assert.throws(() => validateInvocation(b64(envelope(payer, func, authorization).toEnvelope()), pins, expected), /wrong signer/);
  assert.throws(() => validateInvocation(b64(envelope(signer, func, []).toEnvelope()), pins, expected), /authorization tree/);
  assert.throws(() => validateInvocation(b64(envelope(signer, func, authorization, {extraOperation:true}).toEnvelope()),
    pins, expected), /one ordinary/);
  assert.throws(() => validateInvocation(b64(prepared.toEnvelope()), pins, {...expected, context:'ff'.repeat(32)}), /invocation/);
  assert.throws(() => invocationArgs(pins, {...expected, firstSix:['ff'.repeat(32), ...firstSix.slice(1)]}), /noncanonical/);
});

test('only native source fees and exact refunds may accompany a confirmed split', () => {
  const parties = participants();
  const {pins} = parties;
  const {expected, signer, func, authorization, events} = meeting(parties, 'certify');
  const tx = transaction(signer, func, authorization);
  const record = evidence(tx, 13, events);
  const noRefund = evidence(tx, 13, events, {feeCharged:BigInt(tx.fee)});
  const check = receipt => validateConfirmed(receipt, pins, expected).transfers;
  assert.deepEqual(check(noRefund), check(record));
  const meta = xdr.TransactionMeta.fromXDR(record.metaXdr, 'base64').value;
  const [debit, refund] = meta.events;
  const changed = (contract, payer, amount) => new xdr.TransactionEvent({stage:debit.stage,
    event:event(contract, [xdr.ScVal.scvSymbol('fee'), Address.fromString(payer).toScVal()], nativeToScVal(amount, {type:'i128'}))});
  const bid = BigInt(tx.fee);
  for (const fees of [[], [debit], [refund, debit], [debit, refund, refund], [debit, debit],
    [changed(pins.contractId, tx.source, bid), refund], [changed(xlmSac, pins.artist, bid), refund],
    [changed(xlmSac, tx.source, bid + 1n), refund], [debit, new xdr.TransactionEvent({stage:refund.stage, event:events[0]})],
    [debit, new xdr.TransactionEvent({stage:refund.stage, event:changed(xlmSac, tx.source, 101n - bid).event})]]) {
    const altered = new xdr.TransactionMetaV4({ext:meta.ext, txChangesBefore:meta.txChangesBefore, txChangesAfter:meta.txChangesAfter,
      operations:meta.operations, events:fees, diagnosticEvents:meta.diagnosticEvents, sorobanMeta:meta.sorobanMeta});
    assert.throws(() => check({...record, metaXdr:b64(xdr.TransactionMeta.v4(altered))}), /fee events/);
  }
});

test('certification binds proof and exact payer-authorized atomic split', () => {
  const parties = participants();
  const {pins} = parties;
  const {expected, signer, func, authorization, events} = meeting(parties, 'certify');
  const tx = transaction(signer, func, authorization);
  const confirmed = evidence(tx, 13, events);
  assert.deepEqual(validateConfirmed(confirmed, pins, expected).transfers, [
    {from:expected.payer, to:pins.author, asset:xlmSac, amountStroops:'80000'},
    {from:expected.payer, to:pins.artist, asset:xlmSac, amountStroops:'20000'},
  ]);
  const root = authorization[0].rootInvocation;
  const smaller = new xdr.SorobanAuthorizedInvocation({function:root.function, subInvocations:root.subInvocations.slice(0, 1)});
  assert.throws(() => validateInvocation(b64(envelope(signer, func, [source(smaller)]).toEnvelope()), pins, expected), /authorization tree/);
  assert.throws(() => validateInvocation(confirmed.envelopeXdr, pins, {...expected, payer:pins.artist}), /outcome or payer/);
  assert.throws(() => validateInvocation(confirmed.envelopeXdr, pins, {...expected, outcome:3}), /invocation/);
  const altered = {...proof, pi_b:[['1', proof.pi_b[0][1]], ...proof.pi_b.slice(1)]};
  assert.throws(() => validateInvocation(confirmed.envelopeXdr, pins, {...expected, proof:altered}), /invocation/);
  assert.throws(() => validateConfirmed(evidence(tx, 13, events.slice(1), {committedEvents:events}), pins, expected), /successful result/);
  assert.throws(() => validateConfirmed(evidence(tx, 13, [events[1], events[0], events[2]]), pins, expected), /XLM split/);
  assert.throws(() => validateConfirmed(evidence(tx, 13, [...events, events[0]]), pins, expected), /certification event/);
  const wrongNetwork = transaction(signer, func, authorization, {network:Networks.PUBLIC});
  assert.throws(() => validateConfirmed({...evidence(wrongNetwork, 13, events), hash:confirmed.hash}, pins, expected), /signature/);
  assert.throws(() => transactionEvidence({...rpcTransaction(confirmed), feeBump:true}, confirmed.hash), /RPC transaction/);
});

test('deployment validates constructor trust and conflicts even when current data is partial', async () => {
  const parties = participants();
  const {pins} = parties;
  const {record, code, ledgerEntries} = deployment(parties);
  validateDeployment(record, pins);
  assert.throws(() => validateDeployment(record, {...pins, author:parties.payer.publicKey()}), /pinned deployment/);
  const request = (method, {keys} = {}) => ({
    getNetwork:{passphrase:Networks.TESTNET}, getHealth:{status:'healthy'}, getTransaction:rpcTransaction(record),
    getLedgerEntries:keys && ledgerEntries(keys),
  })[method];
  assert.deepEqual(await checkDeployment(request, pins), record);
  assert.equal(await checkDeployment((method, params) => {
    const result = request(method, params);
    if (method === 'getLedgerEntries') result.entries.pop();
    return result;
  }, pins), null);
  await assert.rejects(checkDeployment((method, params) => method === 'getNetwork'
    ? {passphrase:Networks.PUBLIC} : request(method, params), pins), /wrong RPC network/);
  const badCode = xdr.LedgerEntryData.contractCode(new xdr.ContractCodeEntry({...code.value, code:Buffer.from([1])}));
  await assert.rejects(checkDeployment((method, params) => {
    const result = request(method, params);
    if (method === 'getLedgerEntries') result.entries[1].xdr = b64(badCode);
    return result;
  }, pins), /wrong deployed WASM/);
});

test('ledger comparison accepts independent key permutations but not reordered history or changed effects', () => {
  const parties = participants();
  const {record, instance, ledgerEntries} = deployment(parties);
  const {entries} = ledgerEntries(['instance', 'code', 'host', 'author', 'artist']);
  const account = xdr.LedgerEntryData.fromXDR(entries[2].xdr, 'base64');
  const entry = (data, lastModifiedLedgerSeq) => new xdr.LedgerEntry({data, lastModifiedLedgerSeq, ext:xdr.LedgerEntryExt.v0()});
  const state = data => xdr.LedgerEntryChange.ledgerEntryState(entry(data, 9));
  const update = data => xdr.LedgerEntryChange.ledgerEntryUpdated(entry(data, 11));
  const instanceState = state(instance), instanceUpdate = update(instance);
  const accountState = state(account), accountUpdate = update(account);
  const removed = xdr.LedgerEntryChange.ledgerEntryRemoved(
    xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData(instance.value)));
  const operation = xdr.TransactionMeta.fromXDR(record.metaXdr, 'base64').value.operations[0];
  const observed = changes => withNodeTiming(record, 42n, {operations:[new xdr.OperationMetaV2({...operation, changes})]});
  const accounts = [accountState, accountUpdate];
  for (const last of [instanceUpdate, removed]) {
    const original = observed([instanceState, last, ...accounts]);
    assert.equal(sameDeployment(observed([...accounts, instanceState, last]), original), true);
    for (const changes of [[last, instanceState, ...accounts], [accountState, instanceState, last],
      [...accounts, instanceState, last, last], [...accounts, instanceState, accountUpdate],
      [...accounts, instanceState, xdr.LedgerEntryChange.ledgerEntryUpdated(entry(instance, 12))]]) {
      assert.equal(sameDeployment(observed(changes), original), false);
    }
  }
});

test('RPC retention gaps stay unavailable, but retained omissions and conflicting indexed events fail', async () => {
  const parties = participants();
  const {pins} = parties;
  const {record, ledgerEntries} = deployment(parties);
  const seal = meeting(parties, 'seal');
  const certify = meeting(parties, 'certify');
  const records = {deployment:record,
    seal:evidence(transaction(seal.signer, seal.func, seal.authorization), 12, seal.events),
    certify:evidence(transaction(certify.signer, certify.func, certify.authorization), 13, certify.events)};
  const observed = Object.values(records).map(rpcTransaction);
  const request = (method, params = {}) => {
    if (method === 'getNetwork') return {passphrase:Networks.TESTNET};
    if (method === 'getHealth') return {status:'healthy'};
    if (method === 'getTransaction') return observed.find(({txHash}) => txHash === params.hash);
    if (method === 'getLedgerEntries') return ledgerEntries(params.keys);
    if (method === 'getEvents') return {oldestLedger:10, latestLedger:13, events:params.startLedger === 12
      ? rpcEvents(records.seal, seal.events) : rpcEvents(records.certify, certify.events)};
    return null;
  };
  const check = rpc => corroborateLedger(rpc, pins, records, seal.events, certify.events);
  assert.equal(await check(request), true);
  const fromNode = change => (method, params) => method === 'getTransaction' && params.hash === records.seal.hash
    ? rpcTransaction(withNodeTiming(records.seal, 7419849n, change)) : request(method, params);
  assert.equal(await check(fromNode()), true);
  await assert.rejects(check(fromNode({events:[]})), /transaction differs/);
  await assert.rejects(check(fromNode({operations:[]})), /transaction differs/);
  await assert.rejects(check((method, params) => method === 'getTransaction'
    ? {...request(method, params), resultMetaXdr:'AAAA'} : request(method, params)));
  const missing = oldestLedger => (method, params) => method === 'getTransaction' && params.hash === records.seal.hash
    ? {status:'NOT_FOUND', oldestLedger, latestLedger:14} : request(method, params);
  assert.equal(await check(missing(13)), false);
  await assert.rejects(check(missing(11)), /absent from retained history/);
  const partial = (method, params) => method === 'getTransaction' && params.hash === records.certify.hash
    ? {...request(method, params), resultMetaXdr:undefined} : request(method, params);
  assert.equal(await check(partial), false);
  await assert.rejects(check((method, params) => {
    const result = request(method, params);
    if (method === 'getEvents') result.events[0].value = 'AAAAAA==';
    return result;
  }), /event topics or value/);
});
