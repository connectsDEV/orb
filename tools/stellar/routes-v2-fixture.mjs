import { Account, Address, Operation, SorobanDataBuilder, StrKey, TransactionBuilder, hash, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { makeCaptureRpc } from './fixtures/capture-rpc.mjs';
import { ROUTE_VERSION, TESTNET, XLM_SAC, wAddress } from './routes-v2.mjs';

// Synthetic SDK XDR only. No signers, secrets, RPC or executable transfers.
const hex = value => Buffer.from(value).toString('hex');
const b64 = value => value.toXDR('base64');
const ext = xdr.ExtensionPoint.v0();
const sym = xdr.ScVal.scvSymbol;
const vec = xdr.ScVal.scvVec;
const value = n => nativeToScVal(BigInt(n), { type: 'i128' });
const addr = a => Address.fromString(a).toScVal();
const sc = a => Address.fromString(a).toScAddress();
const account = n => StrKey.encodeEd25519PublicKey(Buffer.alloc(32, n));
const contract = n => StrKey.encodeContract(Buffer.alloc(32, n));
const map = fields => xdr.ScVal.scvMap(Object.keys(fields).sort().map(key => new xdr.ScMapEntry({ key: sym(key), val: fields[key] })));
const data = (address, key, val) => xdr.LedgerEntryData.contractData(new xdr.ContractDataEntry({ ext,
  contract: sc(address), key, val, durability: xdr.ContractDataDurability.persistent }));
const transfer = (from, to, units, tag, token) => new xdr.ContractEvent({ ext,
  contractId: new xdr.ContractId(StrKey.decodeContract(token)), type: xdr.ContractEventType.contract,
  body: xdr.ContractEventBody.v0(new xdr.ContractEventV0({
    topics: [sym('transfer'), addr(from), addr(to), xdr.ScVal.scvString('native')],
    data: tag === null ? value(units) : map({ amount: value(units), to_muxed_id: xdr.ScVal.scvU64(BigInt(tag)) }),
  })),
});
const call = (address, name, args) => new xdr.InvokeContractArgs({ contractAddress: sc(address), functionName: name, args });
const snapshot = (key, data, ledger) => ({ keyXdr: b64(key), entryXdr: b64(data), lastModifiedLedger: String(ledger) });
const contractSnapshot = (data, ledger) => snapshot(xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData(data.value)), data, ledger);

function transaction(ledger, source, invocation, events, { authCall = invocation, changes = [] } = {}) {
  const host = xdr.HostFunction.hostFunctionTypeInvokeContract(invocation);
  const rootInvocation = new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(authCall), subInvocations: [],
  });
  const auth = [new xdr.SorobanAuthorizationEntry({ credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(), rootInvocation })];
  const tx = new TransactionBuilder(new Account(source, String(ledger)), { fee: '100', networkPassphrase: TESTNET })
    .addOperation(Operation.invokeHostFunction({ func: host, auth })).setTimeout(0)
    .setSorobanData(new SorobanDataBuilder().setResourceFee('1000000').setResources(2000000, 2048, 4096).build()).build();
  const feeStroops = '1000100';
  const returnValue = xdr.ScVal.scvVoid();
  const success = hash(new xdr.InvokeHostFunctionSuccessPreImage({ returnValue, events }).toXDR());
  const result = new xdr.TransactionResult({ feeCharged: BigInt(feeStroops), ext: xdr.TransactionResultExt.v0(),
    result: xdr.TransactionResultResult.txSuccess([xdr.OperationResult.opInner(xdr.OperationResultTr.invokeHostFunction(
      xdr.InvokeHostFunctionResult.invokeHostFunctionSuccess(success)))]) });
  const meta = xdr.TransactionMeta.v4(new xdr.TransactionMetaV4({ ext, txChangesBefore: [], txChangesAfter: [],
    operations: [new xdr.OperationMetaV2({ ext, changes, events })],
    sorobanMeta: new xdr.SorobanTransactionMetaV2({ ext: xdr.SorobanTransactionMetaExt.v0(), returnValue }),
    events: [], diagnosticEvents: [],
  }));
  return { hash: hex(tx.hash()), ledger: String(ledger), envelopeXdr: b64(tx.toEnvelope()),
    resultXdr: b64(result), metaXdr: b64(meta), feeStroops };
}

