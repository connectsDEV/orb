import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import test from 'node:test';
import { ARTIFACT, EXERCISE, PROJECT } from '../index.mjs';
import { digest } from '../policy.mjs';
import { consentRoles, journalFixture, receipts, snapshot } from '../rehearsal-fixtures.mjs';
import { evidenceContinuity, inspectSettlement } from '../settlement.mjs';
import { openTransferReview } from '../transfer-review.mjs';
import { observeItsPreflight, verifyItsSnapshot } from './preflight.mjs';

const { Address, Networks, StrKey, nativeToScVal, xdr } =
  createRequire(new URL('../../../tools/stellar/package.json', import.meta.url))('@stellar/stellar-sdk');
const { parseAbi, encodeFunctionData, encodeFunctionResult, keccak256, stringToHex } =
  createRequire(new URL('../../../kit/package.json', import.meta.url))('viem');
const now = 1_800_000_300;
const ledger = 800;
const minLedger = 100;
const blockHash = `0x${'a7'.repeat(32)}`;
const blockRef = { blockHash, requireCanonical: true };
const slot = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
const tokenId = `0x${'ee'.repeat(32)}`;
const rawWasm = Buffer.from('0061736d01000000', 'hex');
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const b64 = value => value.toXDR('base64');
const addr = n => `0x${n.repeat(20)}`;
const contract = n => StrKey.encodeContract(Buffer.alloc(32, n));
const sym = xdr.ScVal.scvSymbol;
const vec = xdr.ScVal.scvVec;
const i128 = value => nativeToScVal(value, { type: 'i128' });
const { persistent, temporary } = xdr.ContractDataDurability;
const operation = { direction: 'forward', stellarAmount: '7', sepoliaAmount: '70' };

function header(sequence, closeTime, previousLedgerHash = '00'.repeat(32)) {
  const nullHash = Buffer.alloc(32);
  const value = new xdr.LedgerHeader({ ledgerSeq: sequence, ledgerVersion: 27,
    scpValue: new xdr.StellarValue({ txSetHash: nullHash, closeTime: BigInt(closeTime), upgrades: [],
      ext: xdr.StellarValueExt.stellarValueBasic() }),
    totalCoins: 0n, feePool: 0n, inflationSeq: 0, idPool: 0n, baseFee: 100, baseReserve: 100,
    maxTxSetSize: 100, previousLedgerHash: Buffer.from(previousLedgerHash, 'hex'), txSetResultHash: nullHash, bucketListHash: nullHash,
    skipList: [nullHash, nullHash, nullHash, nullHash], ext: xdr.LedgerHeaderExt.v0() });
  return { sequence, hash: sha256(value.toXDR()), encoded: b64(value) };
}

function map(values, key = sym) {
  return Object.keys(values).sort().map(name => new xdr.ScMapEntry({ key: key(name), val: values[name] }));
}

