import { createRequire } from 'node:module';
import { isDeepStrictEqual as same } from 'node:util';
import { auditWalletExport } from '../wallet/audit.mjs';
import { parseExactJson, readInspectionScope } from '../wallet/capture.mjs';
import { openWalletInspection } from '../wallet/client.mjs';
import { CIRCUIT_DIGESTS, NON_ZK_WARNING, OZ_COMMIT, SDK_COMMIT } from '../wallet/policy.mjs';
import { digest, pin } from './authorization.mjs';

const { Address, Keypair, Networks, StrKey, Transaction, xdr } =
  createRequire(new URL('../../tools/stellar/package.json', import.meta.url))('@stellar/stellar-sdk');
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const ref = value => typeof value === 'string' && /^[\w.:-]{1,120}$/.test(value);
const uint = value => typeof value === 'string' && /^(0|[1-9][0-9]{0,37})$/.test(value);
const ledger = value => Number.isInteger(value) && value > 0 && value <= 0x7fff_ffff;
const account = value => typeof value === 'string' && StrKey.isValidEd25519PublicKey(value);
const contract = value => typeof value === 'string' && StrKey.isValidContract(value);
const schedule = [
  ['register-a', 'register', 'a', 'a', '0'], ['register-b', 'register', 'b', 'b', '0'],
  ['deposit', 'deposit', 'a', 'a', '100'], ['merge-a', 'merge', 'a', 'a', '0'],
  ['transfer', 'confidential_transfer', 'a', 'b', '37'], ['merge-b', 'merge', 'b', 'b', '0'],
  ['withdraw', 'withdraw', 'b', 'b', '12'],
];
const cuts = ['opening', 'deposit', 'merge-a', 'transfer', 'merge-b', 'reload-b', 'closing'];
const refusals = ['wrong-holder-key', 'missing-audit-key', 'wrong-audit-key', 'unrelated-scope', 'auditor-spend', 'transfer-replay', 'withdraw-replay'];
const contractRoles = ['token', 'registry', 'verifier'];
const profileKeys = ['a', 'b', 'auditor', 'reviewer', 'feePayer'];
const slug = 'confidential-wallet';
const requireWallet = condition => { if (!condition) throw new Error('Confidential wallet evidence refused.'); };
const exact = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

function validReview(review) {
  const p = review?.confidentialWallet;
  if (!(p && review.exercise === slug && review.operator === 'Shipyard' && review.network === Networks.TESTNET &&
    review.protocol === 30 && /^[a-f0-9]{40}$/.test(review.revision) && uint(review.resetAnchor?.ledger) &&
    ledger(Number(review.resetAnchor.ledger)) && hash(review.resetAnchor?.ledgerHash) && ref(p.fixture) &&
    ledger(p.fromLedger) && ledger(p.throughLedger) && p.throughLedger >= p.fromLedger &&
    p.fromLedger >= Number(review.resetAnchor.ledger) && p.throughLedger - p.fromLedger < 128 && hash(p.firstLedgerHash) &&
    exact(p.profiles, profileKeys) && profileKeys.every(role => account(p.profiles[role])) &&
    new Set(Object.values(p.profiles)).size === profileKeys.length &&
    exact(p.consents, ['a', 'b', 'auditor']) && Object.values(p.consents).every(ref) && new Set(Object.values(p.consents)).size === 3 &&
    Number.isInteger(p.auditorId) && p.auditorId >= 0 && p.auditorId <= 0xffffffff &&
    typeof p.auditorPublicKey === 'string' && /^[a-f0-9]{128}$/.test(p.auditorPublicKey) && !/^0+$/.test(p.auditorPublicKey) &&
    exact(p.contracts, contractRoles) && contractRoles.every(role => exact(p.contracts[role], ['address', 'wasmSha256']) &&
      contract(p.contracts[role].address) && hash(p.contracts[role].wasmSha256)) &&
    contract(p.asset) && new Set([p.asset, ...contractRoles.map(role => p.contracts[role].address)]).size === 4 &&
    new Set(contractRoles.map(role => p.contracts[role].wasmSha256)).size === contractRoles.length &&
    p.sdkCommit === SDK_COMMIT && p.protocolCommit === OZ_COMMIT && same(p.circuits, CIRCUIT_DIGESTS) &&
    ['browserBundleSha256', 'browserProtocolSha256', 'compatibilityReviewSha256', 'provisioningReviewSha256'].every(key => hash(p[key])) &&
    Array.isArray(review.actions) && review.actions.length === schedule.length &&
    new Set(review.actions.map(a => a?.obligation)).size === schedule.length)) return false;
  return schedule.every(([kind, fn, from, to, units], i) => {
    const a = review.actions[i];
    return a?.kind === kind && ref(a.obligation) && a.signer === p.profiles[from] && a.feePayer === p.profiles.feePayer &&
      a.recipient === p.profiles[to] && a.asset === p.asset && a.amount === units &&
      ['maxInclusionFee', 'maxResourceFee', 'minLedger', 'maxLedger', 'minTime', 'maxTime'].every(key => uint(a[key])) &&
      BigInt(a.maxInclusionFee) > 0n && BigInt(a.maxResourceFee) > 0n &&
      BigInt(a.minLedger) >= BigInt(p.fromLedger) && BigInt(a.maxLedger) <= BigInt(p.throughLedger) &&
      BigInt(a.minLedger) < BigInt(a.maxLedger) && BigInt(a.minTime) < BigInt(a.maxTime) &&
      BigInt(a.maxTime) - BigInt(a.minTime) <= 3600n &&
      exact(a.intent, ['contract', 'function', 'argsSha256', 'authorizationSha256']) &&
      a.intent.contract === p.contracts.token.address && a.intent.function === fn &&
      hash(a.intent.argsSha256) && hash(a.intent.authorizationSha256);
  });
}

