import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { isDeepStrictEqual } from 'node:util';
import { routeDigest } from '../../routes/index.mjs';
import { FRESH, routes, same, time } from '../policy.mjs';

const { Address, Networks, StrKey, nativeToScVal, scValToNative, xdr } =
  createRequire(new URL('../../../tools/stellar/package.json', import.meta.url))('@stellar/stellar-sdk');
const { parseAbi, encodeFunctionData, decodeFunctionResult, encodeFunctionResult, keccak256, stringToHex } =
  createRequire(new URL('../../../kit/package.json', import.meta.url))('viem');

const SEPOLIA = 'ethereum-sepolia';
const SEPOLIA_ID = '0xaa36a7';
const IMPLEMENTATION_SLOT = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
const OPERATOR = 'stellar-js-sdk';
const ABI_REVIEW = 'axelar-its-v2.1.1';
const FRESH_SECONDS = 300;
const FLOW_WINDOW = 21_600n;
const STELLAR_MAX = (1n << 127n) - 1n;
const SEPOLIA_MAX = (1n << 256n) - 1n;
const TOKEN_MANAGER_TYPES = new Set([0, 1, 2, 4]); // No fee-on-transfer manager in this review path.
const ABI = parseAbi([
  'function chainNameHash() view returns (bytes32)',
  'function trustedAddress(string chain) view returns (string)',
  'function gateway() view returns (address)',
  'function registeredTokenAddress(bytes32 tokenId) view returns (address)',
  'function deployedTokenManager(bytes32 tokenId) view returns (address)',
  'function interchainTokenId() view returns (bytes32)',
  'function interchainTokenService() view returns (address)',
  'function tokenAddress() view returns (address)',
  'function implementationType() view returns (uint256)',
  'function flowLimit() view returns (uint256)',
  'function flowInAmount() view returns (uint256)',
  'function flowOutAmount() view returns (uint256)',
]);

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const text = (value, pattern) => typeof value === 'string' && pattern.test(value);
const sha = value => text(value, /^[a-f0-9]{64}$/) && !/^0+$/.test(value);
const word = value => text(value, /^0x[a-f0-9]{64}$/);
const address = value => text(value, /^0x[a-f0-9]{40}$/) && !/^0x0+$/.test(value);
const contract = value => typeof value === 'string' && StrKey.isValidContract(value);
const ledger = value => Number.isInteger(value) && value > 0 && value <= 0xffffffff;
const timestamp = value => Number.isSafeInteger(value) && value > 0;
const decimal = value => text(value, /^(0|[1-9][0-9]{0,77})$/);
const quantity = value => text(value, /^0x(0|[1-9a-f][0-9a-f]{0,63})$/);
const positive = (value, max) => decimal(value) && BigInt(value) > 0n && BigInt(value) <= max;
const symbol = xdr.ScVal.scvSymbol;
const instanceKey = xdr.ScVal.scvLedgerKeyContractInstance();
const { persistent, temporary } = xdr.ContractDataDurability;

class Hold extends Error {}
function requireThat(ok, reason) {
  if (!ok) throw new Hold(reason);
}