function fixture({ observedWasm, reviewedWasm, stellarService, observedStellarChain, trustedChain,
  offline = false, stellarManager = offline ? 4 : 2, sepoliaManager = 4,
  stellarLimit = offline ? 100_000_000n : 100n, stellarOut = 20n,
  sepoliaLimit = offline ? 100_000_000n : 1000n, sepoliaIn = 150n, stellarAt = now - 5, sepoliaAt = now - 8,
  resetSequence = minLedger, wrongPredecessor = false } = {}) {
  const reset = header(resetSequence, now - 10_000);
  const latest = header(ledger, stellarAt, wrongPredecessor ? '17'.repeat(32) : reset.hash);
  const review = { operatorKind: 'stellar-js-sdk', abi: 'axelar-its-v2.1.1', expiresAt: now + (offline ? 600 : 30),
    hub: `axelar1${'q'.repeat(38)}`,
    stellar: { chain: offline ? 'stellar-its-fixture' : 'stellar-2026-q1-2',
      service: stellarService ?? contract(1), gateway: contract(2),
      token: contract(3), manager: contract(4), managerType: stellarManager, tokenId, endpoint: 'https://stellar.example/rpc',
      wasmSha256: reviewedWasm ?? sha256(rawWasm), reset: { sequence: resetSequence, hash: reset.hash },
      flowLimit: offline ? '100000000' : '100', maxAmount: offline ? '10000000' : '9' },
    sepolia: { chain: 'ethereum-sepolia', service: addr('11'), implementation: addr('22'), gateway: addr('33'),
      token: addr('44'), manager: addr('55'), managerType: sepoliaManager, tokenId, endpoint: 'https://sepolia.example/rpc',
      proxyCodeSha256: sha256(Buffer.from('6001', 'hex')), implementationCodeSha256: sha256(Buffer.from('6002', 'hex')),
      tokenCodeSha256: sha256(Buffer.from('6003', 'hex')), flowLimit: offline ? '100000000' : '1000',
      maxAmount: offline ? '10000000' : '90' } };
  const { stellar: s, sepolia: e } = review;
  let id = 0;
  const rpc = (method, params, result) => ({
    request: { jsonrpc: '2.0', id: ++id, method, params }, response: { jsonrpc: '2.0', id, result },
  });
  const stAddress = address => Address.fromString(address).toScVal();
  const x = xdr.ScVal.scvLedgerKeyContractInstance();
  const status = xdr.ScVal.scvVoid();
  const storage = map({ ChainName: xdr.ScVal.scvString(observedStellarChain ?? s.chain), Gateway: stAddress(s.gateway),
    ItsHubAddress: xdr.ScVal.scvString(review.hub) }, name => vec([sym(name)]));
  const instance = (hash, storage) => xdr.ScVal.scvContractInstance(new xdr.ScContractInstance({
    executable: xdr.ContractExecutable.contractExecutableWasm(Buffer.from(hash, 'hex')), storage,
  }));
  const entry = (key, data) => ({ key: b64(key), xdr: b64(data), lastModifiedLedgerSeq: ledger - 1,
    liveUntilLedgerSeq: ledger + 300 });
  const contractEntry = (contract, key, val, durability = persistent) => {
    const value = new xdr.ContractDataEntry({ ext: xdr.ExtensionPoint.v0(),
      contract: Address.fromString(contract).toScAddress(), key, val, durability });
    return entry(xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData(value)), xdr.LedgerEntryData.contractData(value));
  };
  const wasmHash = Buffer.from(s.wasmSha256, 'hex');
  const wasm = entry(xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: wasmHash })),
    xdr.LedgerEntryData.contractCode(new xdr.ContractCodeEntry({
      ext: xdr.ContractCodeEntryExt.v0(), hash: wasmHash, code: rawWasm,
    })));
  const stTokenId = xdr.ScVal.scvBytes(Buffer.from(tokenId.slice(2), 'hex'));
  const epoch = xdr.ScVal.scvU64(BigInt(Math.floor(stellarAt / 21_600)));
  const config = contractEntry(s.service, vec([sym('TokenIdConfig'), stTokenId]), xdr.ScVal.scvMap(map({
    token_address: stAddress(s.token), token_manager: stAddress(s.manager), token_manager_type: xdr.ScVal.scvU32(stellarManager),
  })));
  const flowLimit = contractEntry(s.service, vec([sym('FlowLimit'), stTokenId]), i128(stellarLimit));
  const out = contractEntry(s.service, vec([sym('FlowOut'), stTokenId, epoch]), i128(stellarOut), temporary);
  const missingIn = contractEntry(s.service, vec([sym('FlowIn'), stTokenId, epoch]), i128(0n), temporary);
  const service = contractEntry(s.service, x, instance(observedWasm ?? s.wasmSha256, storage));
  const trusted = contractEntry(s.service, vec([sym('TrustedChain'), xdr.ScVal.scvString(e.chain)]), status);
  const manager = contractEntry(s.manager, x, instance(s.wasmSha256, null));
  const token = contractEntry(s.token, x, xdr.ScVal.scvContractInstance(new xdr.ScContractInstance({
    executable: xdr.ContractExecutable.contractExecutableStellarAsset(), storage: null,
  })));
  const keys = [service, wasm, config, flowLimit, out, missingIn, trusted, manager, token].map(row => row.key);
  const call = (signature, name, to, args, result) => {
    const abi = parseAbi([signature]);
    return rpc('eth_call', [{ to, data: encodeFunctionData({ abi, functionName: name, args }) }, { ...blockRef }],
      encodeFunctionResult({ abi, functionName: name, result }));
  };
  const view = (name, type, result, to = e.manager) => call(`function ${name}() view returns (${type})`, name, to, [], result);
  const tokenView = (name, result) => call(`function ${name}(bytes32 tokenId) view returns (address)`, name, e.service, [tokenId], result);
  const trust = (chain, result) => call('function trustedAddress(string chain) view returns (string)',
    'trustedAddress', e.service, [chain], result);
  const capture = { stellar: { endpoint: s.endpoint, resetHeaderXdr: reset.encoded,
    network: rpc('getNetwork', [], { passphrase: Networks.TESTNET }),
    latest: rpc('getLatestLedger', [], { sequence: ledger, id: latest.hash, headerXdr: latest.encoded, closeTime: `${stellarAt}` }),
    entries: rpc('getLedgerEntries', { keys, xdrFormat: 'base64' },
      { latestLedger: ledger, entries: [service, wasm, config, flowLimit, out, trusted, manager, token] }) },
  sepolia: { endpoint: e.endpoint, chainId: rpc('eth_chainId', [], '0xaa36a7'),
    block: rpc('eth_getBlockByNumber', ['latest', false], { hash: blockHash, number: '0xb322', timestamp: `0x${sepoliaAt.toString(16)}` }),
    implementationSlot: rpc('eth_getStorageAt', [e.service, slot, { ...blockRef }], `0x${'00'.repeat(12)}${e.implementation.slice(2)}`),
    proxyCode: rpc('eth_getCode', [e.service, { ...blockRef }], '0x6001'),
    implementationCode: rpc('eth_getCode', [e.implementation, { ...blockRef }], '0x6002'),
    tokenCode: rpc('eth_getCode', [e.token, { ...blockRef }], '0x6003'),
    calls: { chainNameHash: view('chainNameHash', 'bytes32', keccak256(stringToHex(e.chain)), e.service),
      trustedChain: trust(trustedChain ?? s.chain, 'hub'), hub: trust('axelar', review.hub),
      gateway: view('gateway', 'address', e.gateway, e.service), registeredToken: tokenView('registeredTokenAddress', e.token),
      deployedManager: tokenView('deployedTokenManager', e.manager), managerTokenId: view('interchainTokenId', 'bytes32', tokenId),
      managerService: view('interchainTokenService', 'address', e.service), managerToken: view('tokenAddress', 'address', e.token),
      managerType: view('implementationType', 'uint256', BigInt(sepoliaManager)), flowLimit: view('flowLimit', 'uint256', sepoliaLimit),
      flowIn: view('flowInAmount', 'uint256', sepoliaIn), flowOut: view('flowOutAmount', 'uint256', 200n) } } };
  return { review, capture, rows: { service, wasm, flowLimit, manager, trusted } };
}

