import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { Account, Address, Asset, Networks, Operation, SorobanDataBuilder, StrKey, TransactionBuilder, hash, nativeToScVal, xdr } from '@stellar/stellar-sdk';

// Deliberately unsigned and never executed. The marker WASM blobs distinguish synthetic code pins.
const networkPassphrase = Networks.TESTNET;
const networkId = hash(Buffer.from(networkPassphrase));
const xlm = Asset.native().contractId(networkPassphrase);
const template = readFileSync(new URL('../../../evidence/synthetic.json', import.meta.url), 'utf8');
const b64 = (value) => value.toXDR('base64');
const hex = (value) => Buffer.from(value).toString('hex');
const fill = (byte) => Buffer.alloc(32, byte);
const g = (byte) => StrKey.encodeEd25519PublicKey(fill(byte));
const scAddress = (value) => Address.fromString(value).toScAddress();
const addr = (value) => xdr.ScVal.scvAddress(scAddress(value));
const sym = xdr.ScVal.scvSymbol;
const vec = (...entries) => xdr.ScVal.scvVec(entries);
const i128 = (value) => nativeToScVal(value, { type: 'i128' });
const u64 = xdr.ScVal.scvU64;
const u32 = xdr.ScVal.scvU32;
const bytes = xdr.ScVal.scvBytes;
const map = (entries) => xdr.ScVal.scvMap(entries.map(([key, val]) => new xdr.ScMapEntry({ key, val })));
const struct = (object) => map(Object.keys(object).sort().map((key) => [sym(key), object[key]]));
const enumStorage = (object) => map(Object.keys(object).sort().map((key) => [vec(sym(key)), object[key]]));
const ext = xdr.ExtensionPoint.v0();
const durable = xdr.ContractDataDurability.persistent;
const voidVal = xdr.ScVal.scvVoid();
const receiver = StrKey.encodeContract(fill(0x11));
const sponsor = g(0x22);
const treasury = g(0x33);
const secondTreasury = g(0x44);
const recipient = g(0x55);
const authority = g(0x66);
const commitmentKey = fill(0xdd);
const routeA = 1n;
const routeB = (1n << 64n) - 1n;
const funded = 100n;
const payout = 37n;
const refund = funded - payout;
const delay = 50;
const originalLedgers = { first: 90, second: 91, release: 92, open: 93, close: 94 };
const markerWasm = (marker) => Buffer.from(`0061736d01000000000201${marker}`, 'hex');
const receiverCode = markerWasm('52');
const channelCode = markerWasm('43');
const preimage = salt => xdr.ContractIdPreimage.contractIdPreimageFromAddress(new xdr.ContractIdPreimageFromAddress({
  address: scAddress(treasury), salt,
}));
const channelId = contractIdPreimage => StrKey.encodeContract(hash(xdr.HashIdPreimage.envelopeTypeContractId(
  new xdr.HashIdPreimageContractId({ networkId, contractIdPreimage })).toXDR()));

function event(contract, topics, data) {
  return new xdr.ContractEvent({ ext, contractId: new xdr.ContractId(StrKey.decodeContract(contract)), type: xdr.ContractEventType.contract,
    body: xdr.ContractEventBody.v0(new xdr.ContractEventV0({ topics, data })) });
}
function transfer(from, to, amount, route) {
  return event(xlm, [sym('transfer'), addr(from), addr(to), xdr.ScVal.scvString('native')], route === undefined
    ? i128(amount) : struct({ amount: i128(amount), to_muxed_id: u64(route) }));
}
const invoke = (contract, functionName, args = []) => xdr.HostFunction.hostFunctionTypeInvokeContract(
  new xdr.InvokeContractArgs({ contractAddress: scAddress(contract), functionName, args }));
