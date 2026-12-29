import { createHash } from 'node:crypto';
import { Account, Address, Operation, SorobanDataBuilder, StrKey, TransactionBuilder, hash, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { buildSynthetic, openingEntries } from './build-synthetic.mjs';

const b64 = value => value.toXDR('base64');
const operation = tx => xdr.TransactionMeta.fromXDR(tx.metaXdr, 'base64').value.operations[0];
const ledgerDigest = sequence => createHash('sha256').update(`synthetic capture ledger ${sequence}`).digest('hex');

function snapshot(data, lastModifiedLedgerSeq) {
  return {keyXdr:b64(xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData(data.value))), entryXdr:b64(data),
    lastModifiedLedger:String(lastModifiedLedgerSeq)};
}

function snapshotBalance(tx, contract) {
  const address = b64(Address.fromString(contract).toScAddress());
  const {data, lastModifiedLedgerSeq} = operation(tx).changes.map(c => c.value).find(({data}) =>
    data?.type === 'contractData' && data.value.key.type === 'scvVec' && b64(data.value.contract) === address &&
    data.value.key.value[0]?.value === 'Balance');
  return snapshot(data, lastModifiedLedgerSeq);
}

// Test-only alternate histories: no signature, submission, or RPC server.
function settlementHistory({chain, channel}, close, entries, openedBalance, delayed) {
  const ext = xdr.ExtensionPoint.v0();
  const refundLedger = Number(close.ledger) + (delayed ? Number(channel.refundDelay) : 1);
  const effective = delayed ? refundLedger : Number(close.ledger);
  const payment = nativeToScVal(BigInt(channel.capStroops), {type:'i128'});
  const address = Address.fromString(channel.instance).toScAddress();
  const closeBody = xdr.TransactionEnvelope.fromXDR(close.envelopeXdr, 'base64').value.tx;
  const [payout, withdraw, closeEvent, refundPayment, refundEvent] = operation(close).events;
  function contractRecord(template, val) {
    const {contract, key, durability} = template.value;
    return xdr.LedgerEntryData.contractData(new xdr.ContractDataEntry({ext, contract, key, durability, val}));
  }
  function updated(data, ledger) {
    return xdr.LedgerEntryChange.ledgerEntryUpdated(new xdr.LedgerEntry({
      lastModifiedLedgerSeq:ledger, data, ext:xdr.LedgerEntryExt.v0(),
    }));
  }
  function modifyMap(map, field, val) {
    return map.map(entry => entry.key.value === field ? new xdr.ScMapEntry({key:entry.key, val}) : entry);
  }
  function modifyEvent(event, data) {
    return new xdr.ContractEvent({ext, contractId:event.contractId, type:event.type,
      body:xdr.ContractEventBody.v0(new xdr.ContractEventV0({topics:event.body.v0.topics, data}))});
  }
  function encode(ledger, source, functionName, args, events, changes) {
    const call = new xdr.InvokeContractArgs({contractAddress:address, functionName, args});
    const func = xdr.HostFunction.hostFunctionTypeInvokeContract(call);
    const auth = [new xdr.SorobanAuthorizationEntry({credentials:xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
      rootInvocation:new xdr.SorobanAuthorizedInvocation({
        function:xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(call), subInvocations:[],
      })})];
    const tx = new TransactionBuilder(new Account(source, String(ledger)), {fee:'100', networkPassphrase:chain.networkPassphrase})
      .addOperation(Operation.invokeHostFunction({func, auth})).setTimeout(0)
      .setSorobanData(new SorobanDataBuilder().setResourceFee('1000000').setResources(2000000, 2048, 4096).build()).build();
    const returnValue = xdr.ScVal.scvVoid();
    const success = hash(new xdr.InvokeHostFunctionSuccessPreImage({returnValue, events}).toXDR());
    const result = new xdr.TransactionResult({feeCharged:BigInt(close.feeStroops), ext:xdr.TransactionResultExt.v0(),
      result:xdr.TransactionResultResult.txSuccess([xdr.OperationResult.opInner(xdr.OperationResultTr.invokeHostFunction(
        xdr.InvokeHostFunctionResult.invokeHostFunctionSuccess(success)))])});
    const meta = xdr.TransactionMeta.v4(new xdr.TransactionMetaV4({ext, txChangesBefore:[], txChangesAfter:[],
      operations:[new xdr.OperationMetaV2({ext, events, changes})],
      sorobanMeta:new xdr.SorobanTransactionMetaV2({ext:xdr.SorobanTransactionMetaExt.v0(), returnValue}),
      events:[], diagnosticEvents:[],
    }));
    return {hash:Buffer.from(tx.hash()).toString('hex'), ledger:String(ledger), envelopeXdr:b64(tx.toEnvelope()),
      resultXdr:b64(result), metaXdr:b64(meta), feeStroops:close.feeStroops};
  }
  const [receiver, receiverCode, channelCode, finalInstance, marker, emptyBalance] = entries;
  const original = xdr.LedgerEntryData.fromXDR(finalInstance.entryXdr, 'base64');
  const instance = original.value.val.value;
  const effectiveVal = xdr.ScVal.scvU32(effective);
  const storage = delayed ? instance.storage.filter(entry => entry.key.value[0].value !== 'WithdrawnAmount')
    .map(entry => entry.key.value[0].value === 'CloseEffectiveAtLedger'
      ? new xdr.ScMapEntry({key:entry.key, val:effectiveVal}) : entry) : instance.storage;
  const instanceData = contractRecord(original,
    xdr.ScVal.scvContractInstance(new xdr.ScContractInstance({executable:instance.executable, storage})));
  const closeInstance = snapshot(instanceData, Number(close.ledger));
  const empty = xdr.LedgerEntryData.fromXDR(emptyBalance.entryXdr, 'base64');
  const partial = delayed ? null : contractRecord(empty,
    xdr.ScVal.scvMap(modifyMap(empty.value.val.value, 'amount', refundPayment.body.v0.data)));
  const closingBalance = delayed ? openedBalance : snapshot(partial, Number(close.ledger));
  const closed = delayed
    ? encode(Number(close.ledger), channel.treasury, 'close_start', [],
      [modifyEvent(closeEvent, xdr.ScVal.scvMap(modifyMap(closeEvent.body.v0.data.value, 'effective_at_ledger', effectiveVal)))],
      [updated(instanceData, Number(close.ledger))])
    : encode(Number(close.ledger), channel.recipient, 'close', closeBody.operations[0].body.value.hostFunction.value.args,
      [payout, withdraw, closeEvent], [updated(instanceData, Number(close.ledger)), updated(partial, Number(close.ledger))]);
  const refund = encode(refundLedger, channel.treasury, 'refund', [],
    delayed ? [modifyEvent(refundPayment, payment),
      modifyEvent(refundEvent, xdr.ScVal.scvMap(modifyMap(refundEvent.body.v0.data.value, 'amount', payment)))]
      : [refundPayment, refundEvent], [updated(empty, refundLedger)]);
  const base = [receiver, receiverCode, channelCode, closeInstance, marker];
  return {closed, refund, closing:[...base, closingBalance], refunded:[...base, snapshot(empty, refundLedger)]};
}