function matchManifest(review, manifest, role) {
  const p = review.confidentialWallet;
  const outsider = role === 'auditor';
  requireWallet(manifest.review === pin(review) && manifest.fixture === p.fixture && manifest.token === p.contracts.token.address &&
    same(manifest.holders, ['a', 'b'].map(holder => ({ address: p.profiles[holder], consent: p.consents[holder] }))) &&
    same(manifest.auditor, { registry: p.contracts.registry.address, id: p.auditorId, publicKey: p.auditorPublicKey }) &&
    manifest.role === (outsider ? 'auditor' : 'holder') && (outsider || manifest.holder === p.profiles[role]) &&
    manifest.fromLedger === p.fromLedger && manifest.throughLedger <= p.throughLedger);
}

// For the independently controlled role inspector, not the CLI operator.
// The actor supplies the approved scope digest out of band and calls inspect()
// in its own profile. No credential or private view crosses this boundary.
export async function openReviewedInspection(review, role, profile) {
  requireWallet(validReview(review) && ['a', 'b', 'auditor'].includes(role) &&
    profile.scopeBytes instanceof Uint8Array && profile.scopeBytes.length <= 8192);
  const scopeBytes = new Uint8Array(profile.scopeBytes);
  const { approvedScopeDigest, sdk, stellar, storage } = profile;
  await readInspectionScope(scopeBytes, approvedScopeDigest);
  matchManifest(review, parseExactJson(new TextDecoder('utf-8', { fatal: true }).decode(scopeBytes)), role);
  return openWalletInspection({ scopeBytes, approvedScopeDigest, sdk, stellar, storage });
}

