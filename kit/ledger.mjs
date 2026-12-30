import { readFileSync } from 'node:fs';
import { Address, Keypair, Networks, StrKey, Transaction, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { parameter, sha256 } from './proof.mjs';
import { exact } from './verify.mjs';

export const networkPassphrase = Networks.TESTNET;
export const xlmSac = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';
export const transactionFields = ['hash', 'ledger', 'applicationOrder', 'envelopeXdr', 'resultXdr', 'metaXdr'];
const releaseFields = ['contractId', 'codeHash', 'deployHash', 'host', 'author', 'artist'];
const digest = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const ledgerNumber = value => Number.isInteger(value) && value > 0 && value <= 0x7fffffff;
const txIndex = value => Number.isInteger(value) && value > 0 && value <= 0xfffff;
const account = value => typeof value === 'string' && StrKey.isValidEd25519PublicKey(value);
const hex = bytes => Buffer.from(bytes).toString('hex');
const base64 = value => value.toXDR('base64');
const equal = (left, right) => left != null && right != null && base64(left) === base64(right);
const symbol = xdr.ScVal.scvSymbol;
const address = value => Address.fromString(value).toScVal();
const bytes = value => xdr.ScVal.scvBytes(Buffer.from(value, 'hex'));
const map = entries => xdr.ScVal.scvMap(entries.map(([key, val]) => new xdr.ScMapEntry({key:symbol(key), val})));
const vector = xdr.ScVal.scvVec;
const u32 = xdr.ScVal.scvU32;
const i128 = amount => nativeToScVal(amount, {type:'i128'});
const scalarModulus = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
const baseModulus = 21888242871839275222246405745257275088696311157297823662689037894645226208583n;
const receiptXdrLimit = 256 * 1024;
 export const recipients = pins => [[pins.author, 80000n], [pins.artist, 20000n]];

function requireThat(condition, message) {
  if (!condition) throw new Error(`Stellar evidence: ${message}.`);
}

function arm(value, type) {
  requireThat(value?.type === type, `expected ${type}`);
  return value.value;
}

function decode(type, encoded, limit = receiptXdrLimit) {
  requireThat(typeof encoded === 'string' && encoded.length > 0 && encoded.length <= limit, 'malformed XDR size');
  const parsed = type.fromXDR(encoded, 'base64');
  requireThat(base64(parsed) === encoded, 'noncanonical XDR encoding');
  return parsed;
}

export function parseRelease(bytes) {
  requireThat(bytes.length <= 4096, 'release configuration too large');
   return validateRelease(JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(bytes)));
 }
 
 export function validateRelease(pins) {
   exact(pins, releaseFields);
  requireThat(typeof pins.contractId === 'string' && StrKey.isValidContract(pins.contractId) && pins.contractId !== xlmSac &&
    digest(pins.codeHash) && digest(pins.deployHash) && account(pins.host) && account(pins.author) && account(pins.artist) &&
    new Set([pins.host, pins.author, pins.artist]).size === 3, 'invalid release configuration');
   return Object.freeze(Object.fromEntries(releaseFields.map(key => [key, pins[key]])));
}

export function loadRelease(path = process.env.BAGLE_RELEASE_CONFIG) {
  return path ? parseRelease(readFileSync(path)) : null;
}

export function rpcClient(endpoint) {
  const url = new URL(endpoint);
  requireThat(url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash,
    'supply an HTTPS RPC URL without credentials, query, or fragment');
  let id = 0;
  return async (method, params = {}) => {
    const nonce = ++id;
    let message;
    try {
      const response = await fetch(url, {method:'POST', redirect:'error', signal:AbortSignal.timeout(5000),
        headers:{'Content-Type':'application/json'}, body:JSON.stringify({jsonrpc:'2.0', id:nonce, method, params})});
      if (!response.ok) return null;
      message = await response.json();
    } catch (error) {
      if (error instanceof TypeError || error instanceof SyntaxError || error.name === 'TimeoutError') return null;
      throw error;
    }
    return message?.id === nonce && message.jsonrpc === '2.0' && !message.error ? message.result ?? null : null;
  };
}

