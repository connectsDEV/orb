import { readFileSync } from 'node:fs';
import { Account, Address, Keypair, Networks, Operation, SorobanDataBuilder, StrKey, TransactionBuilder, hash,
  nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { invocationArgs, xlmSac } from './ledger.mjs';
import { parameter } from './proof.mjs';

const b64 = value => value.toXDR('base64');
const hex = bytes => Buffer.from(bytes).toString('hex');
const ext = xdr.ExtensionPoint.v0();
const addr = value => Address.fromString(value).toScVal();
const scaddr = value => Address.fromString(value).toScAddress();
const sym = xdr.ScVal.scvSymbol;
const bytes = h => xdr.ScVal.scvBytes(Buffer.from(h, 'hex'));
const struct = values => xdr.ScVal.scvMap(Object.entries(values).map(([key, val]) => new xdr.ScMapEntry({key:sym(key), val})));
const i128 = value => nativeToScVal(value, {type:'i128'});
const proof = JSON.parse(readFileSync(new URL('./evidence/local.json', import.meta.url))).proof;
const numberHex = number => number.toString(16).padStart(64, '0');
const context = '12'.repeat(32);
const firstSix = Array.from({length:6}, (_, i) => numberHex(i + 1));
const scContract = name => new xdr.ContractId(StrKey.decodeContract(name));

function event(contract, topics, data) {
  return new xdr.ContractEvent({ext, contractId:scContract(contract), type:xdr.ContractEventType.contract,
    body:xdr.ContractEventBody.v0(new xdr.ContractEventV0({topics, data}))});
}

function invocation(contract, functionName, args) {
  return new xdr.InvokeContractArgs({contractAddress:scaddr(contract), functionName, args});
}

function auth(args, subInvocations = []) {
  return new xdr.SorobanAuthorizedInvocation({
    function:xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(args), subInvocations,
  });
}

const source = rootInvocation => new xdr.SorobanAuthorizationEntry({
  credentials:xdr.SorobanCredentials.sorobanCredentialsSourceAccount(), rootInvocation,
});

function envelope(signer, func, authorization, {network = Networks.TESTNET, memo, extraOperation = false} = {}) {
  const operation = Operation.invokeHostFunction({func, auth:authorization});
  const builder = new TransactionBuilder(new Account(signer.publicKey(), '1'), {fee:'100', networkPassphrase:network})
    .addOperation(operation).setTimebounds(10, 190).setSorobanData(new SorobanDataBuilder().setResourceFee('1000').build());
  if (memo) builder.addMemo(memo);
  if (extraOperation) builder.addOperation(operation);
  return builder.build();
}

function transaction(signer, func, authorization, settings = {}) {
  const tx = envelope(signer, func, authorization, settings);
  // Ephemeral keys and all resulting bytes remain in this offline test process.
  tx.sign(signer);
  return tx;
}

function evidence(tx, ledger, events, {committedEvents = events, changes = [], returnValue = xdr.ScVal.scvVoid(), feeCharged = 100n} = {}) {
  const success = hash(new xdr.InvokeHostFunctionSuccessPreImage({returnValue, events:committedEvents}).toXDR());
  const result = new xdr.TransactionResult({feeCharged, ext:xdr.TransactionResultExt.v0(),
    result:xdr.TransactionResultResult.txSuccess([xdr.OperationResult.opInner(xdr.OperationResultTr.invokeHostFunction(
      xdr.InvokeHostFunctionResult.invokeHostFunctionSuccess(success)))])});
  const fee = (stage, amount) => new xdr.TransactionEvent({stage,
    event:event(xlmSac, [sym('fee'), addr(tx.source)], i128(amount))});
  const fees = [fee(xdr.TransactionEventStage.transactionEventStageBeforeAllTxs, BigInt(tx.fee))];
  if (feeCharged < BigInt(tx.fee)) fees.push(fee(xdr.TransactionEventStage.transactionEventStageAfterAllTxs, feeCharged - BigInt(tx.fee)));
  const meta = xdr.TransactionMeta.v4(new xdr.TransactionMetaV4({ext, txChangesBefore:[], txChangesAfter:[],
    operations:[new xdr.OperationMetaV2({ext, events, changes})], events:fees, diagnosticEvents:[],
    sorobanMeta:new xdr.SorobanTransactionMetaV2({ext:xdr.SorobanTransactionMetaExt.v0(), returnValue}),
  }));
  return {hash:hex(tx.hash()), ledger, applicationOrder:1, envelopeXdr:b64(tx.toEnvelope()), resultXdr:b64(result), metaXdr:b64(meta)};
}

function participants() {
  const host = Keypair.random(), payer = Keypair.random();
  const pins = {
    contractId:StrKey.encodeContract(Buffer.alloc(32, 11)), codeHash:'22'.repeat(32), deployHash:'33'.repeat(32),
    host:host.publicKey(), author:Keypair.random().publicKey(), artist:Keypair.random().publicKey(),
  };
  return {pins, host, payer};
}

function meeting(parties, operation, overrides = {}) {
  const {pins, host, payer} = parties;
  const expected = operation === 'seal' ? {operation, context, firstSix, ...overrides} :
    {operation, context, finalCommitment:numberHex(7), outcome:2, proof, payer:payer.publicKey(), ...overrides};
  const args = invocationArgs(pins, expected);
  const call = invocation(pins.contractId, operation, args);
  const func = xdr.HostFunction.hostFunctionTypeInvokeContract(call);
  if (operation === 'seal') return {func, expected, signer:host, authorization:[source(auth(call))],
    events:[event(pins.contractId, [sym('sealed'), bytes(expected.context)], xdr.ScVal.scvVec(expected.firstSix.map(bytes)))]};
  const payouts = [[pins.author, 80000n], [pins.artist, 20000n]];
  const children = payouts.map(([to, amount]) => auth(invocation(xlmSac, 'transfer', [addr(expected.payer), addr(to), i128(amount)])));
  const events = payouts.map(([to, amount]) => event(xlmSac,
    [sym('transfer'), addr(expected.payer), addr(to), xdr.ScVal.scvString('native')], i128(amount)));
  events.push(event(pins.contractId, [sym('certified'), bytes(expected.context)],
    struct({final_commitment:bytes(expected.finalCommitment), outcome:xdr.ScVal.scvU32(expected.outcome)})));
  return {func, expected, signer:payer, authorization:[source(auth(call, children))], events};
}

function deployment(parties) {
  const {host, pins} = parties;
  // This is in-process transport input, not a deployed or retained WASM artifact.
  const wasm = Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]);
  const codeHash = hash(wasm);
  const contractIdPreimage = xdr.ContractIdPreimage.contractIdPreimageFromAddress(new xdr.ContractIdPreimageFromAddress({
    address:scaddr(host.publicKey()), salt:Buffer.alloc(32, 1),
  }));
  const idInput = xdr.HashIdPreimage.envelopeTypeContractId(new xdr.HashIdPreimageContractId({
    networkId:hash(Buffer.from(Networks.TESTNET)), contractIdPreimage,
  }));
  pins.contractId = StrKey.encodeContract(hash(idInput.toXDR()));
  pins.codeHash = hex(codeHash);
  const {alpha, beta, delta, gamma, ic} = JSON.parse(parameter('vk-contract.json'));
  const vk = struct({alpha:bytes(alpha), beta:bytes(beta), delta:bytes(delta), gamma:bytes(gamma), ic:xdr.ScVal.scvVec(ic.map(bytes))});
  const executable = xdr.ContractExecutable.contractExecutableWasm(codeHash);
  const create = new xdr.CreateContractArgsV2({contractIdPreimage, executable,
    constructorArgs:[addr(pins.host), addr(xlmSac), addr(pins.author), addr(pins.artist), vk],
  });
  const func = xdr.HostFunction.hostFunctionTypeCreateContractV2(create);
  const root = new xdr.SorobanAuthorizedInvocation({subInvocations:[],
    function:xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeCreateContractV2HostFn(create),
  });
  const tx = transaction(host, func, [source(root)]);
  const instance = xdr.LedgerEntryData.contractData(new xdr.ContractDataEntry({
    ext, contract:scaddr(pins.contractId), durability:xdr.ContractDataDurability.persistent,
    key:xdr.ScVal.scvLedgerKeyContractInstance(), val:xdr.ScVal.scvContractInstance(new xdr.ScContractInstance({
      executable, storage:struct({config:struct({artist:addr(pins.artist), author:addr(pins.author), host:addr(pins.host),
        vk, xlm_sac:addr(xlmSac)})}).map,
    })),
  }));
  const ledger = 11;
  const created = xdr.LedgerEntryChange.ledgerEntryCreated(new xdr.LedgerEntry({
    lastModifiedLedgerSeq:ledger, data:instance, ext:xdr.LedgerEntryExt.v0(),
  }));
  const record = evidence(tx, ledger, [], {changes:[created], returnValue:addr(pins.contractId)});
  pins.deployHash = record.hash;
  const code = xdr.LedgerEntryData.contractCode(new xdr.ContractCodeEntry({ext:xdr.ContractCodeEntryExt.v0(), hash:codeHash, code:wasm}));
  const accounts = [pins.host, pins.author, pins.artist].map(account => xdr.LedgerEntryData.account(new xdr.AccountEntry({
    accountId:xdr.AccountId.publicKeyTypeEd25519(StrKey.decodeEd25519PublicKey(account)),
    balance:10000000n, seqNum:1n, numSubEntries:0, inflationDest:null, flags:0, homeDomain:'',
    thresholds:Uint8Array.of(1, 1, 1, 1), signers:[], ext:xdr.AccountEntryExt.v0(),
  })));
  function ledgerEntries(keys) {
    return {latestLedger:15, entries:[instance, code, ...accounts].map((data, index) => ({
      key:keys[index], xdr:b64(data), lastModifiedLedgerSeq:11, ...(index < 2 ? {liveUntilLedgerSeq:30} : {}),
    }))};
  }
  return {record, instance, code, ledgerEntries};
}