const verify = ({ review, capture }, action = operation) => verifyItsSnapshot(review, capture, action, { now });
function held(run, reason, action) {
  assert.deepEqual(verify(run, action), { status: 'held', reason });
}

// Only synthetic receipts positively exercise the verifier; none are network observations.
test('validates both directions against independently supplied pins, not delivery', () => {
  const run = fixture();
  for (const direction of ['forward', 'reverse']) {
    assert.deepEqual(verify(run, { ...operation, direction }), {
      status: 'verified-deployment-snapshot', tokenId, direction,
      stellar: { ledger, hash: run.capture.stellar.latest.response.result.id, flowLimit: '100' },
      sepolia: { block: '0xb322', hash: blockHash, flowLimit: '1000' },
    });
  }
});

test('requires a direct Stellar successor to name the reviewed reset hash', () => {
  const resetSequence = ledger - 1;
  held(fixture({ resetSequence, wrongPredecessor: true }), 'its-stellar-reset-mismatch');
  const linked = fixture({ resetSequence });
  assert.deepEqual(verify(linked).stellar, {
    ledger, hash: linked.capture.stellar.latest.response.result.id, flowLimit: '100',
  });
  const gap = fixture({ wrongPredecessor: true });
  assert.equal(verify(gap).status, 'verified-deployment-snapshot');
});

test('applies absolute net flow on Stellar and directional net flow on Sepolia', () => {
  const reverse = { ...operation, direction: 'reverse' };
  held(fixture({ stellarOut: 108n }), 'its-stellar-flow-capacity', reverse);
  assert.equal(verify(fixture({ sepoliaIn: 1_271n }), reverse).status, 'verified-deployment-snapshot');
});

test('holds the documented catalog vs live Stellar service WASM conflict', () => {
  held(fixture({ stellarService: 'CC7LAC4S7KAPIM26WKWFSOXWLNLSG7EXTC2EVY2H2UPKSTX3Z2A7M5YP',
    reviewedWasm: '827225d8911a0034b6059f6279453b8d6a09a9510b061026bdcbdbe19f918d0d',
    observedWasm: 'efab35c2a267bd2b80f089068a2a8769687fea53af0648034d5469ab36266f3b' }),
  'its-stellar-service-wasm-mismatch');
});

test('rejects both documented AXE IDs as a single pair even when both contracts exist', () => {
  const run = fixture();
  run.review.stellar.tokenId = '0x1600ee6a7b3810f8a277226b0f3a54cc9f92eb2e0456fc64578a78762ab7f838';
  run.review.sepolia.tokenId = '0x7ad51200f49ebfc24aeaf79490ed545f1d803e1cf4ba8fb09db88640b9781cb0';
  held(run, 'its-token-id-mismatch');
});

test('does not accept operator kinds without the documented Stellar SDK path', () => {
  const run = fixture();
  run.review.operatorKind = 'stellar-cli';
  held(run, 'unsupported-its-operator');
});

test('holds missing or archived TTL and a substituted LedgerEntryData value', () => {
  for (const ttl of [undefined, 0, ledger, ledger - 1]) {
    const run = fixture();
    run.rows.manager.liveUntilLedgerSeq = ttl;
    held(run, 'its-stellar-entry-not-live');
  }
  const missingServiceTtl = fixture();
  delete missingServiceTtl.rows.service.liveUntilLedgerSeq;
  held(missingServiceTtl, 'its-stellar-entry-not-live');
  const wrongValue = fixture();
  wrongValue.rows.service.xdr = wrongValue.rows.manager.xdr;
  held(wrongValue, 'invalid-its-stellar-entry-key');
  const noncanonical = fixture();
  noncanonical.rows.service.xdr += '\n';
  held(noncanonical, 'invalid-its-stellar-entry-xdr');
});

test('checks code bytes in addition to the service executable and proxy slot address', () => {
  const stellar = fixture();
  const wasm = xdr.LedgerEntryData.fromXDR(stellar.rows.wasm.xdr, 'base64').value;
  stellar.rows.wasm.xdr = b64(xdr.LedgerEntryData.contractCode(new xdr.ContractCodeEntry({ ...wasm, code: Buffer.from('not-wasm') })));
  held(stellar, 'its-stellar-service-code-mismatch');
  const wrongSlot = fixture();
  wrongSlot.capture.sepolia.implementationSlot.response.result = `0x${'ff'.repeat(12)}${'22'.repeat(20)}`;
  held(wrongSlot, 'its-sepolia-implementation-mismatch');
  for (const key of ['proxyCode', 'implementationCode']) {
    const changedRuntime = fixture();
    changedRuntime.capture.sepolia[key].response.result = '0x6003';
    held(changedRuntime, 'its-sepolia-service-code-mismatch');
  }
  const missingAsset = fixture();
  missingAsset.capture.sepolia.tokenCode.response.result = '0x';
  held(missingAsset, 'its-sepolia-token-code-mismatch');
});