function point(coordinates) {
  return bytes(coordinates.map(value => {
    requireThat(typeof value === 'string' && /^(0|[1-9][0-9]{0,76})$/.test(value) && BigInt(value) < baseModulus,
      'noncanonical proof coordinate');
    return BigInt(value).toString(16).padStart(64, '0');
  }).join(''));
}

function proofValue(proof) {
  exact(proof, ['protocol', 'curve', 'pi_a', 'pi_b', 'pi_c']);
  const {pi_a:a, pi_b:b, pi_c:c} = proof;
  requireThat(proof.protocol === 'groth16' && proof.curve === 'bn254' &&
    Array.isArray(a) && a.length === 3 && a[2] === '1' && Array.isArray(c) && c.length === 3 && c[2] === '1' &&
    Array.isArray(b) && b.length === 3 && b.every(pair => Array.isArray(pair) && pair.length === 2) &&
    b[2][0] === '1' && b[2][1] === '0', 'malformed affine proof');
  return map([['a', point(a.slice(0, 2))], ['b', point([b[0][1], b[0][0], b[1][1], b[1][0]])], ['c', point(c.slice(0, 2))]]);
}

function commitment(value) {
  requireThat(digest(value) && BigInt('0x' + value) < scalarModulus, 'noncanonical commitment');
  return bytes(value);
}

export function invocationArgs(pins, expected) {
  const {operation, context, firstSix, finalCommitment, outcome, proof, payer} = expected;
  requireThat(digest(context), 'malformed context');
  if (operation === 'seal') {
    requireThat(Array.isArray(firstSix) && firstSix.length === 6, 'expected six commitments');
    return [bytes(context), vector(firstSix.map(commitment))];
  }
  requireThat(operation === 'certify' && Number.isInteger(outcome) && outcome >= 0 && outcome <= 7 &&
    account(payer) && payer !== pins.author && payer !== pins.artist, 'invalid certification outcome or payer');
  return [bytes(context), commitment(finalCommitment), u32(outcome), proofValue(proof), address(payer)];
}

const call = (contract, functionName, args) => new xdr.InvokeContractArgs({
  contractAddress: Address.fromString(contract).toScAddress(), functionName, args,
});

const authorization = (args, subInvocations = []) => new xdr.SorobanAuthorizedInvocation({
  function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(args), subInvocations,
});

function readEnvelope(encoded) {
  const envelope = decode(xdr.TransactionEnvelope, encoded);
  const standard = arm(envelope, 'envelopeTypeTx');
  const {tx} = standard;
  requireThat(tx.sourceAccount.type === 'keyTypeEd25519' && tx.memo.type === 'memoNone' && tx.ext.type === 'sorobanData' &&
    tx.operations.length === 1 && tx.operations[0].sourceAccount === null, 'expected one ordinary Soroban operation');
  return {transaction:new Transaction(envelope, networkPassphrase), body:tx, signatures:standard.signatures,
    operation:arm(tx.operations[0].body, 'invokeHostFunction')};
}

function checkInvocation(envelopeXdr, pins, expected, inferPayer = false) {
  const parsed = readEnvelope(envelopeXdr);
  const {transaction, operation:{hostFunction, auth}} = parsed;
  const {operation} = expected;
  const payer = inferPayer && expected.payer === undefined ? transaction.source : expected.payer;
  const signer = operation === 'seal' ? pins.host : payer;
  const values = invocationArgs(pins, inferPayer && operation === 'certify' ? {...expected, payer} : expected);
  const args = call(pins.contractId, operation, values);
  const children = operation === 'seal' ? [] : recipients(pins).map(([to, amount]) =>
    authorization(call(xlmSac, 'transfer', [address(payer), address(to), i128(amount)])));
  requireThat(transaction.source === signer && equal(arm(hostFunction, 'hostFunctionTypeInvokeContract'), args),
    'wrong signer or contract invocation');
  requireThat(auth.length === 1 && auth[0].credentials.type === 'sorobanCredentialsSourceAccount' &&
    equal(auth[0].rootInvocation, authorization(args, children)), 'wrong Soroban authorization tree');
  return {...parsed, payer, values};
}