const w = (route) => xdr.ScVal.scvAddress(xdr.ScAddress.scAddressTypeMuxedContract(new xdr.MuxedContract({
  id: route, contractId: new xdr.ContractId(StrKey.decodeContract(receiver)),
})));
const storageKey = xdr.ScVal.scvLedgerKeyContractInstance();
const receiverConfig = struct({ config: struct({ authority: addr(authority), xlm_sac: addr(xlm),
  routes: map([[u64(routeA), addr(treasury)], [u64(routeB), addr(secondTreasury)]]) }) });
const channelStorage = {
  CommitmentKey: bytes(commitmentKey), From: addr(treasury), RefundWaitingPeriod: u32(delay), To: addr(recipient), Token: addr(xlm),
};

function data(contract, key, val) {
  return xdr.LedgerEntryData.contractData(new xdr.ContractDataEntry({
    ext, contract: scAddress(contract), key, durability: durable, val,
  }));
}
function instance(contract, code, storage) {
  return data(contract, storageKey, xdr.ScVal.scvContractInstance(new xdr.ScContractInstance({
    executable: xdr.ContractExecutable.contractExecutableWasm(hash(code)), storage: storage.map,
  })));
}
function codeEntry(code) {
  return xdr.LedgerEntryData.contractCode(new xdr.ContractCodeEntry({ ext: xdr.ContractCodeEntryExt.v0(), hash: hash(code), code }));
}
function balance(contract, amount) {
  return data(xlm, vec(sym('Balance'), addr(contract)), struct({ amount: i128(amount),
    authorized: xdr.ScVal.scvBool(true), clawback: xdr.ScVal.scvBool(false) }));
}
function snapshot(data, lastModifiedLedger) {
  const key = data.type === 'contractCode'
    ? xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: data.value.hash }))
    : xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData(data.value));
  return { keyXdr: b64(key), entryXdr: b64(data), lastModifiedLedger: String(lastModifiedLedger) };
}
function change(kind, data, lastModifiedLedgerSeq) {
  return xdr.LedgerEntryChange[kind](new xdr.LedgerEntry({ data, lastModifiedLedgerSeq, ext: xdr.LedgerEntryExt.v0() }));
}

export function openingEntries(run) {
  const channel = run?.ledger.channel.instance ?? channelId(preimage(fill(0x99)));
  const openRef = run?.operator.accounting.movements[0].evidence;
  const ledger = openRef ? Number(run.ledger.transactions.find(tx => tx.hash === openRef.transactionHash).ledger) : originalLedgers.open;
  return [
    snapshot(codeEntry(channelCode), 88),
    snapshot(instance(channel, channelCode, enumStorage(channelStorage)), ledger),
  ];
}
const feeStroops = '1000100';
function authorizedInvocation(func, subInvocations = []) {
  const authorizedFunction = func.type === 'hostFunctionTypeInvokeContract'
    ? xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(func.value)
    : xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeCreateContractV2HostFn(func.value);
  return new xdr.SorobanAuthorizedInvocation({ function: authorizedFunction, subInvocations });
}

const sourceAuthorization = (rootInvocation) => new xdr.SorobanAuthorizationEntry({
  credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(), rootInvocation,
});