function pinnedEndpoint(value) {
  if (!text(value, /^https:\/\/[^\s@?#]+$/)) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password;
  } catch {
    return false;
  }
}

function validateReview(review, now) {
  requireThat(review?.operatorKind === OPERATOR, 'unsupported-its-operator');
  requireThat(review.abi === ABI_REVIEW, 'unsupported-its-abi');
  const { stellar: s, sepolia: e } = review;
  requireThat(timestamp(now) && timestamp(review.expiresAt) && now < review.expiresAt &&
    pinnedEndpoint(s?.endpoint) && pinnedEndpoint(e?.endpoint) &&
    text(s.chain, /^stellar-[a-z0-9]+(?:-[a-z0-9]+)*$/) &&
    e.chain === SEPOLIA && text(review.hub, /^axelar1[a-z0-9]{20,90}$/) &&
    ledger(s.reset?.sequence) && sha(s.reset?.hash) &&
    [s.service, s.gateway, s.token, s.manager].every(contract) && s.service !== s.token &&
    s.service !== s.manager && s.token !== s.manager && sha(s.wasmSha256) &&
    [e.service, e.implementation, e.gateway, e.token, e.manager].every(address) &&
    new Set([e.service, e.implementation, e.token, e.manager]).size === 4 &&
    sha(e.proxyCodeSha256) && sha(e.implementationCodeSha256) && sha(e.tokenCodeSha256) &&
    TOKEN_MANAGER_TYPES.has(s.managerType) && TOKEN_MANAGER_TYPES.has(e.managerType) &&
    positive(s.maxAmount, STELLAR_MAX) && positive(e.maxAmount, SEPOLIA_MAX) &&
    positive(s.flowLimit, STELLAR_MAX) && positive(e.flowLimit, SEPOLIA_MAX), 'invalid-its-review');
  requireThat(word(s.tokenId) && !/^0x0+$/.test(s.tokenId) && s.tokenId === e.tokenId, 'its-token-id-mismatch');
}

function rpc(record, method, params) {
  const { request, response } = record ?? {};
  requireThat(request?.jsonrpc === '2.0' && request.method === method &&
    (typeof request.id === 'string' || Number.isSafeInteger(request.id)) &&
    (isDeepStrictEqual(request.params, params) || (params.length === 0 && request.params === undefined)) &&
    response?.jsonrpc === '2.0' && response.id === request.id && !Object.hasOwn(response, 'error') &&
    Object.hasOwn(response, 'result'), `invalid-its-${method}-receipt`);
  return response.result;
}

function canonical(type, encoded, max, reason) {
  requireThat(typeof encoded === 'string' && encoded.length <= max, reason);
  let decoded;
  try {
    decoded = type.fromXDR(encoded, 'base64');
    requireThat(decoded.toXDR('base64') === encoded, reason);
  } catch {
    throw new Hold(reason);
  }
  return decoded;
}

function readHeader(encoded, expectedHash, sequence, reason) {
  const header = canonical(xdr.LedgerHeader, encoded, 4096, reason);
  requireThat(header.ledgerSeq === sequence && sha256(header.toXDR()) === expectedHash, reason);
  return header;
}

function dataKey(contract, key, durability = persistent) {
  return xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
    contract: Address.fromString(contract).toScAddress(), key, durability,
  })).toXDR('base64');
}

function codeKey(hash) {
  return xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash })).toXDR('base64');
}

function fields(entries, instanceStorage = false) {
  requireThat(Array.isArray(entries), 'invalid-its-stellar-storage');
  const result = new Map();
  for (const { key, val } of entries) {
    // A Soroban unit enum variant is a one-element vector; a struct field is a bare symbol.
    const field = instanceStorage ? (key.type === 'scvVec' && key.value?.length === 1 ? key.value[0] : null) : key;
    if (field?.type !== 'scvSymbol') {
      requireThat(instanceStorage, 'invalid-its-stellar-storage');
      continue;
    }
    const name = scValToNative(field);
    requireThat(!result.has(name), 'invalid-its-stellar-storage');
    result.set(name, val);
  }
  return result;
}

function matches(fields, key, type, expected) {
  const value = fields.get(key);
  if (value?.type !== type) return false;
  if (type === 'scvAddress') return value.equals(Address.fromString(expected).toScVal());
  return scValToNative(value) === expected;
}

function flowValue(value) {
  requireThat(value?.type === 'scvI128', 'invalid-its-stellar-flow');
  const amount = scValToNative(value);
  requireThat(amount >= 0n, 'invalid-its-stellar-flow');
  return amount;
}