/** Validate both an unsigned preparation and the body of an ordinary signed envelope. */
export function validateInvocation(envelopeXdr, pins, expected) {
  return checkInvocation(envelopeXdr, pins, expected).transaction;
}

function checkResult(evidence, parsed) {
  exact(evidence, transactionFields);
  const {transaction, signatures} = parsed;
  const hash = transaction.hash();
  requireThat(digest(evidence.hash) && hex(hash) === evidence.hash && ledgerNumber(evidence.ledger) &&
    txIndex(evidence.applicationOrder), 'wrong transaction hash or ledger coordinates');
  const key = Keypair.fromPublicKey(transaction.source);
  requireThat(signatures.length === 1 && hex(signatures[0].hint.value) === hex(key.signatureHint()) &&
    key.verify(hash, signatures[0].signature.value), 'wrong transaction signature');
  const result = decode(xdr.TransactionResult, evidence.resultXdr);
  const operations = arm(result.result, 'txSuccess');
  requireThat(result.feeCharged > 0n && result.feeCharged <= BigInt(parsed.body.fee) && operations.length === 1,
    'wrong fee or operation result');
  const success = arm(arm(arm(operations[0], 'opInner'), 'invokeHostFunction'), 'invokeHostFunctionSuccess');
  const meta = arm(decode(xdr.TransactionMeta, evidence.metaXdr), 'v4');
  const returnValue = meta.sorobanMeta?.returnValue;
  requireThat(meta.operations.length === 1 && returnValue, 'missing successful operation metadata');
  const {events, changes} = meta.operations[0];
  requireThat(hex(success.value) === sha256(new xdr.InvokeHostFunctionSuccessPreImage({returnValue, events}).toXDR()),
    'operation events or return value do not match successful result');
  checkNetworkFees(meta.events, transaction.source, BigInt(parsed.body.fee), result.feeCharged);
  return {events, changes, returnValue};
}

const eventContract = event => event.contractId && StrKey.encodeContract(event.contractId.value);

function matchEvent(event, contract, topics, value) {
  const body = event?.body.v0;
  return event?.type.name === 'contract' && eventContract(event) === contract && body?.topics.length === topics.length &&
    topics.every((topic, index) => equal(topic, body.topics[index])) && equal(value, body.data);
}

// Protocol 30 records network fees outside the operation event commitment.
// Kit transactions have one source, no fee bump and the base inclusion bid.
function checkNetworkFees(events, source, bid, charged) {
  const topics = [symbol('fee'), address(source)];
  const [debit, refund] = events;
  requireThat(events.length === (charged === bid ? 1 : 2) &&
    debit.stage.name === 'transactionEventStageBeforeAllTxs' && matchEvent(debit.event, xlmSac, topics, i128(bid)) &&
    (!refund || (refund.stage.name === 'transactionEventStageAfterAllTxs' &&
      matchEvent(refund.event, xlmSac, topics, i128(charged - bid)))), 'wrong transaction-level fee events');
}

export function validateConfirmed(evidence, pins, expected) {
  // A public receipt authenticates the payer from the signed envelope itself.
  // Checkout instead supplies the independently approved order payer.
  const parsed = checkInvocation(evidence.envelopeXdr, pins, expected, true);
  const {events, returnValue} = checkResult(evidence, parsed);
  const {payer, values:[context, value, outcome]} = parsed;
  requireThat(returnValue.type === 'scvVoid', 'wrong contract return value');
  if (expected.operation === 'seal') {
    requireThat(events.length === 1 && matchEvent(events[0], pins.contractId, [symbol('sealed'), context], value),
      'wrong seal event');
    return {events, transfers:[]};
  }
  requireThat(events.length === 3 && matchEvent(events[2], pins.contractId, [symbol('certified'), context],
    map([['final_commitment', value], ['outcome', outcome]])), 'wrong certification event');
  const transfers = recipients(pins).map(([to, amount], index) => {
    requireThat(matchEvent(events[index], xlmSac,
      [symbol('transfer'), address(payer), address(to), xdr.ScVal.scvString('native')], i128(amount)), 'wrong native XLM split');
    return {from:payer, to, asset:xlmSac, amountStroops:amount.toString()};
  });
  return {events, transfers};
}