test('requires reviewed reset, exact chain names, and receipts from a single cut of each chain', () => {
  const reset = fixture();
  reset.review.stellar.reset.hash = '11'.repeat(32);
  held(reset, 'its-stellar-reset-mismatch');
  held(fixture({ observedStellarChain: 'stellar-2026-q1-3' }), 'its-stellar-reset-mismatch');
  held(fixture({ trustedChain: 'Stellar-2026-q1-2' }), 'invalid-its-eth_call-receipt');
  const untrusted = fixture();
  untrusted.capture.stellar.entries.response.result.entries = untrusted.capture.stellar.entries.response.result.entries
    .filter(row => row !== untrusted.rows.trusted);
  held(untrusted, 'its-stellar-chain-untrusted');
  const ledgerCut = fixture();
  ledgerCut.capture.stellar.entries.response.result.latestLedger++;
  held(ledgerCut, 'its-stellar-ledger-cut-mismatch');
  const blockCut = fixture();
  blockCut.capture.sepolia.calls.flowLimit.request.params[1].blockHash = `0x${'19'.repeat(32)}`;
  held(blockCut, 'invalid-its-eth_call-receipt');
  const manager = fixture();
  manager.capture.sepolia.calls.managerType.response.result = `0x${'0'.repeat(63)}2`;
  held(manager, 'its-sepolia-registration-mismatch');
  const token = fixture();
  token.capture.sepolia.calls.managerTokenId.response.result = `0x${'f0'.repeat(32)}`;
  held(token, 'its-sepolia-registration-mismatch');
});

test('cannot turn missing, unbounded, changed, exhausted or stale flow observations into a pass', () => {
  const missing = fixture();
  missing.capture.stellar.entries.response.result.entries = missing.capture.stellar.entries.response.result.entries
    .filter(row => row !== missing.rows.flowLimit);
  held(missing, 'its-stellar-flow-limit-mismatch');
  const missingEvm = fixture();
  delete missingEvm.capture.sepolia.calls.flowLimit;
  held(missingEvm, 'invalid-its-eth_call-receipt');
  held(fixture({ stellarLimit: 0n }), 'its-stellar-flow-limit-mismatch');
  held(fixture({ sepoliaLimit: 0n }), 'its-sepolia-flow-limit-mismatch');
  held(fixture({ stellarLimit: 99n }), 'its-stellar-flow-limit-mismatch');
  held(fixture({ stellarOut: 94n }), 'its-stellar-flow-capacity');
  held(fixture({ sepoliaIn: 1_131n }), 'its-sepolia-flow-capacity');
  held(fixture({ stellarAt: now - 301 }), 'stale-its-stellar-ledger');
  held(fixture({ sepoliaAt: now + 1 }), 'stale-its-sepolia-block');
  held(fixture(), 'its-operation-outside-review', { ...operation, stellarAmount: '10' });
});

const nowMs = now * 1000;
const request = { obligation: 'its-reserve-shortfall', lane: 'its', direction: 'forward' };
const itsSnapshot = (at, changes) => snapshot('its', request.obligation, at, changes);