function liveStellar(snapshot, review, now, observedAt) {
  const s = review.stellar;
  requireThat(snapshot?.endpoint === s.endpoint &&
    rpc(snapshot.network, 'getNetwork', [])?.passphrase === Networks.TESTNET, 'its-stellar-network-mismatch');
  const latest = rpc(snapshot.latest, 'getLatestLedger', []);
  requireThat(ledger(latest?.sequence) && latest.sequence >= s.reset.sequence && sha(latest.id),
    'its-stellar-reset-mismatch');
  const reset = readHeader(snapshot.resetHeaderXdr, s.reset.hash, s.reset.sequence, 'its-stellar-reset-mismatch');
  const header = readHeader(latest.headerXdr, latest.id, latest.sequence, 'invalid-its-stellar-header');
  const closed = header.scpValue.closeTime;
  requireThat(latest.closeTime === closed.toString() && closed >= reset.scpValue.closeTime &&
    (latest.sequence !== s.reset.sequence || latest.id === s.reset.hash) &&
    (latest.sequence !== s.reset.sequence + 1 || header.previousLedgerHash.toXDR('hex') === s.reset.hash),
    'its-stellar-reset-mismatch');
  requireThat(closed <= BigInt(observedAt) && closed >= BigInt(now - FRESH_SECONDS), 'stale-its-stellar-ledger');
  const tokenId = nativeToScVal(Buffer.from(s.tokenId.slice(2), 'hex'));
  const epoch = nativeToScVal(closed / FLOW_WINDOW, { type: 'u64' });
  const service = dataKey(s.service, instanceKey);
  const wasm = codeKey(Buffer.from(s.wasmSha256, 'hex'));
  const config = dataKey(s.service, xdr.ScVal.scvVec([symbol('TokenIdConfig'), tokenId]));
  const limit = dataKey(s.service, xdr.ScVal.scvVec([symbol('FlowLimit'), tokenId]));
  const outgoing = dataKey(s.service, xdr.ScVal.scvVec([symbol('FlowOut'), tokenId, epoch]), temporary);
  const incoming = dataKey(s.service, xdr.ScVal.scvVec([symbol('FlowIn'), tokenId, epoch]), temporary);
  const trusted = dataKey(s.service, xdr.ScVal.scvVec([symbol('TrustedChain'), nativeToScVal(SEPOLIA)]));
  const manager = dataKey(s.manager, instanceKey);
  const token = dataKey(s.token, instanceKey);
  const keys = [service, wasm, config, limit, outgoing, incoming, trusted, manager, token];
  const result = rpc(snapshot.entries, 'getLedgerEntries', { keys, xdrFormat: 'base64' });
  requireThat(result?.latestLedger === latest.sequence && Array.isArray(result.entries) &&
    result.entries.length <= keys.length, 'its-stellar-ledger-cut-mismatch');
  const entries = new Map();
  for (const row of result.entries) {
    requireThat(row && keys.includes(row.key) && !entries.has(row.key), 'invalid-its-stellar-entry-key');
    requireThat(ledger(row.liveUntilLedgerSeq) && row.liveUntilLedgerSeq > latest.sequence &&
      ledger(row.lastModifiedLedgerSeq) && row.lastModifiedLedgerSeq <= latest.sequence, 'its-stellar-entry-not-live');
    const data = canonical(xdr.LedgerEntryData, row.xdr, 2_000_000, 'invalid-its-stellar-entry-xdr');
    const key = data.type === 'contractData' ? xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData(data.value))
      : data.type === 'contractCode' ? xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode(data.value)) : null;
    requireThat(key?.toXDR('base64') === row.key, 'invalid-its-stellar-entry-key');
    entries.set(row.key, data.value);
  }
  const instance = entries.get(service)?.val;
  requireThat(instance?.type === 'scvContractInstance', 'its-stellar-service-missing');
  const exec = instance.value.executable;
  requireThat(exec.type === 'contractExecutableWasm' && Buffer.from(exec.value.value).toString('hex') === s.wasmSha256,
    'its-stellar-service-wasm-mismatch');
  const code = entries.get(wasm)?.code;
  requireThat(code?.length > 0 && sha256(code) === s.wasmSha256, 'its-stellar-service-code-mismatch');
  const settings = fields(instance.value.storage, true);
  requireThat(matches(settings, 'ChainName', 'scvString', s.chain), 'its-stellar-reset-mismatch');
  requireThat(matches(settings, 'ItsHubAddress', 'scvString', review.hub) &&
    matches(settings, 'Gateway', 'scvAddress', s.gateway), 'its-stellar-routing-mismatch');
  requireThat(entries.get(trusted)?.val.type === 'scvVoid', 'its-stellar-chain-untrusted');
  const registered = entries.get(config)?.val;
  const tokenFields = fields(registered?.type === 'scvMap' ? registered.value : []);
  requireThat(tokenFields.size === 3 && matches(tokenFields, 'token_address', 'scvAddress', s.token) &&
    matches(tokenFields, 'token_manager', 'scvAddress', s.manager) &&
    matches(tokenFields, 'token_manager_type', 'scvU32', s.managerType) &&
    entries.get(manager)?.val.type === 'scvContractInstance' && entries.get(token)?.val.type === 'scvContractInstance',
    'its-stellar-registration-mismatch');
  requireThat(entries.has(limit) && flowValue(entries.get(limit).val) === BigInt(s.flowLimit), 'its-stellar-flow-limit-mismatch');
  // The pinned implementation defaults to zero only when the requested current-epoch temporary entry is absent.
  return { network: 'stellar', sequence: latest.sequence, hash: latest.id, time: closed, limit: BigInt(s.flowLimit),
    out: entries.has(outgoing) ? flowValue(entries.get(outgoing).val) : 0n,
    in: entries.has(incoming) ? flowValue(entries.get(incoming).val) : 0n };
}