function keyValue() {
  const key = JSON.parse(parameter('vk-contract.json'));
  return map([['alpha', bytes(key.alpha)], ['beta', bytes(key.beta)], ['delta', bytes(key.delta)],
    ['gamma', bytes(key.gamma)], ['ic', vector(key.ic.map(bytes))]]);
}

function checkInstance(data, pins, key) {
  const entry = arm(data, 'contractData');
  requireThat(entry.durability.name === 'persistent' && entry.key.type === 'scvLedgerKeyContractInstance' &&
    equal(entry.contract, Address.fromString(pins.contractId).toScAddress()), 'wrong contract instance key');
  const instance = arm(entry.val, 'scvContractInstance');
  const {storage} = instance;
  requireThat(hex(arm(instance.executable, 'contractExecutableWasm').value) === pins.codeHash && storage?.length === 1 &&
    equal(storage[0].key, symbol('config')) && equal(storage[0].val, map([
      ['artist', address(pins.artist)], ['author', address(pins.author)], ['host', address(pins.host)],
      ['vk', key], ['xlm_sac', address(xlmSac)],
    ])), 'wrong deployed executable or immutable configuration');
}

export function validateDeployment(evidence, pins) {
  const parsed = readEnvelope(evidence.envelopeXdr);
  const {hostFunction, auth} = parsed.operation;
  const create = arm(hostFunction, 'hostFunctionTypeCreateContractV2');
  const {constructorArgs, contractIdPreimage, executable} = create;
  const {address:deployer} = arm(contractIdPreimage, 'contractIdPreimageFromAddress');
  const source = Address.fromString(parsed.transaction.source).toScAddress();
  const createRoot = new xdr.SorobanAuthorizedInvocation({
    function:xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeCreateContractV2HostFn(create), subInvocations:[],
  });
  requireThat(equal(deployer, source) && auth.length === 1 && auth[0].credentials.type === 'sorobanCredentialsSourceAccount' &&
    equal(auth[0].rootInvocation, createRoot), 'wrong deployment authorization');
  const id = xdr.HashIdPreimage.envelopeTypeContractId(new xdr.HashIdPreimageContractId({
    networkId:Buffer.from(sha256(networkPassphrase), 'hex'), contractIdPreimage,
  }));
  const key = keyValue();
  const args = [address(pins.host), address(xlmSac), address(pins.author), address(pins.artist), key];
  requireThat(evidence.hash === pins.deployHash && StrKey.encodeContract(Buffer.from(sha256(id.toXDR()), 'hex')) === pins.contractId &&
    hex(arm(executable, 'contractExecutableWasm').value) === pins.codeHash &&
    args.length === constructorArgs.length && args.every((arg, index) => equal(arg, constructorArgs[index])),
    'wrong pinned deployment operation');
  const {events, changes, returnValue} = checkResult(evidence, parsed);
  requireThat(equal(returnValue, address(pins.contractId)) && events.length === 0, 'wrong deployment return or events');
  const instances = changes.filter(change => change.type === 'ledgerEntryCreated' && change.value.data.type === 'contractData' &&
    change.value.data.value.key.type === 'scvLedgerKeyContractInstance');
  requireThat(instances.length === 1 && instances[0].value.lastModifiedLedgerSeq === evidence.ledger,
    'missing unique deployed instance in metadata');
  checkInstance(instances[0].value.data, pins, key);
}

export function transactionEvidence(result, hash) {
  const {status, txHash, feeBump, ledger, applicationOrder, envelopeXdr, resultXdr, resultMetaXdr:metaXdr} = result;
  requireThat(status === 'SUCCESS' && txHash === hash && feeBump === false && digest(hash) && ledgerNumber(ledger) &&
    txIndex(applicationOrder) && [envelopeXdr, resultXdr, metaXdr].every(value => typeof value === 'string' && value.length > 0),
    'malformed successful RPC transaction');
  return {hash, ledger, applicationOrder, envelopeXdr, resultXdr, metaXdr};
}