// Run privately in the authorized reconciliation context on results from the
// three isolated SDK readers. The returned comparison contains no balances or
// activity. It is not a receipt: provenance still needs independent review.
export function comparePrivateWalletViews(review, views, publicActivity) {
  requireWallet(validReview(review) && exact(views, cuts) && Array.isArray(publicActivity) && publicActivity.length === schedule.length);
  const { profiles, fromLedger, throughLedger } = review.confidentialWallet;
  // Receiving and spendable, ordered A then B. Reload must reproduce the
  // exact previous cut, not merely reach an equal net balance.
  const expected = [
    [0, 0, 0, 0], [100, 0, 0, 0], [0, 100, 0, 0], [0, 63, 37, 0],
    [0, 63, 0, 37], [0, 63, 0, 37], [0, 63, 0, 25],
  ];
  const lengths = [2, 3, 4, 5, 6, 6, 7];
  let lastLedger = fromLedger;
  const matches = (row, address, receiving, spendable) => row?.address === address &&
    row.receiving === String(receiving) && row.spendable === String(spendable);
  cuts.forEach((name, i) => {
    const { a, b, auditor } = views[name] ?? {};
    const at = auditor?.throughLedger;
    const [aReceiving, aSpendable, bReceiving, bSpendable] = expected[i];
    requireWallet(ledger(at) && at >= lastLedger && at <= throughLedger && a?.throughLedger === at && b?.throughLedger === at &&
      a.role === 'holder' && b.role === 'holder' && auditor.role === 'auditor' &&
      matches(a, profiles.a, aReceiving, aSpendable) && matches(b, profiles.b, bReceiving, bSpendable) &&
      Array.isArray(auditor.balances) && auditor.balances.length === 2 &&
      matches(auditor.balances.find(row => row.address === profiles.a), profiles.a, aReceiving, aSpendable) &&
      matches(auditor.balances.find(row => row.address === profiles.b), profiles.b, bReceiving, bSpendable) &&
      Array.isArray(auditor.activity) && auditor.activity.length === lengths[i]);
    for (const [position, event] of auditor.activity.entries()) {
      requireWallet(event && typeof event === 'object');
      const { amount, ...publicFields } = event;
      requireWallet(position === 4
        ? amount === review.actions[4].amount && same(publicFields, publicActivity[position])
        : same(event, publicActivity[position]));
    }
    if (name === 'reload-b') requireWallet(same(views[name], views['merge-b']));
    lastLedger = at;
  });
  requireWallet(lastLedger === throughLedger);
  return { status: 'private-views-matched', checkpoints: cuts.length };
}

export function prepare(review) {
  const blockers = [];
  if (!validReview(review)) blockers.push('Exact compatible provisioning, browser bundles, distinct wallet profiles and reviewed wallet action bounds required.');
  // The documented browser lab and wallet SDK submit APIs do not provide the
  // project journal's claim/unknown/send boundary. Never route these through W.
  blockers.push('Dispatch held: a controlled browser SDK submission host with the reviewed journal and signer boundary is required.');
  return { intents: review.actions, blockers };
}

// Normalize only original lookup identities. A dispatcher's status, fees,
// return, private proof and raw envelope never enter the normalized result.
export function observe(review, records) {
  requireWallet(Array.isArray(records) && records.length <= review.actions.length);
  const observed = [];
  const missing = [];
  const seen = new Set();
  for (const [index, action] of review.actions.entries()) {
    const record = records[index];
    if (record == null) { missing.push(action.obligation); continue; }
    requireWallet(record.obligation === action.obligation && hash(record.hash) && !seen.has(record.hash));
    seen.add(record.hash);
    observed.push({ obligation: action.obligation, hash: record.hash });
  }
  return { observed, missing };
}

function canonical(type, encoded) {
  requireWallet(typeof encoded === 'string' && encoded.length <= 4 * 1024 * 1024);
  const value = type.fromXDR(encoded, 'base64');
  requireWallet(value.toXDR('base64') === encoded);
  return value;
}
const hex = bytes => Buffer.from(bytes).toString('hex');
const scAddress = value => Address.fromScAddress(value).toString();
const b64 = value => value.toXDR('base64');
function rpcResult(reply) {
  requireWallet(reply?.jsonrpc === '2.0' && (Number.isSafeInteger(reply.id) || typeof reply.id === 'string') &&
    !Object.hasOwn(reply, 'error') && reply.result && typeof reply.result === 'object');
  return reply.result;
}

function readHeaders(review, archive, resetReply) {
  const { fromLedger, throughLedger } = review.confidentialWallet;
  const pages = archive.ledgerPages;
  requireWallet(Array.isArray(pages) && pages.length === throughLedger - fromLedger + 1);
  function row(reply, sequence) {
    const page = rpcResult(reply);
    const entry = page.ledgers?.[0];
    requireWallet(page.ledgers?.length === 1 && entry?.sequence === sequence && hash(entry.hash) && uint(entry.ledgerCloseTime));
    const { header, hash: headerHash } = canonical(xdr.LedgerHeaderHistoryEntry, entry.headerXdr);
    requireWallet(header.ledgerSeq === sequence && header.ledgerVersion === review.protocol &&
      hex(headerHash.value) === entry.hash && digest(header.toXDR()) === entry.hash &&
      header.scpValue.closeTime === BigInt(entry.ledgerCloseTime));
    return { hash: entry.hash, previous: header.previousLedgerHash.toXDR('hex'), time: header.scpValue.closeTime };
  }
  const reset = Number(review.resetAnchor.ledger);
  const resetHeader = row(resetReply, reset);
  requireWallet(resetHeader.hash === review.resetAnchor.ledgerHash);
  const headers = pages.map((page, i) => row(page, fromLedger + i));
  requireWallet(headers[0].hash === review.confidentialWallet.firstLedgerHash &&
    (fromLedger === reset ? headers[0].hash === resetHeader.hash : headers[0].time >= resetHeader.time));
  if (fromLedger === reset + 1) requireWallet(headers[0].previous === resetHeader.hash);
  return headers;
}