export function routeFixture(epochByte) {
  const { run, config } = makeCaptureRpc();
  const [receiverInstance, receiverCode] = run.ledger.entries;
  const { pins: { receivingContract, authority, receiverCodeHash, treasury, routeId: treasuryRouteId, releaseId } } = config;
  const { treasury: otherTreasury, routeId: otherTreasuryRouteId } = config.routes[1];
  const resetAnchor = { ...config.pins.resetAnchor, ...(epochByte && { ledgerHash: epochByte.repeat(32) }) };
  const pins = { receivingContract, authority, receiverCodeHash, resetAnchor };
  const chain = ledger => ({ networkPassphrase: TESTNET, xlmSac: XLM_SAC, receivingContract, resetAnchor,
    evidenceLedger: String(ledger), evidenceLedgerHash: String(ledger) === resetAnchor.ledger
      ? resetAnchor.ledgerHash : hex(hash(Buffer.from(`offline route ledger ${ledger}`))) });
  const captured = (tx, entries = [], { position = 1n, eventIndex = 0, evidenceLedger = tx.ledger } = {}) => ({
    version: ROUTE_VERSION, chain: chain(evidenceLedger), transaction: tx, entries,
    coordinates: [{ transactionHash: tx.hash, scope: 'operation', operationIndex: 0, eventIndex,
      eventId: `${String((BigInt(tx.ledger) << 32n) | (position << 12n)).padStart(19, '0')}-${String(eventIndex).padStart(10, '0')}` }],
  });
  function deposit(ledger, from, to, units, { wrapper, signer = from, token = XLM_SAC, eventTag, position, shiftEvent = false } = {}) {
    const destination = sc(to);
    const tag = destination.type === 'scAddressTypeMuxedContract' ? destination.value.id.toString() : null;
    const receiver = tag === null ? to : StrKey.encodeContract(destination.value.contractId.value);
    const direct = call(token, 'transfer', [addr(from), addr(to), value(units)]);
    const events = [transfer(from, receiver, units, eventTag === undefined ? tag : eventTag, token)];
    // Negative control: alternate result and metadata, but identical envelope.
    if (shiftEvent) events.unshift(transfer(from, receiver, 1, null, contract(0x44)));
    return captured(transaction(ledger, signer, wrapper ? call(contract(0x77), 'forward', []) : direct,
      events, { authCall: direct }), [], { position, eventIndex: Number(shiftEvent) });
  }
  function release(ledger, { signer = authority, id = releaseId, tag = treasuryRouteId,
    to = treasury, units = 100n, receiverConfigLedger = Number(receiverInstance.lastModifiedLedger) } = {}) {
    const idVal = xdr.ScVal.scvBytes(Buffer.from(id, 'hex'));
    const marker = data(receivingContract, vec([sym('Released'), idVal]), xdr.ScVal.scvBool(true));
    const markerChange = xdr.LedgerEntryChange.ledgerEntryCreated(new xdr.LedgerEntry({ ext, data: marker, lastModifiedLedgerSeq: ledger }));
    return captured(transaction(ledger, signer, call(receivingContract, 'release', [idVal, xdr.ScVal.scvU64(BigInt(tag)), value(units)]),
      [transfer(receivingContract, to, units, null, XLM_SAC)], { changes: [markerChange] }),
    [{ ...receiverInstance, lastModifiedLedger: String(receiverConfigLedger) }, receiverCode, contractSnapshot(marker, ledger)],
    { evidenceLedger: Math.max(ledger, receiverConfigLedger) });
  }
  function balances(ledger, pool, first, second) {
    const poolData = data(XLM_SAC, vec([sym('Balance'), addr(receivingContract)]), map({ amount: value(pool),
      authorized: xdr.ScVal.scvBool(true), clawback: xdr.ScVal.scvBool(false) }));
    const cash = (address, balance) => {
      const accountId = sc(address).value;
      return snapshot(xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId })),
        xdr.LedgerEntryData.account(new xdr.AccountEntry({ accountId, balance: BigInt(balance), seqNum: 0n,
          numSubEntries: 0, inflationDest: null, flags: 0, homeDomain: '', thresholds: Buffer.alloc(4),
          signers: [], ext: xdr.AccountEntryExt.v0() })), ledger);
    };
    return { version: ROUTE_VERSION, chain: chain(ledger), entries: [contractSnapshot(poolData, ledger), cash(treasury, first),
      cash(otherTreasury, second)] };
  }
  return { pins, releaseId, treasury, treasuryRouteId, otherTreasury, otherTreasuryRouteId, sourceA: config.allowedSources[0],
    sourceB: account(0x77), foreignSource: account(0x88), foreignReceiver: contract(0x33), foreignSac: contract(0x44),
    w: id => wAddress(receivingContract, id), deposit, release, balances };
}