function liveSepolia(snapshot, review, now, observedAt) {
  const e = review.sepolia;
  requireThat(snapshot?.endpoint === e.endpoint && rpc(snapshot.chainId, 'eth_chainId', []) === SEPOLIA_ID,
    'its-sepolia-network-mismatch');
  const block = rpc(snapshot.block, 'eth_getBlockByNumber', ['latest', false]);
  requireThat(word(block?.hash) && !/^0x0+$/.test(block.hash) && quantity(block.number) && quantity(block.timestamp),
    'invalid-its-sepolia-block');
  const closed = BigInt(block.timestamp);
  requireThat(closed <= BigInt(observedAt) && closed >= BigInt(now - FRESH_SECONDS), 'stale-its-sepolia-block');
  const at = { blockHash: block.hash, requireCanonical: true };
  const checkCode = (record, address, digest, reason) => {
    const code = rpc(record, 'eth_getCode', [address, at]);
    requireThat(typeof code === 'string' && code.length <= 49_154 && /^0x([a-f0-9]{2})+$/.test(code) &&
      sha256(Buffer.from(code.slice(2), 'hex')) === digest, reason);
  };
  const slot = rpc(snapshot.implementationSlot, 'eth_getStorageAt', [e.service, IMPLEMENTATION_SLOT, at]);
  requireThat(word(slot) && /^0x0{24}/.test(slot) && `0x${slot.slice(26)}` === e.implementation,
    'its-sepolia-implementation-mismatch');
  checkCode(snapshot.proxyCode, e.service, e.proxyCodeSha256, 'its-sepolia-service-code-mismatch');
  checkCode(snapshot.implementationCode, e.implementation, e.implementationCodeSha256, 'its-sepolia-service-code-mismatch');
  checkCode(snapshot.tokenCode, e.token, e.tokenCodeSha256, 'its-sepolia-token-code-mismatch');
  const call = (field, to, functionName, args = []) => {
    const data = encodeFunctionData({ abi: ABI, functionName, args });
    const raw = rpc(snapshot.calls?.[field], 'eth_call', [{ to, data }, at]);
    const reason = 'invalid-its-sepolia-abi-result';
    requireThat(typeof raw === 'string' && raw.length <= 1024 && /^0x([0-9a-f]{2})+$/.test(raw), reason);
    try {
      const result = decodeFunctionResult({ abi: ABI, functionName, data: raw });
      requireThat(encodeFunctionResult({ abi: ABI, functionName, result }) === raw, reason);
      return typeof result === 'string' && /^0x[0-9a-fA-F]{40}$/.test(result) ? result.toLowerCase() : result;
    } catch {
      throw new Hold(reason);
    }
  };
  requireThat(call('chainNameHash', e.service, 'chainNameHash') === keccak256(stringToHex(SEPOLIA)) &&
    call('trustedChain', e.service, 'trustedAddress', [review.stellar.chain]) === 'hub' &&
    call('hub', e.service, 'trustedAddress', ['axelar']) === review.hub &&
    call('gateway', e.service, 'gateway') === e.gateway, 'its-sepolia-routing-mismatch');
  requireThat(call('registeredToken', e.service, 'registeredTokenAddress', [e.tokenId]) === e.token &&
    call('deployedManager', e.service, 'deployedTokenManager', [e.tokenId]) === e.manager &&
    call('managerTokenId', e.manager, 'interchainTokenId') === e.tokenId &&
    call('managerService', e.manager, 'interchainTokenService') === e.service &&
    call('managerToken', e.manager, 'tokenAddress') === e.token &&
    call('managerType', e.manager, 'implementationType') === BigInt(e.managerType), 'its-sepolia-registration-mismatch');
  const limit = call('flowLimit', e.manager, 'flowLimit');
  requireThat(limit === BigInt(e.flowLimit), 'its-sepolia-flow-limit-mismatch');
  return { network: SEPOLIA, number: block.number, hash: block.hash, time: closed, limit,
    in: call('flowIn', e.manager, 'flowInAmount'), out: call('flowOut', e.manager, 'flowOutAmount') };
}