function callMatches(p, action, args) {
  const addr = (value, expected) => value?.type === 'scvAddress' && scAddress(value.value) === expected;
  const amount = value => value?.type === 'scvI128' && (value.value.hi << 64n | value.value.lo) === BigInt(action.amount);
  const data = value => value?.type === 'scvBytes' && value.value.value.length > 0;
  if (!addr(args[0], action.signer)) return false;
  switch (action.intent.function) {
    case 'register': return args.length === 3 && args[1]?.type === 'scvU32' && args[1].value === p.auditorId && data(args[2]);
    case 'merge': return args.length === 1;
    case 'deposit': return args.length === 3 && addr(args[1], action.recipient) && amount(args[2]);
    case 'confidential_transfer': return args.length === 3 && addr(args[1], action.recipient) && data(args[2]);
    case 'withdraw': return args.length === 4 && addr(args[1], action.recipient) && amount(args[2]) && data(args[3]);
    default: return false;
  }
}

function matchTransaction(review, action, rpc, event, header) {
  const tx = rpcResult(rpc);
  const [toid, eventIndex] = event.id.split('-').map(BigInt);
  requireWallet(tx.status === 'SUCCESS' && tx.txHash === event.txHash && tx.ledger === event.ledger && tx.feeBump === false &&
    tx.applicationOrder === Number((toid >> 12n) & 0xfffffn) && (toid & 0xfffn) === 0n &&
    BigInt(tx.ledger) >= BigInt(action.minLedger) && BigInt(tx.ledger) <= BigInt(action.maxLedger) &&
    header.time >= BigInt(action.minTime) && header.time <= BigInt(action.maxTime));
  const envelope = canonical(xdr.TransactionEnvelope, tx.envelopeXdr);
  requireWallet(envelope.type === 'envelopeTypeTx');
  const body = envelope.value.tx;
  const operation = body.operations?.[0];
  const call = operation?.body?.value;
  const invoke = call?.hostFunction?.value;
  const txHash = new Transaction(envelope, review.network).hash();
  requireWallet(hex(txHash) === event.txHash &&
    body.sourceAccount.type === 'keyTypeEd25519' && StrKey.encodeEd25519PublicKey(body.sourceAccount.ed25519.value) === action.feePayer &&
    body.operations.length === 1 && operation.body.type === 'invokeHostFunction' && call.hostFunction.type === 'hostFunctionTypeInvokeContract' &&
    operation.sourceAccount?.type === 'keyTypeEd25519' && StrKey.encodeEd25519PublicKey(operation.sourceAccount.ed25519.value) === action.signer &&
    scAddress(invoke.contractAddress) === action.intent.contract && invoke.functionName.toString() === action.intent.function &&
    callMatches(review.confidentialWallet, action, invoke.args) &&
    pin(invoke.args.map(b64)) === action.intent.argsSha256 && pin(call.auth.map(b64)) === action.intent.authorizationSha256 &&
    body.cond.type === 'precondV2');
  const { timeBounds, ledgerBounds } = body.cond.value;
  const { signatures } = envelope.value;
  requireWallet(signatures.length === 2 && [action.feePayer, action.signer].every(id => {
    const key = Keypair.fromPublicKey(id);
    return signatures.some(({ hint, signature }) => hex(hint.toBytes()) === hex(key.signatureHint()) && key.verify(txHash, signature));
  }));
  const data = body.ext.type === 'sorobanData' ? body.ext.value : null;
  requireWallet(timeBounds && ledgerBounds && timeBounds.minTime.toString() === action.minTime &&
    timeBounds.maxTime.toString() === action.maxTime && ledgerBounds.minLedger.toString() === action.minLedger &&
    BigInt(ledgerBounds.maxLedger) === BigInt(action.maxLedger) + 1n && data && data.resourceFee > 0n &&
    data.resourceFee <= BigInt(action.maxResourceFee) && BigInt(body.fee) > data.resourceFee &&
    BigInt(body.fee) - data.resourceFee <= BigInt(action.maxInclusionFee));
  const outcome = canonical(xdr.TransactionResult, tx.resultXdr);
  const meta = canonical(xdr.TransactionMeta, tx.resultMetaXdr);
  requireWallet(outcome.feeCharged >= 0n && outcome.feeCharged <= BigInt(body.fee) &&
    outcome.result.type === 'txSuccess' && outcome.result.value.length === 1 && meta.type === 'v4' && meta.value.operations.length === 1);
  const operationResult = outcome.result.value[0];
  const events = meta.value.operations[0].events;
  const returnValue = meta.value.sorobanMeta?.returnValue;
  requireWallet(operationResult.type === 'opInner' && operationResult.value.type === 'invokeHostFunction' &&
    operationResult.value.value.type === 'invokeHostFunctionSuccess' && returnValue &&
    digest(new xdr.InvokeHostFunctionSuccessPreImage({ returnValue, events }).toXDR()) === hex(operationResult.value.value.value.value));
  const isWalletEvent = eventRow => eventRow?.type.name === 'contract' && eventRow.contractId &&
    StrKey.encodeContract(eventRow.contractId.value) === event.contractId;
  const row = events[Number(eventIndex)];
  requireWallet(isWalletEvent(row) && events.filter(isWalletEvent).length === 1 &&
    same(row.body.v0.topics.map(b64), event.topic) && b64(row.body.v0.data) === event.value);
  return { hash: event.txHash, ledger: String(event.ledger), ledgerHash: header.hash, order: tx.applicationOrder,
    eventId: event.id, fee: { asset: 'XLM', stroops: outcome.feeCharged.toString() } };
}

