import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { isDeepStrictEqual } from 'node:util';

const require = createRequire(new URL('../../tools/stellar/package.json', import.meta.url));
const { Account, Address, Asset, Contract, Keypair, Networks, Operation, StrKey,
  TransactionBuilder, encodeMuxedContractAddress, nativeToScVal, rpc: sdkRpc, xdr } = require('@stellar/stellar-sdk');
const RPC_URL = 'https://soroban-testnet.stellar.org';
const FRIENDBOT_URL = 'https://friendbot.stellar.org';
const XLM_SAC = Asset.native().contractId(Networks.TESTNET);
const ROLES = ['deployer', 'authority', 'sponsorA', 'sponsorB', 'treasury1', 'treasury2', 'treasury3'];
const DEPOSITS = [['1', 'campaign1', 'room1', 'sponsorA', '1000'],
  ['2', 'campaign1', 'room2', 'sponsorB', '1000'], ['3', 'campaign2', 'room3', 'sponsorA', '500']];
const MAX_XDR = 1 << 20;
const MAX_RESPONSE = 16 << 20;
const READ_METHODS = new Set(['getNetwork', 'getLedgers', 'getLedgerEntries', 'getTransaction', 'getEvents']);
const hex = bytes => Buffer.from(bytes).toString('hex');
const sha = bytes => createHash('sha256').update(bytes).digest();
const isHex = (v, length = 64) => typeof v === 'string' && v.length === length && /^[0-9a-f]+$/.test(v);
const scAddress = id => Address.fromString(id).toScVal();
const scInt = (value, type) => nativeToScVal(BigInt(value), { type });
const scBytes = value => nativeToScVal(Buffer.from(value, 'hex'));
const scSymbol = value => xdr.ScVal.scvSymbol(value);
const wire = value => value.toXdr('base64');

function check(condition, reason) {
  if (!condition) throw new Error(`Stellar W: ${reason}`);
}

function decimal(value, max, name) {
  check(typeof value === 'string' && value.length <= 19 && /^(0|[1-9][0-9]*)$/.test(value), `invalid ${name}`);
  const n = BigInt(value);
  check(n <= max, `out-of-range ${name}`);
  return n;
}

const u32 = (value, name) => Number(decimal(value, 0xffffffffn, name));
const i64 = (value, name) => decimal(value, (1n << 63n) - 1n, name);
const time = (value, name) => Number(decimal(value, 253402300799n, name));

function reviewNetwork(review) {
  check(review?.exercise === 'sponsor-routes' && review.network === Networks.TESTNET && review.rpc === RPC_URL &&
    review.friendbot === FRIENDBOT_URL && review.protocol === 30 && isHex(review.resetAnchor?.ledgerHash) &&
    u32(review.resetAnchor.ledger, 'reset ledger') > 0, 'unapproved network or epoch');
}

export function predictContract(deployer, salt) {
  check(typeof deployer === 'string' && StrKey.isValidEd25519PublicKey(deployer) && isHex(salt), 'invalid address preimage');
  const preimage = xdr.HashIdPreimage.envelopeTypeContractId(new xdr.HashIdPreimageContractId({
    networkId: sha(Networks.TESTNET),
    contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(new xdr.ContractIdPreimageFromAddress({
      address: Address.fromString(deployer).toScAddress(), salt: Buffer.from(salt, 'hex'),
    })),
  }));
  return StrKey.encodeContract(sha(preimage.toXdr()));
}