function checkFlow(state, amount, flow) {
  const next = state[flow] + amount;
  const opposite = state[flow === 'out' ? 'in' : 'out'];
  const stellar = state.network === 'stellar';
  const ok = amount <= state.limit && (stellar
    ? next <= STELLAR_MAX && next - opposite <= state.limit && opposite - next <= state.limit
    : next <= SEPOLIA_MAX && opposite + state.limit <= SEPOLIA_MAX && next <= opposite + state.limit);
  requireThat(ok, stellar ? 'its-stellar-flow-capacity' : 'its-sepolia-flow-capacity');
}

function checkedSnapshot(review, capture, operation, now, observedAt) {
  validateReview(review, now);
  const direction = operation?.direction;
  requireThat((direction === 'forward' || direction === 'reverse') &&
    positive(operation.stellarAmount, BigInt(review.stellar.maxAmount)) &&
    positive(operation.sepoliaAmount, BigInt(review.sepolia.maxAmount)), 'its-operation-outside-review');
  requireThat(timestamp(observedAt) && observedAt <= now, 'invalid-its-observation-time');
  const stellar = liveStellar(capture?.stellar, review, now, observedAt);
  const sepolia = liveSepolia(capture?.sepolia, review, now, observedAt);
  const window = BigInt(now) / FLOW_WINDOW;
  requireThat(stellar.time / FLOW_WINDOW === window && sepolia.time / FLOW_WINDOW === window, 'its-flow-window-mismatch');
  checkFlow(stellar, BigInt(operation.stellarAmount), direction === 'forward' ? 'out' : 'in');
  checkFlow(sepolia, BigInt(operation.sepoliaAmount), direction === 'forward' ? 'in' : 'out');
  return { direction, stellar, sepolia, window };
}

/**
 * Compare decoded, externally collected JSON-RPC receipts to an independently pinned review.
 * Captured RPC calls are `{ request, response }` pairs scoped to the endpoint in each chain record.
 * Stellar also requires the reviewed post-reset checkpoint's raw header XDR. This checks the
 * checkpoint, its direct successor if observed, and the service's exact on-chain chain name.
 * This does not prove historical ancestry across a ledger gap.
 * Both amounts are separately reviewed local units; this does not infer precision, quote conversion,
 * authenticate the receipt provider, prove Hub state, authorize execution, or attest delivery.
 * `now` is the operator's clock in Unix seconds.
 */
export function verifyItsSnapshot(review, capture, operation, { now = Math.floor(Date.now() / 1000) } = {}) {
  try {
    const { direction, stellar, sepolia } = checkedSnapshot(review, capture, operation, now, now);
    return { status: 'verified-deployment-snapshot', tokenId: review.stellar.tokenId, direction,
      stellar: { ledger: stellar.sequence, hash: stellar.hash, flowLimit: stellar.limit.toString() },
      sepolia: { block: sepolia.number, hash: sepolia.hash, flowLimit: sepolia.limit.toString() } };
  } catch (error) {
    if (!(error instanceof Hold)) throw error;
    return { status: 'held', reason: error.message };
  }
}

// The offline observer accepts only this fabricated deployment identity, not a claimed
// fixture origin wrapped around addresses from a real review.
const fixtureToken = `0x${'ee'.repeat(32)}`;
const fixtureStellar = [1, 2, 3, 4].map(byte => StrKey.encodeContract(Buffer.alloc(32, byte)));
const fixtureSepolia = ['11', '22', '33', '44', '55'].map(byte => `0x${byte.repeat(20)}`);

function fixtureDeployment(review) {
  const { stellar: s, sepolia: e } = review;
  return s?.chain === 'stellar-its-fixture' && e?.chain === SEPOLIA &&
    review.hub === `axelar1${'q'.repeat(38)}` &&
    // The controlled route burns and mints without an approval transaction.
    s.managerType === 4 && e.managerType === 4 && s.tokenId === fixtureToken && e.tokenId === fixtureToken &&
    text(s.endpoint, /^https:\/\/stellar\.example\/rpc$/) && text(e.endpoint, /^https:\/\/sepolia\.example\/rpc$/) &&
    [s.service, s.gateway, s.token, s.manager].every((value, i) => value === fixtureStellar[i]) &&
    [e.service, e.implementation, e.gateway, e.token, e.manager].every((value, i) => value === fixtureSepolia[i]);
}