function matchCode(p, reply) {
  const cut = rpcResult(reply);
  requireWallet(cut.latestLedger === p.throughLedger && Array.isArray(cut.entries) && cut.entries.length === 6);
  const entries = new Map(cut.entries.map(row => [row.key, row]));
  requireWallet(entries.size === 6);
  for (const role of contractRoles) {
    const { address, wasmSha256 } = p.contracts[role];
    const instanceKey = new xdr.LedgerKeyContractData({ contract: Address.fromString(address).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(), durability: xdr.ContractDataDurability.persistent() });
    const codeKey = new xdr.LedgerKeyContractCode({ hash: Buffer.from(wasmSha256, 'hex') });
    const read = key => {
      const row = entries.get(b64(key));
      requireWallet(ledger(row?.lastModifiedLedgerSeq) && row.lastModifiedLedgerSeq <= cut.latestLedger &&
        (!Object.hasOwn(row, 'liveUntilLedgerSeq') || (ledger(row.liveUntilLedgerSeq) && row.liveUntilLedgerSeq >= cut.latestLedger)));
      return canonical(xdr.LedgerEntryData, row.xdr);
    };
    const instance = read(xdr.LedgerKey.contractData(instanceKey));
    const code = read(xdr.LedgerKey.contractCode(codeKey));
    requireWallet(instance.type === 'contractData' && scAddress(instance.value.contract) === address &&
      instance.value.key.type === 'scvLedgerKeyContractInstance' && instance.value.durability.name === 'persistent' &&
      instance.value.val.type === 'scvContractInstance' && instance.value.val.value.executable.type === 'contractExecutableWasm' &&
      hex(instance.value.val.value.executable.value.value) === wasmSha256 && code.type === 'contractCode' &&
      hex(code.value.hash.value) === wasmSha256 && digest(code.value.code) === wasmSha256);
  }
}