function scope(review, action) {
  reviewNetwork(review);
  const roles = review.roles;
  check(roles && ROLES.every(name => typeof roles[name] === 'string' && StrKey.isValidEd25519PublicKey(roles[name])) &&
    new Set(ROLES.map(name => roles[name])).size === ROLES.length && isHex(review.wasmHash) &&
    isHex(review.allocationId, 32) && review.contract === predictContract(roles.deployer, review.salt) &&
    review.contract !== XLM_SAC, 'invalid reviewed roles or deployment');
  check(typeof action?.obligation === 'string' && action.obligation.length > 0 &&
    Array.isArray(review.actions) && review.actions.filter(a => a?.obligation === action.obligation).length === 1 &&
    isDeepStrictEqual(review.actions.find(a => a?.obligation === action.obligation), action) && action.asset === 'XLM' &&
    action.signer === action.feePayer, 'action not uniquely reviewed');

  const { kind, signer, recipient, amount, intent } = action;
  switch (kind) {
    case 'fund':
      check(ROLES.some(name => roles[name] === recipient) && signer === null && amount === '100000000000' &&
        isDeepStrictEqual(intent, {}), 'wrong funding intent');
      break;
    case 'upload':
      check(signer === roles.deployer && recipient === review.contract && amount === '0' &&
        isDeepStrictEqual(intent, { wasmHash: review.wasmHash }), 'wrong upload intent');
      break;
    case 'deploy':
      check(signer === roles.deployer && recipient === review.contract && amount === '0' &&
        isDeepStrictEqual(intent, { salt: review.salt, wasmHash: review.wasmHash, authority: roles.authority,
          routes: DEPOSITS.map(([routeId]) => ({ routeId, treasury: roles[`treasury${routeId}`] })) }), 'wrong deploy intent');
      break;
    case 'deposit': {
      const route = DEPOSITS.find(([routeId]) => routeId === intent?.routeId);
      check(route, 'unknown deposit route');
      const [routeId, campaignId, roomId, sponsorId, stroops] = route;
      check(signer === roles[sponsorId] && recipient === encodeMuxedContractAddress(review.contract, routeId) &&
        amount === stroops && isDeepStrictEqual(intent, { routeId, campaignId, roomId, sponsorId }), 'wrong deposit intent');
      break;
    }
    case 'release':
      check(signer === roles.authority && recipient === roles.treasury1 && amount === '400' &&
        isDeepStrictEqual(intent, { routeId: '1', allocationId: review.allocationId }), 'wrong release intent');
      break;
    default: throw new Error('Stellar W: unsupported action');
  }

  const minLedger = u32(action.minLedger, 'minimum ledger');
  const maxLedger = u32(action.maxLedger, 'maximum ledger');
  const minTime = time(action.minTime, 'minimum time');
  const maxTime = time(action.maxTime, 'maximum time');
  const inclusion = u32(action.maxInclusionFee, 'inclusion cap');
  const resource = u32(action.maxResourceFee, 'resource cap');
  check(minLedger >= Number(review.resetAnchor.ledger) && maxLedger > minLedger && maxLedger - minLedger <= 720 &&
    minTime > 0 && maxTime > minTime && maxTime - minTime <= 3600 &&
    (kind === 'fund' ? inclusion === 0 && resource === 0 : inclusion >= 100 && resource > 0 &&
      inclusion + resource <= 0xffffffff), 'unbounded action or invalid fee caps');
  return { minLedger, maxLedger, minTime, maxTime, inclusion };
}

function operation(review, action, wasm) {
  const { intent } = action;
  switch (action.kind) {
    case 'upload':
      check(wasm instanceof Uint8Array && wasm.length > 0 && wasm.length <= MAX_XDR / 2 &&
        hex(sha(wasm)) === review.wasmHash, 'wrong upload Wasm');
      return Operation.uploadContractWasm({ wasm });
    case 'deploy':
      return Operation.createCustomContract({ address: Address.fromString(action.signer),
        wasmHash: Buffer.from(review.wasmHash, 'hex'), salt: Buffer.from(review.salt, 'hex'),
        constructorArgs: [scAddress(intent.authority), scAddress(XLM_SAC), xdr.ScVal.scvMap(intent.routes.map(route =>
          new xdr.ScMapEntry({ key: scInt(route.routeId, 'u64'), val: scAddress(route.treasury) })))],
      });
    case 'deposit':
      return new Contract(XLM_SAC).call('transfer', scAddress(action.signer), scAddress(action.recipient), scInt(action.amount, 'i128'));
    case 'release':
      return new Contract(review.contract).call('release', scBytes(intent.allocationId), scInt(intent.routeId, 'u64'), scInt(action.amount, 'i128'));
    default: throw new Error('Stellar W: funding is not a signer transaction');
  }
}