function checkedPreflightCut(snapshot, evidence, nowMs) {
  const { direction, at, dueAt } = snapshot;
  const { review, capture, reviewDigest } = evidence ?? {};
  const { source, target } = routes.its;
  const forward = direction === 'forward';
  requireThat(same(snapshot.source, forward ? source : target) && same(snapshot.target, forward ? target : source) &&
    same(snapshot.route, routes.its[direction]), 'its-fixture-route-mismatch');
  requireThat(snapshot.ready === true, 'unconfirmed-its-observation');
  requireThat(time(nowMs) && time(at) && at <= nowMs && nowMs - at <= FRESH && capture?.at === at,
    'invalid-its-observation-time');
  requireThat(review?.source === 'local-fixture' && capture.source === review.source && fixtureDeployment(review),
    'unapproved-its-fixture-origin');
  requireThat(sha(reviewDigest) && capture.reviewDigest === reviewDigest && routeDigest(review) === reviewDigest,
    'its-review-digest-mismatch');
  requireThat(timestamp(review.expiresAt) && time(dueAt) && dueAt > nowMs && Math.ceil(dueAt / 1000) <= review.expiresAt,
    'its-review-expired-or-outlasted');
  const { stellar, sepolia, window } = checkedSnapshot(review, capture, {
    direction, stellarAmount: source.unit, sepoliaAmount: target.unit,
  }, Math.floor(nowMs / 1000), Math.floor(at / 1000));

  // Dispatch requires now < dueAt. Clamp to the first deadline, without extending an inclusive
  // whole-second freshness check into the following second.
  const oldest = Math.min(Number(stellar.time), Number(sepolia.time));
  const deadline = Math.min(dueAt, at + FRESH, (oldest + FRESH_SECONDS) * 1000,
    Number((window + 1n) * FLOW_WINDOW) * 1000);
  requireThat(nowMs < deadline, 'its-evidence-window-expired');
  // Use the verified ledger/block and flow counters, not incidental RPC IDs,
  // for the journal's simultaneous-observation conflict check.
  return { deadline, stellar, sepolia };
}

function checkItsPreflight(snapshot, evidence, nowMs, reviewed = false) {
  if (snapshot?.lane !== 'its' || !['forward', 'reverse'].includes(snapshot.direction)) {
    throw new Error('An exact controlled ITS direction is required.');
  }
  let cut;
  try {
    cut = checkedPreflightCut(snapshot, evidence, nowMs);
  } catch (error) {
    if (!(error instanceof Hold)) throw error;
    return { status: 'held', synthetic: true, ready: false, reason: error.message };
  }
  const { deadline: dueAt, stellar, sepolia } = cut;
  const result = { status: 'observed', synthetic: true, ready: true, reason: null,
    snapshot: dueAt === snapshot.dueAt ? snapshot : { ...snapshot, dueAt } };
  if (!reviewed) return result;
  const laneDigest = evidence.reviewDigest;
  const entries = evidence.capture.stellar.entries.response.result.entries
    .map(({ key, xdr, lastModifiedLedgerSeq, liveUntilLedgerSeq }) => [key, xdr, lastModifiedLedgerSeq, liveUntilLedgerSeq])
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  const stateDigest = sha256(JSON.stringify({ laneDigest, stellar, sepolia, entries },
    (_, value) => typeof value === 'bigint' ? String(value) : value));
  return { ...result, laneDigest, stateDigest, artifactDigest: routeDigest(evidence.capture) };
}

// The private journal owns publication and supplies its trusted transaction time.
export function checkReviewedItsPreflight(snapshot, evidence, nowMs) {
  return checkItsPreflight(snapshot, evidence, nowMs, true);
}

/**
 * Publish synthetic controls through the existing treasury observer. `nowMs` comes from
 * the trusted operator clock; `reviewDigest` is retained independently of the capture.
 * Use the private transfer review's `publishItsPreflight` to pin a publication for attachment.
 * This does not attest deployment, delivery, balances, or permission to transfer.
 */
export function observeItsPreflight(treasury, observer, snapshot, evidence, nowMs) {
  let checked;
  try {
    checked = checkItsPreflight(snapshot, evidence, nowMs);
  } catch (error) {
    if (snapshot?.lane === 'its' && ['forward', 'reverse'].includes(snapshot.direction)) {
      treasury.refuseLane(observer, 'its', snapshot.at);
    }
    throw error;
  }
  if (!checked.ready) {
    treasury.refuseLane(observer, 'its', snapshot.at);
    return checked;
  }
  const { snapshot: bounded, ...status } = checked;
  return { ...status, operation: treasury.observe(observer, bounded, 'its') };
}