export function withNodeTiming(record, nanoseconds, change = {}) {
  const meta = xdr.TransactionMeta.fromXDR(record.metaXdr, 'base64').value;
  const metric = new xdr.ContractEvent({ext, contractId:null, type:xdr.ContractEventType.diagnostic,
    body:xdr.ContractEventBody.v0(new xdr.ContractEventV0({topics:[sym('core_metrics'), sym('invoke_time_nsecs')],
      data:xdr.ScVal.scvU64(nanoseconds)}))});
  const diagnosticEvents = [new xdr.DiagnosticEvent({inSuccessfulContractCall:true, event:metric})];
  return {...record, metaXdr:b64(xdr.TransactionMeta.v4(new xdr.TransactionMetaV4({...meta, diagnosticEvents, ...change})))};
}

function rpcTransaction({hash:txHash, metaXdr:resultMetaXdr, ...rest}) {
  return {status:'SUCCESS', txHash, feeBump:false, resultMetaXdr, ...rest};
}

function rpcEvents(tx, events) {
  const toid = (BigInt(tx.ledger) << 32n) | (BigInt(tx.applicationOrder) << 12n);
  return events.map(({contractId, body}, index) => ({id:`${toid}-${index}`, txHash:tx.hash, ledger:tx.ledger,
    contractId:StrKey.encodeContract(contractId.value), type:'contract', topic:body.v0.topics.map(b64), value:b64(body.v0.data)}));
}

export { firstSix, proof, b64, envelope, auth, source, transaction, participants, deployment, meeting, evidence, event, rpcTransaction, rpcEvents };