function build(action, seq, bounds, op, data) {
  const sequence = i64(seq, 'original account sequence');
  check(sequence < (1n << 63n) - 1n, 'account sequence exhausted');
  return new TransactionBuilder(new Account(action.signer, seq), {
    fee: String(bounds.inclusion), networkPassphrase: Networks.TESTNET,
    ...(data && { sorobanData: data }),
  }).setLedgerbounds(bounds.minLedger, bounds.maxLedger).setTimebounds(bounds.minTime, bounds.maxTime)
    .addOperation(op).build();
}

/** Unassembled, unsigned simulation transaction using the reviewed bounds and original sequence. */
export function buildUnsigned(review, action, sequence, wasm) {
  const bounds = scope(review, action);
  return build(action, sequence, bounds, operation(review, action, wasm)).toXdr();
}

function decode(Type, text, name, max = MAX_XDR) {
  check(typeof text === 'string' && text.length > 0 && text.length <= max, `invalid ${name} XDR`);
  let value;
  try { value = Type.fromXdr(text, 'base64'); } catch { throw new Error(`Stellar W: invalid ${name} XDR`); }
  check(wire(value) === text, `noncanonical ${name} XDR`);
  return value;
}

function allowedAuth(op, kind) {
  if (kind === 'upload') return [];
  const host = op.body.value.hostFunction;
  const fn = kind === 'deploy' ? xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeCreateContractV2HostFn(host.value) :
    xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(host.value);
  return [new xdr.SorobanAuthorizationEntry({ credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({ function: fn, subInvocations: [] }),
  })];
}

function accountKey(id) {
  return xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: Address.fromString(id).toScAddress().value }));
}

function storageKey(contract, key) {
  return xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({ contract: Address.fromString(contract).toScAddress(),
    key, durability: xdr.ContractDataDurability.persistent }));
}

function resourceFee(review, action, data) {
  const fee = data.resourceFee;
  check(data.ext.type === 'v0' && fee > 0n && fee <= BigInt(action.maxResourceFee) &&
    data.resources.instructions > 0, 'unapproved resources, fee or archived entries');
  const code = xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: Buffer.from(review.wasmHash, 'hex') }));
  const receiver = storageKey(review.contract, xdr.ScVal.scvLedgerKeyContractInstance());
  const sac = storageKey(XLM_SAC, xdr.ScVal.scvLedgerKeyContractInstance());
  const pool = storageKey(XLM_SAC, xdr.ScVal.scvVec([scSymbol('Balance'), scAddress(review.contract)]));
  const signer = accountKey(action.signer);
  let reads = [];
  let writes;
  switch (action.kind) {
    case 'upload': writes = [code]; break;
    case 'deploy': reads = [code]; writes = [receiver]; break;
    case 'deposit': reads = [sac]; writes = [pool, signer]; break;
    case 'release':
      reads = [code, receiver, sac];
      writes = [pool, accountKey(action.recipient), storageKey(review.contract,
        xdr.ScVal.scvVec([scSymbol('Released'), scBytes(review.allocationId)]))];
      break;
  }
  const requiredReads = reads.map(wire);
  const writable = new Set(writes.map(wire));
  const allowedReads = new Set([wire(signer), ...requiredReads]);
  const seen = new Set();
  const { readOnly, readWrite } = data.resources.footprint;
  for (const [keys, allowed] of [[readOnly, allowedReads], [readWrite, writable]]) {
    for (const key of keys) {
      const k = wire(key);
      check(allowed.has(k) && !seen.has(k), 'unexpected resource footprint');
      seen.add(k);
    }
  }
  check(readWrite.length === writable.size && requiredReads.every(key => seen.has(key)), 'missing expected resource footprint');
  return fee;
}

function inside(inner, outer) {
  return inner.minLedger >= outer.minLedger && inner.maxLedger <= outer.maxLedger && inner.maxLedger > inner.minLedger &&
    inner.maxLedger - inner.minLedger <= 12 && inner.minTime >= outer.minTime && inner.maxTime <= outer.maxTime &&
    inner.maxTime > inner.minTime && inner.maxTime - inner.minTime <= 60;
}