async function checkCurrent(request, pins, deploymentLedger) {
  const instance = xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
    contract:Address.fromString(pins.contractId).toScAddress(), key:xdr.ScVal.scvLedgerKeyContractInstance(),
    durability:xdr.ContractDataDurability.persistent,
  }));
  const code = xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({hash:Buffer.from(pins.codeHash, 'hex')}));
  const accounts = [pins.host, pins.author, pins.artist].map(value => xdr.LedgerKey.account(new xdr.LedgerKeyAccount({
    accountId:xdr.AccountId.publicKeyTypeEd25519(StrKey.decodeEd25519PublicKey(value)),
  })));
  const keys = [instance, code, ...accounts].map(base64);
  const result = await request('getLedgerEntries', {keys});
  if (!result || !Array.isArray(result.entries) || !ledgerNumber(result.latestLedger) || result.latestLedger < deploymentLedger)
    return false;
  const entries = new Map();
  for (const entry of result.entries) {
    requireThat(keys.includes(entry.key) && !entries.has(entry.key) && ledgerNumber(entry.lastModifiedLedgerSeq) &&
      entry.lastModifiedLedgerSeq <= result.latestLedger, 'unexpected RPC ledger entry');
    entries.set(entry.key, entry);
  }
  for (const [index, key] of keys.entries()) {
    const entry = entries.get(key);
    if (!entry) continue;
    const data = decode(xdr.LedgerEntryData, entry.xdr, 2 * 1024 * 1024);
    if (index === 0) checkInstance(data, pins, keyValue());
    else if (index === 1) {
      const wasm = arm(data, 'contractCode');
      requireThat(hex(wasm.hash.value) === pins.codeHash && sha256(wasm.code) === pins.codeHash, 'wrong deployed WASM bytes');
    } else requireThat(equal(arm(data, 'account').accountId, accounts[index - 2].value.accountId), 'wrong account ledger entry');
    if (index < 2)
      requireThat(ledgerNumber(entry.liveUntilLedgerSeq) && entry.liveUntilLedgerSeq >= result.latestLedger, 'expired contract entry');
  }
  return entries.size === keys.length;
}

export async function checkedNetwork(request) {
  const network = await request('getNetwork');
  if (network?.passphrase == null) return false;
  requireThat(network.passphrase === networkPassphrase, 'wrong RPC network');
  return (await request('getHealth'))?.status === 'healthy';
}

/** Validate the trusted deployment and current live contract before offering a checkout. */
export async function checkDeployment(request, pins) {
  if (!await checkedNetwork(request)) return null;
  const result = await request('getTransaction', {hash:pins.deployHash});
  if (!result || result.status === 'NOT_FOUND') return null;
  const evidence = transactionEvidence(result, pins.deployHash);
  validateDeployment(evidence, pins);
  return await checkCurrent(request, pins, evidence.ledger) ? evidence : null;
}

function retained(result, ledger) {
  return ledgerNumber(result.oldestLedger) && ledgerNumber(result.latestLedger) &&
    result.oldestLedger <= ledger && ledger <= result.latestLedger;
}

// Core may iterate independent keys in different orders. Stable sorting by
// canonical ledger key keeps state/update order and every change byte intact.
function orderedOperation(operation) {
  const {changes} = operation;
  if (changes.length < 2) return operation;
  const keyed = [];
  for (const change of changes) {
    const data = change.type === 'ledgerEntryRemoved' ? change.value : change.value.data;
    let key;
    switch (data.type) {
      case 'account': key = xdr.LedgerKey.account(new xdr.LedgerKeyAccount(data.value)); break;
      case 'contractData': key = xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData(data.value)); break;
      case 'ttl': key = xdr.LedgerKey.ttl(new xdr.LedgerKeyTtl(data.value)); break;
      default: return operation; // Compare unfamiliar changes in their original order.
    }
    keyed.push({key:base64(key), change});
  }
  keyed.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  return new xdr.OperationMetaV2({...operation, changes:keyed.map(item => item.change)});
}

// RPC nodes report their own timings in diagnosticEvents. Keep the original
// bytes for audit, but never let those timings decide whether a payment ran.
function ledgerEffects(encoded) {
  const meta = arm(decode(xdr.TransactionMeta, encoded), 'v4');
  return new xdr.TransactionMetaV4({...meta, operations:meta.operations.map(orderedOperation), diagnosticEvents:[]});
}