function matchPrivateReview(review, evidence, binding) {
  // The browser's private view reports must be inspected separately by the
  // approved reviewer using openWalletInspection in isolated profiles. Only
  // that reviewer's signed, redacted reconciliation comes into this driver.
  const p = review.confidentialWallet;
  const { receipt, signature } = evidence ?? {};
  requireWallet(exact(receipt, ['format', 'reviewSha256', ...Object.keys(binding), 'bindingReviewSha256', 'checkpoints', 'refusals']) &&
    receipt.format === 'bagle/wallet/reconciliation/1' && receipt.reviewSha256 === pin(review) &&
    Object.entries(binding).every(([key, value]) => receipt[key] === value) && hash(receipt.bindingReviewSha256) &&
    exact(receipt.checkpoints, cuts) && Object.values(receipt.checkpoints).every(hash) &&
    new Set(Object.values(receipt.checkpoints)).size === cuts.length && exact(receipt.refusals, refusals));
  for (const negative of refusals) {
    const row = receipt.refusals[negative];
    requireWallet(exact(row, ['layer', 'before', 'after', 'artifactSha256']) &&
      row.layer === (negative.endsWith('-replay') ? 'simulation' : 'client') &&
      hash(row.before) && row.before === row.after && hash(row.artifactSha256));
  }
  requireWallet(typeof signature === 'string' && /^[a-f0-9]{128}$/.test(signature) &&
    Keypair.fromPublicKey(p.profiles.reviewer).verify(Buffer.from(JSON.stringify(receipt)), Buffer.from(signature, 'hex')));
  return pin(receipt);
}

export async function audit(review, observations, independent) {
  const claims = Object.fromEntries(['browser-public-history', 'testnet-invocations', 'deployed-code', 'private-reconciliation-and-refusals']
    .map(name => [name, { status: 'missing' }]));
  const report = () => ({ verified: Object.values(claims).every(row => row.status === 'matched'), claims, disclosure: NON_ZK_WARNING });
  if (!validReview(review) || observations?.missing?.length || !independent?.confidentialWallet) return report();
  const p = review.confidentialWallet;
  const evidence = independent.confidentialWallet;
  let step = 'browser-public-history';
  try {
    requireWallet(same(independent.review, review) && independent.reviewDigest === pin(review) &&
      typeof evidence.scope === 'string' && typeof evidence.capture === 'string' && typeof evidence.archive === 'string' &&
      evidence.scope.length <= 8192 && evidence.capture.length <= 2 * 1024 * 1024 && evidence.archive.length <= 8 * 1024 * 1024);
    const { scope: scopeText, capture: captureText, archive: archiveText, scopeSha256, archiveSha256 } = evidence;
    const scopeBytes = Buffer.from(scopeText);
    const captureBytes = Buffer.from(captureText);
    const archiveBytes = Buffer.from(archiveText);
    const manifest = parseExactJson(scopeText);
    matchManifest(review, manifest, 'auditor');
    requireWallet(manifest.throughLedger === p.throughLedger);
    const history = await auditWalletExport({ scopeBytes, captureBytes, archiveBytes }, { scopeSha256, archiveSha256 });
    const capture = parseExactJson(captureText);
    requireWallet(same(observations.observed, capture.events.map((event, i) => ({ obligation: review.actions[i].obligation, hash: event.txHash }))));
    claims[step] = { status: 'matched', evidence: history.archiveSha256, capture: history.captureSha256, scope: history.scopeSha256,
      publicActivity: history.publicActivity };

    step = 'testnet-invocations';
    if (!evidence.resetLedger || !evidence.transactions) return report();
    const archive = parseExactJson(archiveText);
    requireWallet(archive.source === 'unverified-rpc-export' && Array.isArray(evidence.transactions) && evidence.transactions.length === schedule.length);
    const headers = readHeaders(review, archive, evidence.resetLedger);
    const transactions = capture.events.map((event, i) =>
      matchTransaction(review, review.actions[i], evidence.transactions[i], event, headers[event.ledger - p.fromLedger]));
    claims[step] = { status: 'matched', evidence: pin(evidence.transactions), transactions };

    step = 'deployed-code';
    if (!evidence.entries) return report();
    matchCode(p, evidence.entries);
    claims[step] = { status: 'matched', evidence: pin(evidence.entries), contracts: p.contracts };

    step = 'private-reconciliation-and-refusals';
    if (!evidence.privateReview) return report();
    const receipt = matchPrivateReview(review, evidence.privateReview, {
      scopeSha256: history.scopeSha256, captureSha256: history.captureSha256, archiveSha256: history.archiveSha256,
      resetSha256: pin(evidence.resetLedger), terminalLedgerHash: headers.at(-1).hash,
      entriesSha256: claims['deployed-code'].evidence, transactionsSha256: claims['testnet-invocations'].evidence,
    });
    claims[step] = { status: 'matched', evidence: receipt, scope: 'independently attested private commitments, browser reload, and read-only auditor boundary' };
  } catch {
    // XDR and SDK errors may include protected event or proof material.
    claims[step] = { status: 'mismatch' };
  }
  return report();
}