function inspect(review, action, encoded, wasm, signed) {
  const outer = scope(review, action);
  check(action.kind !== 'fund', 'funding is not a signer transaction');
  const envelope = decode(xdr.TransactionEnvelope, encoded, 'transaction');
  check(envelope.type === 'envelopeTypeTx', 'unexpected transaction envelope');
  const { tx, signatures } = envelope.value;
  check(tx.operations.length === 1 && tx.operations[0].body.type === 'invokeHostFunction' &&
    tx.ext.type === 'sorobanData' && tx.cond.type === 'precondV2' && signatures.length === Number(signed),
  'unexpected operations, conditions or signatures');
  const { ledgerBounds, timeBounds } = tx.cond.value;
  check(ledgerBounds && timeBounds, 'missing ledger or time conditions');
  const bounds = { ...outer, minLedger: ledgerBounds.minLedger, maxLedger: ledgerBounds.maxLedger,
    minTime: Number(timeBounds.minTime), maxTime: Number(timeBounds.maxTime) };
  check(inside(bounds, outer) && bounds.maxTime * 1000 <= Date.parse(review.expiresAt), 'transaction bounds exceed review');
  const { hostFunction } = tx.operations[0].body.value;
  const upload = action.kind === 'upload' && hostFunction.type === 'hostFunctionTypeUploadContractWasm';
  const op = operation(review, action, wasm ?? (upload ? hostFunction.value : undefined));
  const expected = Operation.invokeHostFunction({ func: op.body.value.hostFunction, auth: allowedAuth(op, action.kind) });
  const fee = resourceFee(review, action, tx.ext.value);
  check(BigInt(tx.fee) === BigInt(outer.inclusion) + fee, 'unexpected inclusion fee');
  const sequence = tx.seqNum - 1n;
  const reconstructed = build(action, sequence.toString(), bounds, expected, tx.ext.value);
  check(wire(tx) === wire(reconstructed.toEnvelope().value.tx), 'transaction differs from reviewed operation or auth');
  const hash = reconstructed.hash();
  if (signed) {
    const key = Keypair.fromPublicKey(action.signer);
    const [{ hint, signature }] = signatures;
    check(hex(hint.toBytes()) === hex(key.signatureHint()) && key.verify(hash, signature), 'invalid reviewed transaction signature');
  }
  return { hash: hex(hash), sequence, bounds };
}

export function inspectUnsigned(review, action, encoded, wasm) {
  return inspect(review, action, encoded, wasm, false).hash;
}

export function inspectSigned(review, action, encoded, wasm) {
  return inspect(review, action, encoded, wasm, true).hash;
}

// Each dispatch or observation has a separate live decision. Check again for
// every RPC, including the second read in a single network/epoch check.
const permission = new AsyncLocalStorage();
export function withRpcGuard(guard, operation) {
  return permission.run(guard, operation);
}

async function request(url, body, beforeSend) {
  const options = { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
    ...(body === undefined ? {} : { body, headers: { 'Content-Type': 'application/json' } }),
  };
  const chunks = [];
  let length = 0;
  permission.getStore()?.();
  beforeSend?.();
  try {
    const response = await fetch(url, options);
    check(response.ok && response.body, 'endpoint unavailable');
    const reader = response.body.getReader();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_RESPONSE) {
        void reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
    }
  } catch {
    throw Object.assign(new Error('Stellar W: endpoint response unavailable'), { code: 'AUDIT_UNAVAILABLE' });
  }
  check(length <= MAX_RESPONSE, 'endpoint response too large');
  try {
    return JSON.parse(Buffer.concat(chunks, length).toString('utf8'));
  } catch {
    throw new Error('Stellar W: malformed endpoint response');
  }
}

let rpcId = 0;
async function rawRpc(method, params, beforeSend) {
  const id = ++rpcId;
  const body = JSON.stringify({ jsonrpc: '2.0', id, method, params });
  check(body.length <= MAX_XDR + 256, 'RPC request too large');
  const message = await request(RPC_URL, body, beforeSend);
  check(message?.jsonrpc === '2.0' && message.id === id &&
    Object.hasOwn(message, 'result') !== Object.hasOwn(message, 'error'), 'invalid JSON-RPC envelope');
  return message;
}