function sameMetadata(observed, recorded) {
  return observed === recorded || ledgerEffects(observed).equals(ledgerEffects(recorded));
}

export function sameDeployment(observed, recorded) {
  exact(recorded, transactionFields);
  return transactionFields.every(field => field === 'metaXdr'
    ? sameMetadata(observed[field], recorded[field]) : observed[field] === recorded[field]);
}

async function corroborateTransaction(request, evidence) {
  const result = await request('getTransaction', {hash:evidence.hash});
  if (!result) return false;
  if (result.status === 'NOT_FOUND') {
    requireThat(!retained(result, evidence.ledger), 'transaction absent from retained history');
    return false;
  }
  requireThat(result.status === 'SUCCESS' && result.feeBump !== true, 'RPC transaction differs from receipt');
  const pairs = [[result.txHash, evidence.hash], [result.ledger, evidence.ledger],
    [result.applicationOrder, evidence.applicationOrder], [result.feeBump, false],
    [result.envelopeXdr, evidence.envelopeXdr], [result.resultXdr, evidence.resultXdr]];
  requireThat(pairs.every(([found, expected]) => found == null || found === expected) &&
    (result.resultMetaXdr == null || sameMetadata(result.resultMetaXdr, evidence.metaXdr)), 'RPC transaction differs from receipt');
  return result.resultMetaXdr != null && pairs.every(([found]) => found != null);
}

async function corroborateEvents(request, evidence, events) {
  const limit = 1000;
  const filters = events.map(event => ({type:'contract', contractIds:[eventContract(event)],
    topics:[event.body.v0.topics.map(base64)]}));
  const response = await request('getEvents', {startLedger:evidence.ledger, endLedger:evidence.ledger + 1,
    pagination:{limit}, filters});
  if (!Array.isArray(response?.events)) return false;
  const indices = new Set();
  for (const event of response.events) {
    const position = typeof event.id === 'string' && /^([0-9]{1,20})-([0-9]{1,10})$/.exec(event.id);
    const toid = position ? BigInt(position[1]) : 0n;
    const inOperation = (toid >> 32n) === BigInt(evidence.ledger) &&
      ((toid >> 12n) & 0xfffffn) === BigInt(evidence.applicationOrder) && (toid & 0xfffn) === 0n;
    if (event.txHash !== evidence.hash && !inOperation) continue;
    requireThat(event.txHash === evidence.hash && inOperation && event.ledger === evidence.ledger &&
      event.type === 'contract' && event.inSuccessfulContractCall !== false &&
      (event.transactionIndex == null || event.transactionIndex === evidence.applicationOrder) &&
      (event.operationIndex == null || event.operationIndex === 0), 'wrong RPC event coordinates');
    const index = Number(position[2]);
    const expected = events[index];
    requireThat(expected && !indices.has(index) && eventContract(expected) === event.contractId, 'unexpected RPC contract event');
    const {topics, data} = expected.body.v0;
    requireThat(Array.isArray(event.topic) && topics.length === event.topic.length &&
      topics.every((topic, i) => base64(topic) === event.topic[i]) && base64(data) === event.value,
      'RPC event topics or value differ from receipt');
    indices.add(index);
  }
  if (indices.size === events.length) return true;
  requireThat(response.events.length >= limit || !retained(response, evidence.ledger), 'missing RPC event in retained ledger');
  return false;
}

/** Compare independently archived bytes and indexed events with a judge-selected RPC. */
export async function corroborateLedger(request, pins, {deployment, seal, certify}, sealEvents, certifyEvents) {
  if (!await checkedNetwork(request)) return false;
  const matches = await Promise.all([
    corroborateTransaction(request, deployment), corroborateTransaction(request, seal), corroborateTransaction(request, certify),
    corroborateEvents(request, seal, sealEvents), corroborateEvents(request, certify, certifyEvents),
    checkCurrent(request, pins, deployment.ledger),
  ]);
  return matches.every(Boolean);
}