/** Test-only JSON-RPC request seam. Each requestFor(kind) reads that stage's snapshot and common transaction history. */
export function makeCaptureRpc({run = buildSynthetic(), overrides = {}, settlement = 'immediate'} = {}) {
  const {chain, channel, transactions, entries} = run.ledger;
  const {credits, routes, accounting} = run.operator;
  const [receiverInstance, receiverCode, , , marker] = entries;
  const receiverCodeHash = Buffer.from(xdr.LedgerEntryData.fromXDR(receiverCode.entryXdr, 'base64').value.hash.value).toString('hex');
  const allowedSources = [...new Set(credits.map(({deposit}) => {
    const tx = transactions.find(t => t.hash === deposit.transactionHash);
    return Address.fromScAddress(operation(tx).events[deposit.eventIndex].body.v0.topics[1].value).toString();
  }))];
  const openTx = transactions.find(tx => tx.hash === accounting.movements[0].evidence.transactionHash);
  const openEnvelope = xdr.TransactionEnvelope.fromXDR(openTx.envelopeXdr, 'base64').value;
  const constructor = openEnvelope.tx.operations[0].body.value.hostFunction.value;
  const salt = Buffer.from(constructor.contractIdPreimage.value.salt.value).toString('hex');
  const config = {pins:{...channel, networkPassphrase:chain.networkPassphrase, xlmSac:chain.xlmSac,
    receivingContract:chain.receivingContract, resetAnchor:chain.resetAnchor, authority:StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 0x66)),
    receiverCodeHash, campaignId:accounting.campaignId, routeId:routes[0].routeId, releaseId:run.manifest.runId},
  routes, allowedSources, depositStroops:credits[0].amountStroops, salt};
  const hashes = {'deposit-a':credits[0].deposit.transactionHash, 'deposit-b':credits[1].deposit.transactionHash,
    release:accounting.release.transactionHash, open:accounting.movements[0].evidence.transactionHash, close:accounting.closeTransactionHash};
  const snapshots = {'deposit-a':[receiverInstance, receiverCode], 'deposit-b':[receiverInstance, receiverCode],
    release:[receiverInstance, receiverCode, marker], open:[receiverInstance, receiverCode, marker, ...openingEntries(run),
      snapshotBalance(openTx, chain.xlmSac)], close:entries};
  const refs = [...credits.map(c => c.deposit), accounting.release, ...accounting.movements.map(m => m.evidence)];
  const byHash = new Map(transactions.map(tx => [tx.hash, tx]));
  if (settlement !== 'immediate') {
    const delayed = settlement === 'delayed';
    const {closed, refund, closing, refunded} = settlementHistory(run.ledger, byHash.get(hashes.close), entries,
      snapshots.open.at(-1), delayed);
    byHash.delete(hashes.close);
    refs.splice(-2);
    delete hashes.close;
    delete snapshots.close;
    const closeKind = delayed ? 'close_start' : 'close';
    hashes[closeKind] = closed.hash;
    snapshots[closeKind] = closing;
    hashes.refund = refund.hash;
    snapshots.refund = refunded;
    byHash.set(closed.hash, closed);
    byHash.set(refund.hash, refund);
    for (const tx of delayed ? [refund] : [closed, refund]) {
      const toid = (BigInt(tx.ledger) << 32n) | (1n << 12n);
      refs.push({transactionHash:tx.hash, eventIndex:0, eventId:`${String(toid).padStart(19, '0')}-0000000000`});
    }
  }
  const events = refs.map(ref => {
    const tx = byHash.get(ref.transactionHash);
    const event = operation(tx).events[ref.eventIndex];
    return {id:ref.eventId, type:'contract', ledger:Number(tx.ledger), ledgerClosedAt:'2026-12-27T00:00:00Z',
      transactionIndex:1, operationIndex:0, contractId:StrKey.encodeContract(event.contractId.value), txHash:tx.hash,
      topic:event.body.v0.topics.map(b64), value:b64(event.body.v0.data)};
  });
  function requestFor(kind) {
    const oldestLedger = Number(chain.resetAnchor.ledger);
    const latestLedger = Number(byHash.get(hashes[kind]).ledger);
    function result(method, params) {
      switch (method) {
        case 'getNetwork': return {passphrase:chain.networkPassphrase, protocolVersion:26};
        case 'getHealth': return {status:'healthy', oldestLedger, latestLedger, ledgerRetentionWindow:latestLedger - oldestLedger + 1};
        case 'getLedgers': {
          const sequence = params.startLedger;
          const hash = sequence === oldestLedger ? chain.resetAnchor.ledgerHash : ledgerDigest(sequence);
          const ledgers = sequence >= oldestLedger && sequence <= latestLedger ? [{sequence, hash}] : [];
          return {oldestLedger, latestLedger, ledgers};
        }
        case 'getTransaction': {
          const tx = byHash.get(params.hash);
          if (!tx || Number(tx.ledger) > latestLedger) return {status:'NOT_FOUND', oldestLedger, latestLedger};
          return {status:'SUCCESS', ledger:Number(tx.ledger), txHash:tx.hash, createdAt:1798329600, feeBump:false, applicationOrder:1,
            envelopeXdr:tx.envelopeXdr, resultXdr:tx.resultXdr, resultMetaXdr:tx.metaXdr, oldestLedger, latestLedger};
        }
        case 'getEvents': {
          const selected = events.filter(e => e.ledger <= latestLedger && e.ledger >= params.startLedger && e.ledger < params.endLedger &&
            params.filters.some(f => f.contractIds.includes(e.contractId))).slice(0, params.pagination.limit);
          return {events:selected, oldestLedger, latestLedger, cursor:selected.at(-1)?.id ?? ''};
        }
        case 'getLedgerEntries': return {latestLedger, entries:snapshots[kind].filter(e => params.keys.includes(e.keyXdr))
          .map(e => ({key:e.keyXdr, xdr:e.entryXdr, lastModifiedLedgerSeq:Number(e.lastModifiedLedger)}))};
        default: throw new Error(`Unexpected synthetic RPC method: ${method}`);
      }
    }
    return async (method, params) => {
      const response = result(method, params);
      return overrides[method] ? overrides[method](response, params, kind) : response;
    };
  }
  return {run, config, hashes, requestFor};
}