/** One reviewed-endpoint, read-only request; returns the complete JSON-RPC envelope, including errors. */
export function rpc(review, method, params = {}) {
  reviewNetwork(review);
  check(READ_METHODS.has(method), 'unsupported independent read');
  return rawRpc(method, params);
}

function result(message) {
  check(message?.result && typeof message.result === 'object' && !Array.isArray(message.result), 'RPC result unavailable');
  return message.result;
}

export async function checkNetwork(review) {
  const network = result(await rpc(review, 'getNetwork'));
  check(network.passphrase === Networks.TESTNET && network.protocolVersion === review.protocol &&
    [FRIENDBOT_URL, `${FRIENDBOT_URL}/`].includes(network.friendbotUrl), 'wrong live network, protocol or Friendbot');
  const anchor = Number(review.resetAnchor.ledger);
  const observed = result(await rpc(review, 'getLedgers', { startLedger: anchor, pagination: { limit: 1 } }));
  check(Array.isArray(observed.ledgers) && observed.ledgers.length === 1, 'reset anchor unavailable');
  const [ledger] = observed.ledgers;
  const header = decode(xdr.LedgerHeaderHistoryEntry, ledger?.headerXdr, 'reset ledger header');
  check(ledger.sequence === anchor && ledger.hash === review.resetAnchor.ledgerHash && header.header.ledgerSeq === anchor &&
    hex(header.hash.toBytes()) === ledger.hash && hex(sha(header.header.toXdr())) === ledger.hash &&
    Number.isInteger(observed.latestLedger) && observed.latestLedger >= anchor && observed.latestLedger <= 0xffffffff,
  'wrong live reset anchor');
  return { latestLedger: observed.latestLedger };
}

function currentTime(review, bounds) {
  const clock = Date.now();
  const now = Math.floor(clock / 1000);
  const issued = Date.parse(review.issuedAt);
  const expires = Date.parse(review.expiresAt);
  check(Number.isFinite(issued) && Number.isFinite(expires) && issued <= clock && clock < expires &&
    now >= bounds.minTime && now < bounds.maxTime, 'review or time window closed');
  return now;
}

function nowWithin(review, bounds, ledger) {
  check(Number.isInteger(ledger) && ledger + 1 >= bounds.minLedger && ledger + 1 < bounds.maxLedger, 'ledger window closed');
  return currentTime(review, bounds);
}

async function readAccount(review, id, minimumLedger, absent = false) {
  const key = wire(accountKey(id));
  const { entries, latestLedger } = result(await rpc(review, 'getLedgerEntries', { keys: [key] }));
  check(Number.isInteger(latestLedger) && latestLedger >= minimumLedger && latestLedger <= 0xffffffff,
    'account entry cut unavailable');
  if (absent) {
    // Stellar omits the entries collection when none of the requested keys exists.
    check(entries === undefined || Array.isArray(entries) && entries.length === 0, 'funding account already exists');
    return { latestLedger };
  }
  check(Array.isArray(entries) && entries.length === 1 && entries[0]?.key === key, 'account not found or wrong readback');
  const data = decode(xdr.LedgerEntryData, entries[0].xdr, 'account entry');
  check(data.type === 'account' && StrKey.encodeEd25519PublicKey(data.value.accountId.value.toBytes()) === id &&
    data.value.seqNum >= 0n, 'wrong account sequence entry');
  return { sequence: data.value.seqNum, latestLedger };
}