function transaction(ledgerSequence, source, func, events, changes = [], returnValue = voidVal,
  auth = [sourceAuthorization(authorizedInvocation(func))]) {
  const tx = new TransactionBuilder(new Account(source, String(ledgerSequence)), { fee: '100', networkPassphrase })
    .addOperation(Operation.invokeHostFunction({ func, auth })).setTimeout(0)
    .setSorobanData(new SorobanDataBuilder().setResourceFee('1000000').setResources(2000000, 2048, 4096).build()).build();
  const successHash = hash(new xdr.InvokeHostFunctionSuccessPreImage({ returnValue, events }).toXDR());
  const result = new xdr.TransactionResult({ feeCharged: BigInt(feeStroops), ext: xdr.TransactionResultExt.v0(),
    result: xdr.TransactionResultResult.txSuccess([xdr.OperationResult.opInner(xdr.OperationResultTr.invokeHostFunction(
      xdr.InvokeHostFunctionResult.invokeHostFunctionSuccess(successHash)))]) });
  const meta = xdr.TransactionMeta.v4(new xdr.TransactionMetaV4({ ext, txChangesBefore: [], txChangesAfter: [],
    operations: [new xdr.OperationMetaV2({ ext, changes, events })],
    sorobanMeta: new xdr.SorobanTransactionMetaV2({ ext: xdr.SorobanTransactionMetaExt.v0(), returnValue }),
    events: [], diagnosticEvents: [],
  }));
  return { hash: hex(tx.hash()), ledger: String(ledgerSequence), envelopeXdr: b64(tx.toEnvelope()),
    resultXdr: b64(result), metaXdr: b64(meta), feeStroops };
}
function ref(transaction, eventIndex) {
  // RPC's TOID uses ledger sequence, one-based transaction index, and zero-based operation index.
  const toid = (BigInt(transaction.ledger) << 32n) | (1n << 12n);
  return { transactionHash: transaction.hash,
    eventId: `${String(toid).padStart(19, '0')}-${String(eventIndex).padStart(10, '0')}`,
    scope: 'operation', operationIndex: 0, eventIndex };
}