function book(t, reviewed = false) {
  const dir = mkdtempSync(join(tmpdir(), 'bagle-its-observer-'));
  const f = journalFixture(join(dir, 'treasury.db'));
  f.now = nowMs;
  if (reviewed) {
    const open = () => openTransferReview({ path: f.path, principals: f.roles, clock: () => f.now });
    f.review = open();
    f.reopen = () => { f.review.close(); f.open(); f.review = open(); };
  }
  t.after(() => {
    f.review?.close();
    f.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return f;
}

function offlineCapture(at, options, reviewChanges) {
  const { review, capture } = fixture({ ...options, offline: true });
  review.source = 'local-fixture';
  reviewChanges?.(review);
  const reviewDigest = sha256(JSON.stringify(review));
  return { review, reviewDigest, capture: { ...capture, source: 'local-fixture', at, reviewDigest } };
}

const publish = (f, state, evidence, clock = f.now) => observeItsPreflight(f.host, f.roles.observer, state, evidence, clock);

function grantTerms(f, plan, expiresAt, fixtureEndsAt) {
  return { id: 'its-initial', project: PROJECT, exercise: EXERCISE, artifact: ARTIFACT,
    planId: plan.planId, issuedAt: f.now, expiresAt, fixtureEndsAt };
}

function grantAndConsent(f, plan, terms) {
  const grant = f.host.grant(f.roles.owner, terms);
  for (const role of consentRoles(plan)) f.host.consent(f.roles[role], grant, plan.planId);
  return grant;
}

function reserveReviewed(f, state, pins) {
  const { roles, host, now } = f;
  const plan = host.propose(roles.proposer, request);
  const grant = grantAndConsent(f, plan, grantTerms(f, plan, now + 60_000, state.dueAt));
  host.reserve(roles.operator, plan.planId, grant);
  const { operation, planId, direction } = plan;
  const identity = { operation, planId, direction, sourceEpoch: plan.source.epoch, destinationEpoch: plan.target.epoch };
  const sourceTx = digest('its-public-source');
  const destinationTx = digest('its-public-destination');
  const provenance = 'synthetic';
  const terms = { ...identity, grantId: grant, lane: 'its', selectedAt: now, provenance,
    laneDigest: pins.laneDigest, artifactDigest: pins.artifactDigest,
    envelopeDigest: digest('its-public-envelope'), sourceTx, approvalTx: null };
  const reviewDigest = digest(terms);
  const fees = Object.fromEntries(plan.fees.map(({ kind, network, payer }) => {
    const source = network === plan.source.network;
    return [kind, { network, payer, epoch: source ? identity.sourceEpoch : identity.destinationEpoch,
      transaction: source ? sourceTx : destinationTx, amount: '1', final: true }];
  }));
  const pending = { ...identity, provenance, sourceTx, destinationTx: null, packetId: digest('its-public-packet'),
    sourceAt: now, destinationAt: null, status: 'pending', sourceDigest: digest('its-public-source-receipt'),
    evidenceDigest: digest('its-public-pending'), externallyVerified: false, transferPass: false,
    fees: Object.fromEntries(Object.entries(fees).filter(([, fee]) => fee.network === plan.source.network)) };
  const final = { ...pending, destinationTx, destinationAt: now + 1, status: 'observed', fees,
    evidenceDigest: digest('its-public-final') };
  return { terms, pending, final,
    bind: (chosen = terms) => f.review.bind(roles.owner, chosen, digest(chosen)),
    dispatch: () => f.host.dispatch(roles.operator, planId, grant),
    observe: receipt => f.review.observeReference(roles.observer, planId, reviewDigest, receipt),
    inspect: () => f.review.inspect(roles.auditor, planId, reviewDigest) };
}

test('only the reserved reviewed ITS publication can bind and receive independent references', t => {
  const f = book(t, true);
  const state = itsSnapshot(f.now);
  const evidence = offlineCapture(f.now);
  const matching = f.review.publishItsPreflight(f.roles.observer, state, evidence);
  assert.deepEqual(matching, { status: 'observed', synthetic: true, ready: true, reason: null,
    operation: digest(ARTIFACT, PROJECT, request.obligation), laneDigest: evidence.reviewDigest,
    artifactDigest: sha256(JSON.stringify(evidence.capture)) });
  const transfer = reserveReviewed(f, state, matching);
  f.reopen();
  // Both alternatives describe the same fixture symbols, contracts and token ID.
  const other = offlineCapture(f.now, {}, review => { review.stellar.maxAmount = '11000000'; });
  for (const change of [
    { laneDigest: other.reviewDigest },
    { artifactDigest: sha256(JSON.stringify(other.capture)) },
    { laneDigest: other.reviewDigest, artifactDigest: sha256(JSON.stringify(other.capture)) },
  ]) assert.throws(() => transfer.bind({ ...transfer.terms, ...change }), /Original reviewed ITS publication/);
  assert.throws(transfer.inspect, /No matching review/);
  assert.throws(() => transfer.observe(transfer.pending), /dispatched/);
  assert.equal(transfer.bind().state, 'bound');
  assert.throws(() => transfer.observe(transfer.pending), /dispatched/);
  f.reopen();
  assert.deepEqual(transfer.inspect().terms, transfer.terms);
  // An exact retry by the independent observer does not replace the pinned publication.
  assert.deepEqual(f.review.publishItsPreflight(f.roles.observer, state, evidence), matching);
  assert.equal(transfer.dispatch().planId, transfer.terms.planId);
  for (const [field, value] of [
    ['sourceTx', digest('substituted-source')], ['packetId', transfer.terms.sourceTx], ['transferPass', true],
  ]) assert.throws(() => transfer.observe({ ...transfer.pending, [field]: value }), /Substituted/);
  assert.throws(() => transfer.observe(transfer.final), /window/);
  assert.throws(() => transfer.observe({ ...transfer.pending, fees: {} }), /fee/);
  assert.deepEqual(transfer.observe(transfer.pending), transfer.pending);
  f.now++;
  const next = offlineCapture(f.now);
  f.review.publishItsPreflight(f.roles.observer, itsSnapshot(f.now, { dueAt: f.now + 59_999 }), next);
  f.host.stop(f.roles.owner);
  f.now += 900_000;
  f.reopen();
  assert.throws(() => transfer.observe({ ...transfer.final, sourceDigest: digest('changed-source') }), /Changed/);
  assert.deepEqual(transfer.observe(transfer.final), transfer.final);
  assert.deepEqual(transfer.inspect().evidence, transfer.final);
  assert.equal(transfer.inspect().journalStatus, 'unknown');
  assert.equal(transfer.inspect().transferPass, false);
});

for (const standalone of ['raw snapshot', 'standalone preflight']) {
  test(`a substituted ITS review does not publish and ${standalone} cannot be attached retroactively`, t => {
    const f = book(t, true);
    const state = itsSnapshot(f.now);
    const proof = offlineCapture(f.now);
    const fake = offlineCapture(f.now, {}, review => { review.stellar.maxAmount = '11000000'; });
    const foreign = offlineCapture(f.now, { stellarService: contract(5) });
    const publish = (actor, evidence) => f.review.publishItsPreflight(actor, state, evidence);
    assert.throws(() => publish(f.roles.operator, proof), /Independent observer/);
    assert.deepEqual(publish(f.roles.observer, foreign),
      { status: 'held', synthetic: true, ready: false, reason: 'unapproved-its-fixture-origin' });
    assert.deepEqual(publish(f.roles.observer, { ...fake, reviewDigest: proof.reviewDigest, capture: proof.capture }),
      { status: 'held', synthetic: true, ready: false, reason: 'its-review-digest-mismatch' });
    assert.throws(() => f.host.propose(f.roles.proposer, request), /No independent evidence/);
    f.now++;
    const fresh = itsSnapshot(f.now, { dueAt: f.now + 60_000 });
    const good = offlineCapture(f.now);
    if (standalone === 'raw snapshot') f.host.observe(f.roles.observer, fresh);
    else assert.equal(observeItsPreflight(f.host, f.roles.observer, fresh, good, f.now).ready, true);
    const transfer = reserveReviewed(f, fresh, { laneDigest: good.reviewDigest, artifactDigest: sha256(JSON.stringify(good.capture)) });
    f.reopen();
    assert.throws(transfer.bind, /Original reviewed ITS publication/);
    assert.equal(f.review.publishItsPreflight(f.roles.observer, fresh, good).ready, true);
    assert.throws(transfer.bind, /Original reviewed ITS publication/);
    assert.throws(transfer.inspect, /No matching review/);
    // The unbound synthetic reservation remains usable, but has no evidence attachment.
    transfer.dispatch();
    assert.throws(() => transfer.observe(transfer.pending), /dispatched review/);
  });
}

test('a draft journal needs its original verified publication again and then fences standalone replacements', t => {
  const f = book(t, true);
  const state = itsSnapshot(f.now), proof = offlineCapture(f.now);
  const publish = () => f.review.publishItsPreflight(f.roles.observer, state, proof);
  const pinned = publish();
  const transfer = reserveReviewed(f, state, pinned);
  transfer.bind();
  const old = new DatabaseSync(f.path);
  try {
    old.exec(`DROP TRIGGER transfer_its_clear_v1;
      CREATE TRIGGER transfer_its_clear_v1 AFTER UPDATE OF evidence ON snapshot
      WHEN OLD.evidence <> NEW.evidence
      BEGIN
        DELETE FROM transfer_its_publication_v1 WHERE root=OLD.root AND leg=OLD.leg;
      END;
      DROP VIEW transfer_its_current_v2;
      DROP TABLE transfer_its_observation_v2;`);
  } finally {
    old.close();
  }
  f.reopen();
  assert.throws(transfer.dispatch, /Bound transfer selection/);
  assert.deepEqual(publish(), pinned);
  assert.deepEqual(publish(), pinned);
  assert.equal(observeItsPreflight(f.host, f.roles.observer, state, proof, f.now).ready, true);
  f.reopen();
  assert.throws(transfer.dispatch, /Bound transfer selection/);
  assert.equal(transfer.inspect().journalStatus, 'reserved');
});

test('a legacy flow-only digest cannot authorize dispatch or poison verification of the original deployment', t => {
  const f = book(t, true);
  const state = itsSnapshot(f.now), proof = offlineCapture(f.now);
  const publish = () => f.review.publishItsPreflight(f.roles.observer, state, proof);
  const pinned = publish();
  const transfer = reserveReviewed(f, state, pinned);
  transfer.bind();
  const old = new DatabaseSync(f.path);
  try {
    old.exec(`DROP VIEW transfer_its_current_v2;
      DROP TABLE transfer_its_observation_v2;
      CREATE TABLE transfer_its_observation_v1 (
        singleton INTEGER PRIMARY KEY CHECK(singleton = 1), at INTEGER NOT NULL, state_digest TEXT NOT NULL
      ) STRICT;`);
    old.prepare('INSERT INTO transfer_its_observation_v1 VALUES (1, ?, ?)').run(state.at, digest('flow-only'));
  } finally {
    old.close();
  }
  f.reopen();
  assert.throws(transfer.dispatch, /Bound transfer selection/);
  assert.deepEqual(publish(), pinned);
  f.reopen();
  assert.equal(transfer.dispatch().planId, transfer.terms.planId);
});

test('entry order can vary but contradictory deployment lifetimes at one ledger fence the lane', t => {
  const f = book(t, true);
  const publish = proof => f.review.publishItsPreflight(f.roles.observer, itsSnapshot(f.now), proof);
  const evidence = offlineCapture(f.now);
  publish(evidence);
  const entries = evidence.capture.stellar.entries.response.result.entries;
  entries.reverse();
  publish(evidence);
  assert.equal(f.host.propose(f.roles.proposer, request).lane, 'its');
  entries[1].liveUntilLedgerSeq++;
  publish(evidence);
  f.reopen();
  assert.equal(f.host.propose(f.roles.proposer, request).reason, 'ambiguous-lane-evidence');
});

test('an identical standalone balance publication revokes the reviewed binding through restart', t => {
  const f = book(t, true);
  const state = itsSnapshot(f.now);
  const first = offlineCapture(f.now);
  const published = f.review.publishItsPreflight(f.roles.observer, state, first);
  const transfer = reserveReviewed(f, state, published);
  transfer.bind();
  const newer = offlineCapture(f.now, {}, review => { review.stellar.maxAmount = '11000000'; });
  assert.equal(observeItsPreflight(f.host, f.roles.observer, state, newer, f.now).ready, true);
  f.reopen();
  assert.throws(transfer.dispatch, /Bound transfer selection/);
  f.review.publishItsPreflight(f.roles.observer, state, first);
  assert.throws(transfer.dispatch, /Bound transfer selection/);
  assert.equal(transfer.inspect().journalStatus, 'reserved');
});

test('a same-block flow contradiction fences both cuts until a newer observation, not just a new RPC request ID', t => {
  const f = book(t, true);
  const publish = proof => f.review.publishItsPreflight(f.roles.observer, itsSnapshot(f.now), proof);
  const first = offlineCapture(f.now);
  publish(first);
  const retry = structuredClone(first);
  const { request: call, response } = retry.capture.sepolia.calls.flowLimit;
  call.id = response.id = 'rpc-retry';
  publish(retry);
  assert.equal(f.host.propose(f.roles.proposer, request).lane, 'its');
  publish(offlineCapture(f.now, { stellarOut: 21n }));
  f.reopen();
  assert.equal(f.host.propose(f.roles.proposer, request).reason, 'ambiguous-lane-evidence');
  publish(first);
  assert.equal(f.host.propose(f.roles.proposer, request).reason, 'ambiguous-lane-evidence');
  f.now++;
  publish(offlineCapture(f.now));
  assert.equal(f.host.propose(f.roles.proposer, request).lane, 'its');
});

for (const replacement of ['balance cut', 'capture commitment']) {
  for (const bound of [false, true]) {
    test(`reviewed ITS rejects a replaced ${replacement} after ${bound ? 'binding' : 'reservation'}`, t => {
      const f = book(t, true);
      const state = itsSnapshot(f.now);
      const published = f.review.publishItsPreflight(f.roles.observer, state, offlineCapture(f.now));
      const transfer = reserveReviewed(f, state, published);
      if (bound) transfer.bind();
      let next, proof;
      if (replacement === 'balance cut') {
        f.now++;
        next = itsSnapshot(f.now, { dueAt: state.at + 60_000, sourceAvailable: String(BigInt(state.sourceAvailable) + 1n) });
        proof = offlineCapture(f.now);
      } else {
        next = state;
        proof = offlineCapture(f.now);
        const { request, response } = proof.capture.sepolia.calls.flowLimit;
        request.id = response.id = 'different-verified-capture';
      }
      const changed = f.review.publishItsPreflight(f.roles.observer, next, proof);
      assert.equal(changed.laneDigest, published.laneDigest);
      assert.notEqual(changed.artifactDigest, published.artifactDigest);
      f.reopen();
      if (bound) {
        assert.throws(transfer.dispatch, /Bound transfer selection/);
        assert.throws(() => transfer.observe(transfer.pending), /dispatched/);
        assert.equal(transfer.inspect().journalStatus, 'reserved');
      } else {
        const reason = replacement === 'balance cut' ? /current, unspent reservation/ : /Original reviewed ITS publication/;
        assert.throws(transfer.bind, reason);
        assert.throws(() => transfer.bind({ ...transfer.terms, artifactDigest: changed.artifactDigest }), reason);
      }
    });
  }
}

test('an ITS receipt cannot reuse an earlier lane’s dispatch or simulated approval after restart', t => {
  const f = book(t, true);
  const { host, roles } = f;
  const cctp = snapshot('cctp', 'earlier-cctp', f.now);
  host.observe(roles.observer, cctp);
  const plan = host.propose(roles.proposer, { obligation: cctp.obligation, lane: cctp.lane, direction: cctp.direction });
  const grant = grantAndConsent(f, plan, { ...grantTerms(f, plan, f.now + 60_000, cctp.dueAt), id: 'earlier-grant' });
  host.reserve(roles.operator, plan.planId, grant);
  const envelope = host.dispatch(roles.operator, plan.planId, grant);
  const { operation, direction } = plan;
  const pending = receipts(envelope.plan, envelope, f.now, 'pending');
  const pendingId = host.recordSettlement(roles.observer, operation, direction, pending);
  const { sourceId } = evidenceContinuity(pending, inspectSettlement(envelope, pending));
  f.now++;
  const result = receipts(envelope.plan, envelope, f.now, 'delivered');
  const observation = host.recordSettlement(roles.observer, operation, direction, result);
  host.reconcile(roles.operator, operation, direction, observation);

  f.now++;
  f.reopen();
  const state = itsSnapshot(f.now);
  const pins = f.review.publishItsPreflight(roles.observer, state, offlineCapture(f.now));
  const transfer = reserveReviewed(f, state, pins);
  const approval = digest(envelope.dispatch, 'arc-approval');
  assert.throws(() => transfer.bind({ ...transfer.terms, sourceTx: approval }), /simulated/);
  transfer.bind();
  transfer.dispatch();
  for (const value of [approval, envelope.dispatch, envelope.message, envelope.sourceTx, envelope.destinationTx,
    pendingId, observation, sourceId]) {
    assert.throws(() => transfer.observe({ ...transfer.pending, sourceDigest: value }), /simulated/);
    assert.throws(() => transfer.observe({ ...transfer.pending, evidenceDigest: value }), /simulated/);
  }
  assert.deepEqual(transfer.observe(transfer.pending), transfer.pending);
});

const flowEnd = Math.ceil(now / 21_600) * 21_600;
for (const [limit, at, dueAt, options] of [
  ['Stellar ledger freshness', nowMs, nowMs + 1000, { stellarAt: now - 299 }],
  ['Sepolia block freshness', nowMs, nowMs + 1000, { sepoliaAt: now - 299 }],
  ['six-hour flow window', flowEnd * 1000 - 1000, flowEnd * 1000, { stellarAt: flowEnd - 2, sepoliaAt: flowEnd - 2 }],
  ['observer cut freshness', nowMs, nowMs + 60_000, {}],
]) {
  test(`ITS dispatch stops at the exact ${limit} boundary`, t => {
    const f = book(t);
    f.now = at;
    const state = itsSnapshot(at);
    const evidence = offlineCapture(at, options, review => { review.expiresAt = Math.floor(at / 1000) + 600; });
    assert.equal(publish(f, state, evidence).status, 'observed');
    const plan = f.host.propose(f.roles.proposer, request);
    assert.equal(plan.dueAt, dueAt);
    const terms = grantTerms(f, plan, dueAt, state.dueAt);
    assert.throws(() => f.host.grant(f.roles.owner, { ...terms, expiresAt: dueAt + 1 }), /outside its fixture window/);
    const grant = grantAndConsent(f, plan, terms);

    f.now = dueAt - 1;
    f.host.reserve(f.roles.operator, plan.planId, grant);
    f.open();
    f.now = dueAt;
    assert.throws(() => f.host.dispatch(f.roles.operator, plan.planId, grant), /Fresh structured treasury evidence/);
    assert.deepEqual(f.host.status(f.roles.auditor, plan.operation).legs, [{ leg: 'forward', status: 'reserved' }]);
  });
}

for (const [reason, delay, options] of [
  ['unapproved-its-fixture-origin', 1, { stellarManager: 2 }],
  ['unapproved-its-fixture-origin', 1, { sepoliaManager: 2 }],
  ['its-stellar-service-wasm-mismatch', 1, { observedWasm: 'f1'.repeat(32) }],
  ['its-evidence-window-expired', 1000, { stellarAt: now - 299 }],
]) {
  test(`${reason} (${Object.keys(options).join()}) fences a reserved ITS action across restart`, t => {
    const f = book(t);
    const initial = itsSnapshot(f.now);
    const first = offlineCapture(f.now);
    const result = publish(f, initial, first);
    assert.equal(result.synthetic, true);
    assert.equal(result.ready, true);
    const plan = f.host.propose(f.roles.proposer, request);
    assert.deepEqual([plan.operation, plan.debit, plan.credit], [result.operation, '10000000', '10000000']);
    const grant = grantAndConsent(f, plan, grantTerms(f, plan, f.now + 60_000, initial.dueAt));
    f.host.reserve(f.roles.operator, plan.planId, grant);

    f.now += delay;
    const cut = offlineCapture(f.now, options);
    const held = publish(f, itsSnapshot(f.now, { dueAt: initial.dueAt }), cut);
    assert.deepEqual(held, { status: 'held', synthetic: true, ready: false, reason });
    f.open();
    // An older valid capture cannot clear the refusal, even with the exact original grant.
    publish(f, initial, first);
    assert.throws(() => f.host.dispatch(f.roles.operator, plan.planId, grant), /no longer matches/);
    assert.deepEqual(f.host.status(f.roles.auditor, plan.operation).legs, [{ leg: 'forward', status: 'reserved' }]);
  });
}

test('ITS refuses substituted origins, anchors, digests, and subunits without affecting OFT', t => {
  const f = book(t);
  const oft = snapshot('oft', 'other-lane', f.now);
  f.host.observe(f.roles.observer, oft);
  const other = { obligation: oft.obligation, lane: 'oft', direction: 'forward' };
  const otherPlan = f.host.propose(f.roles.proposer, other);
  const state = itsSnapshot(f.now);
  assert.throws(() => publish(f, oft, offlineCapture(f.now)), /exact controlled ITS direction/);
  const altered = offlineCapture(f.now);
  altered.review.stellar.maxAmount = '11000000';
  const wrongOrigin = offlineCapture(f.now);
  wrongOrigin.capture.source = 'exported-testnet-rpc';
  const wrongAnchor = offlineCapture(f.now);
  wrongAnchor.capture.stellar.resetHeaderXdr = header(minLedger, now - 20_000).encoded;
  const foreign = offlineCapture(f.now, {
    stellarService: 'CC7LAC4S7KAPIM26WKWFSOXWLNLSG7EXTC2EVY2H2UPKSTX3Z2A7M5YP',
  });
  const wrongRoute = { ...state, source: { ...state.source, unit: '9999999' } };
  const tooSmall = offlineCapture(f.now, {}, review => { review.sepolia.maxAmount = '9999999'; });
  for (const [candidate, evidence, reason] of [
    [state, altered, 'its-review-digest-mismatch'],
    [state, wrongOrigin, 'unapproved-its-fixture-origin'],
    [state, wrongAnchor, 'its-stellar-reset-mismatch'],
    [state, foreign, 'unapproved-its-fixture-origin'],
    [wrongRoute, offlineCapture(f.now), 'its-fixture-route-mismatch'],
    [state, tooSmall, 'its-operation-outside-review'],
  ]) assert.equal(publish(f, candidate, evidence).reason, reason);
  assert.throws(() => f.host.propose(f.roles.proposer, request), /No independent evidence/);
  assert.equal(f.host.propose(f.roles.proposer, other).planId, otherPlan.planId);
  f.now += 1;
  const fresh = itsSnapshot(f.now);
  const evidence = offlineCapture(f.now);
  publish(f, fresh, evidence);
  assert.throws(() => publish(f, { ...fresh, direction: 'outbound' }, evidence), /exact controlled ITS direction/);
  assert.throws(() => publish(f, { ...oft, at: f.now }, evidence), /exact controlled ITS direction/);
  assert.equal(f.host.propose(f.roles.proposer, request).status, 'proposed');
});

test('an expired or delayed ITS cut cannot be made current by relabeling it', t => {
  const f = book(t);
  const state = itsSnapshot(f.now);
  const first = offlineCapture(f.now);
  const approved = publish(f, state, first);
  f.now += 1;
  const newer = itsSnapshot(f.now);
  assert.equal(publish(f, newer, first).reason, 'invalid-its-observation-time');
  assert.deepEqual(f.host.propose(f.roles.proposer, request), { status: 'abstain', reason: 'failed-preflight' });
  assert.equal(publish(f, newer, offlineCapture(f.now), f.now - 1).reason, 'invalid-its-observation-time');
  assert.equal(publish(f, newer, offlineCapture(f.now, {}, review => { review.expiresAt = now; })).reason,
    'its-review-expired-or-outlasted');
  assert.equal(publish(f, newer, offlineCapture(f.now, {}, review => { review.expiresAt = now + 1; })).reason,
    'its-review-expired-or-outlasted');
  assert.equal(publish(f, newer, offlineCapture(f.now, { stellarAt: now - 301 })).reason, 'stale-its-stellar-ledger');
  f.now += 1;
  const fresh = publish(f, itsSnapshot(f.now), offlineCapture(f.now));
  assert.equal(fresh.operation, approved.operation);
  assert.equal(f.host.propose(f.roles.proposer, request).status, 'proposed');
});