function compareSimulation(review, action, op, simulation) {
  check(!Object.hasOwn(simulation, 'error') && !Object.hasOwn(simulation, 'restorePreamble') &&
    !Object.hasOwn(simulation, '_parsed') && Array.isArray(simulation.results) && simulation.results.length === 1,
  'simulation unsuccessful or requires a different transaction');
  const data = decode(xdr.SorobanTransactionData, simulation.transactionData, 'simulated resources');
  check(resourceFee(review, action, data) === i64(simulation.minResourceFee, 'simulated resource fee'), 'simulation fee mismatch');
  const expected = allowedAuth(op, action.kind).map(wire);
  const row = simulation.results[0];
  check(row && isDeepStrictEqual(Object.hasOwn(row, 'auth') ? row.auth : [], expected),
    'simulation auth differs from reviewed intent');
  const value = decode(xdr.ScVal, simulation.results[0]?.xdr, 'simulation return');
  check(action.kind === 'upload' ? value.type === 'scvBytes' && hex(value.value.toBytes()) === review.wasmHash :
    action.kind === 'deploy' ? value.type === 'scvAddress' && Address.fromScVal(value).toString() === review.contract :
      value.type === 'scvVoid', 'simulation return differs from reviewed intent');
}

/** Read the original account sequence and simulate the exact operation. Never signs or sends. */
export async function prepareTransaction(review, action, wasm) {
  const outer = scope(review, action);
  currentTime(review, outer);
  const op = operation(review, action, wasm);
  const network = await checkNetwork(review);
  nowWithin(review, outer, network.latestLedger);
  const account = await readAccount(review, action.signer, network.latestLedger);
  const now = nowWithin(review, outer, account.latestLedger);
  const bounds = { ...outer, minLedger: account.latestLedger + 1,
    maxLedger: Math.min(outer.maxLedger, account.latestLedger + 13), minTime: now,
    maxTime: Math.min(outer.maxTime, now + 60, Math.floor(Date.parse(review.expiresAt) / 1000)),
  };
  check(inside(bounds, outer), 'insufficient remaining transaction window');
  const unsigned = build(action, account.sequence.toString(), bounds, op);
  const simulation = result(await rawRpc('simulateTransaction', { transaction: unsigned.toXdr() }));
  check(simulation.latestLedger >= account.latestLedger, 'stale simulation');
  nowWithin(review, bounds, simulation.latestLedger);
  compareSimulation(review, action, op, simulation);
  // Only fields consumed by assembly are passed to the SDK; diagnostics aren't evidence.
  const { transactionData, minResourceFee, results } = simulation;
  const assembled = sdkRpc.assembleTransaction(unsigned, { transactionData, minResourceFee, results }).build().toXdr();
  return { xdr: assembled, hash: inspectUnsigned(review, action, assembled, wasm) };
}

function effectGuard(review, bounds, latestLedger, beforeSend, hash) {
  nowWithin(review, bounds, latestLedger);
  check(beforeSend({ hash }) === undefined, 'effect guard must finish synchronously');
}

/** One send attempt, never a retry or a confirmation. Caller must persist the exact hash in its guard. */
export async function submit(review, action, signedXdr, beforeSend) {
  check(typeof beforeSend === 'function', 'missing effect guard');
  const { hash, sequence, bounds } = inspect(review, action, signedXdr, undefined, true);
  currentTime(review, bounds);
  const network = await checkNetwork(review);
  nowWithin(review, bounds, network.latestLedger);
  const account = await readAccount(review, action.signer, network.latestLedger);
  check(account.sequence === sequence, 'original account sequence changed');
  const sent = result(await rawRpc('sendTransaction', { transaction: signedXdr },
    () => effectGuard(review, bounds, account.latestLedger, beforeSend, hash)));
  check(sent.status === 'PENDING' && sent.hash === hash, 'send not acknowledged for original hash');
  return { hash };
}

/** One Friendbot request. Its hash is a lookup key, not confirmation or proof of amount. */
export async function fund(review, action, beforeSend) {
  check(typeof beforeSend === 'function', 'missing effect guard');
  const bounds = scope(review, action);
  check(action.kind === 'fund', 'invalid funding action');
  currentTime(review, bounds);
  const network = await checkNetwork(review);
  nowWithin(review, bounds, network.latestLedger);
  const account = await readAccount(review, action.recipient, network.latestLedger, true);
  const url = new URL(FRIENDBOT_URL);
  url.searchParams.set('addr', action.recipient);
  const response = await request(url, undefined, () => effectGuard(review, bounds, account.latestLedger, beforeSend, null));
  check(isHex(response?.hash), 'funding hash unavailable');
  return { hash: response.hash };
}