export function buildSynthetic({ batchDeposits = false, residual = 0n, releaseId, salt = '99'.repeat(32), ledgerOffset = 0,
  receiverOpeningBalance = 0n } = {}) {
  const evidence = JSON.parse(template);
  const { ledger, operator, manifest } = evidence;
  if (releaseId !== undefined) manifest.runId = releaseId;
  const ledgerAt = Object.fromEntries(Object.entries(originalLedgers).map(([stage, n]) => [stage, n + ledgerOffset]));
  const contractIdPreimage = preimage(Buffer.from(salt, 'hex'));
  const channel = channelId(contractIdPreimage);
  const closedInstance = instance(channel, channelCode, enumStorage({ ...channelStorage,
    CloseEffectiveAtLedger: u32(ledgerAt.close), WithdrawnAmount: i128(payout) }));
  const firstBalance = receiverOpeningBalance + 1000n, depositedBalance = firstBalance + 1000n;
  const initialChange = receiverOpeningBalance === 0n ? 'ledgerEntryCreated' : 'ledgerEntryUpdated';
  const depositCall = (route) => invoke(xlm, 'transfer', [addr(sponsor), w(route), i128(1000n)]);
  const depositEvent = (route) => transfer(sponsor, receiver, 1000n, route);
  let deposits;
  let coordinates;
  if (batchDeposits) {
    const batcher = StrKey.encodeContract(fill(0x77));
    const batchCall = invoke(batcher, 'batch');
    const innerCall = invoke(batcher, 'forward');
    // One deposit is below two authorization frames; the other is an independent auth root.
    const auth = [
      sourceAuthorization(authorizedInvocation(batchCall,
        [authorizedInvocation(innerCall, [authorizedInvocation(depositCall(routeA))])])),
      sourceAuthorization(authorizedInvocation(depositCall(routeB))),
    ];
    const batch = transaction(ledgerAt.first, sponsor, batchCall, [depositEvent(routeA), depositEvent(routeB)],
      [change(initialChange, balance(receiver, depositedBalance), ledgerAt.first)], voidVal, auth);
    deposits = [batch];
    coordinates = [ref(batch, 0), ref(batch, 1)];
  } else {
    const first = transaction(ledgerAt.first, sponsor, depositCall(routeA), [depositEvent(routeA)],
      [change(initialChange, balance(receiver, firstBalance), ledgerAt.first)]);
    const second = transaction(ledgerAt.second, sponsor, depositCall(routeB), [depositEvent(routeB)],
      [change('ledgerEntryUpdated', balance(receiver, depositedBalance), ledgerAt.second)]);
    deposits = [first, second];
    coordinates = [ref(first, 0), ref(second, 0)];
  }
  const allocationId = bytes(Buffer.from(manifest.runId, 'hex'));
  const marked = data(receiver, vec(sym('Released'), allocationId), xdr.ScVal.scvBool(true));
  const release = transaction(ledgerAt.release, authority,
    invoke(receiver, 'release', [allocationId, u64(routeA), i128(funded)]),
    [transfer(receiver, treasury, funded)], [change('ledgerEntryCreated', marked, ledgerAt.release),
      change('ledgerEntryUpdated', balance(receiver, depositedBalance - funded), ledgerAt.release)]);
  const open = transaction(ledgerAt.open, treasury, xdr.HostFunction.hostFunctionTypeCreateContractV2(new xdr.CreateContractArgsV2({
    contractIdPreimage, executable: xdr.ContractExecutable.contractExecutableWasm(hash(channelCode)),
    constructorArgs: [addr(xlm), addr(treasury), bytes(commitmentKey), addr(recipient), i128(funded), u32(delay)],
  })), [transfer(treasury, channel, funded), event(channel, [sym('open')], struct({ amount: i128(funded),
    commitment_key: bytes(commitmentKey), from: addr(treasury), refund_waiting_period: u32(delay), to: addr(recipient), token: addr(xlm),
  }))], [change('ledgerEntryCreated', instance(channel, channelCode, enumStorage(channelStorage)), ledgerAt.open),
    change('ledgerEntryCreated', balance(channel, funded), ledgerAt.open)], addr(channel));
  const close = transaction(ledgerAt.close, recipient, invoke(channel, 'close', [i128(payout), bytes(Buffer.alloc(64))]), [
    transfer(channel, recipient, payout), event(channel, [sym('withdraw')], struct({ amount: i128(payout), to: addr(recipient) })),
    event(channel, [sym('close')], struct({ effective_at_ledger: u32(ledgerAt.close) })),
    transfer(channel, treasury, refund), event(channel, [sym('refund')], struct({ amount: i128(refund), from: addr(treasury) })),
  ], [change('ledgerEntryUpdated', closedInstance, ledgerAt.close), change('ledgerEntryUpdated', balance(channel, residual), ledgerAt.close)]);

  Object.assign(ledger.chain, { networkPassphrase, xlmSac: xlm, receivingContract: receiver });
  if (ledgerOffset) ledger.chain.evidenceLedger = String(Number(ledger.chain.evidenceLedger) + ledgerOffset);
  Object.assign(ledger.channel, { instance: channel, codeHash: hex(hash(channelCode)), treasury, recipient,
    commitmentPublicKey: hex(commitmentKey), refundDelay: String(delay), capStroops: String(funded) });
  ledger.transactions = [...deposits, release, open, close];
  ledger.entries = [snapshot(instance(receiver, receiverCode, receiverConfig), 89), snapshot(codeEntry(receiverCode), 88),
    snapshot(codeEntry(channelCode), 88), snapshot(closedInstance, ledgerAt.close), snapshot(marked, ledgerAt.release),
    snapshot(balance(channel, 0n), ledgerAt.close)];
  operator.routes[0].treasury = treasury;
  operator.routes[1].treasury = secondTreasury;
  for (const [index, credit] of operator.credits.entries()) {
    credit.amountStroops = '1000';
    credit.deposit = coordinates[index];
  }
  Object.assign(operator.accounting, { release: ref(release, 0), closeTransactionHash: close.hash,
    movements: [
      { kind: 'funding', amountStroops: String(funded), evidence: ref(open, 0) },
      { kind: 'payout', amountStroops: String(payout), evidence: ref(close, 0) },
      { kind: 'refund', amountStroops: String(refund), evidence: ref(close, 3) },
    ] });
  return evidence;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  writeFileSync(new URL('../../../evidence/stellar-synthetic.json', import.meta.url), `${JSON.stringify(buildSynthetic(), null, 2)}\n`);
}
