import { createRequire } from 'node:module';
import { isDeepStrictEqual } from 'node:util';
import { normalizeRouteCoordinates } from '../routes/rpc-audit.mjs';
import { captureKeys, captureTransaction } from '../../tools/stellar/xdr.mjs';
import { ROUTE_VERSION, TESTNET, XLM_SAC, isAccount, isHash, ledgerNumber, readRouteBalances,
  readRouteDeposit, readRouteRelease, wAddress } from '../../tools/stellar/routes-v2.mjs';
import { inspectSigned, rpc } from './stellar.mjs';

const { Address, StrKey, Transaction, hash: digest, xdr } =
  createRequire(new URL('../../tools/stellar/package.json', import.meta.url))('@stellar/stellar-sdk');
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const sequence = value => Number.isInteger(value) && value > 0 && value <= 0x7fff_ffff;
const uint = value => typeof value === 'string' && /^(0|[1-9]\d{0,19})$/.test(value);
const hex = bytes => Buffer.from(bytes).toString('hex');
const b64 = value => value.toXDR('base64');
const symbol = xdr.ScVal.scvSymbol;
const address = value => Address.fromString(value).toScAddress();
const scVal = value => Address.fromString(value).toScVal();
const limit = 10_000;
const maxAbsenceLedgers = 1024;

function check(ok, reason) {
  if (!ok) throw new Error(`Independent W audit: ${reason}`);
}

function available(ok, reason) {
  if (!ok) throw Object.assign(new Error(`Independent W audit: ${reason}`), { code: 'AUDIT_UNAVAILABLE' });
}

function result(reply, method) {
  available(reply != null, `missing ${method} reply`);
  check(object(reply) && reply.jsonrpc === '2.0' &&
    (typeof reply.id === 'string' || Number.isSafeInteger(reply.id)), `invalid ${method} envelope`);
  available(!reply.error, `${method} read unavailable`);
  check(!Object.hasOwn(reply, 'error') && object(reply.result), `invalid ${method} result`);
  return reply.result;
}

function canonical(type, bytes) {
  check(typeof bytes === 'string' && bytes.length > 0, 'missing XDR bytes');
  const decoded = type.fromXDR(bytes, 'base64');
  check(b64(decoded) === bytes, 'noncanonical XDR');
  return decoded;
}

function accountKey(account) {
  return b64(xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: address(account).value })));
}

function poolKey(review) {
  return b64(xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({ contract: address(XLM_SAC),
    key: xdr.ScVal.scvVec([symbol('Balance'), scVal(review.contract)]), durability: xdr.ContractDataDurability.persistent })));
}

function entryKey(data) {
  switch (data.type) {
    case 'account': return b64(xdr.LedgerKey.account(new xdr.LedgerKeyAccount(data.value)));
    case 'contractData': return b64(xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData(data.value)));
    case 'contractCode': return b64(xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode(data.value)));
    case 'ttl': return b64(xdr.LedgerKey.ttl(new xdr.LedgerKeyTtl(data.value)));
    default: return null;
  }
}

const treasuries = review => [review.roles.treasury1, review.roles.treasury2, review.roles.treasury3];
const snapshotKeys = review => [poolKey(review), ...treasuries(review).map(accountKey)];
const pins = review => ({ receivingContract: review.contract, receiverCodeHash: review.wasmHash,
  authority: review.roles.authority, resetAnchor: review.resetAnchor });
const receiverKeys = (review, action) => captureKeys({ ...pins(review), releaseId: review.allocationId },
  action.kind === 'release' ? 'release' : 'deposit-a');

function requireReview(review) {
  check(review?.exercise === 'sponsor-routes' && review.network === TESTNET && review.protocol === 30 &&
    review.rpc === 'https://soroban-testnet.stellar.org' && review.friendbot === 'https://friendbot.stellar.org' &&
    ledgerNumber(review.resetAnchor?.ledger) && isHash(review.resetAnchor.ledgerHash), 'invalid Testnet review or reset anchor');
}

function history(page, ledger, closeTime, wireType) {
  const { oldestLedger, latestLedger, oldestLedgerCloseTime, latestLedgerCloseTime } = page;
  check(sequence(oldestLedger) && sequence(latestLedger) && oldestLedger <= latestLedger, 'invalid RPC history bounds');
  available(oldestLedger <= ledger && ledger <= latestLedger, 'ledger outside retained RPC history');
  const seconds = value => typeof value === wireType && (wireType === 'number' || uint(value)) &&
    Number.isSafeInteger(Number(value)) && Number(value) > 0 && Number(value) <= 253402300799;
  check(seconds(oldestLedgerCloseTime) && seconds(latestLedgerCloseTime) &&
    Number(oldestLedgerCloseTime) <= closeTime && closeTime <= Number(latestLedgerCloseTime) &&
    (oldestLedger !== ledger || Number(oldestLedgerCloseTime) === closeTime) &&
    (latestLedger !== ledger || Number(latestLedgerCloseTime) === closeTime), 'RPC history time conflicts with header');
}

function readLedger(reply, ledger) {
  const page = result(reply, 'getLedgers');
  const row = page.ledgers?.[0];
  available(row, 'ledger header missing');
  check(page.ledgers.length === 1 && row.sequence === ledger && page.cursor === String(ledger) && isHash(row.hash) &&
    uint(row.ledgerCloseTime), 'invalid single-ledger reply');
  const { header, hash } = canonical(xdr.LedgerHeaderHistoryEntry, row.headerXdr);
  const { closeTime, ext } = header.scpValue;
  const ms = ext.type === 'stellarValueSignedMs' || ext.type === 'stellarValueEmptyTxSetMs';
  const effective = ms ? ext.value.closeTimeMs : closeTime * 1000n;
  check(header.ledgerSeq === ledger && closeTime === BigInt(row.ledgerCloseTime) && hex(hash.value) === row.hash &&
    hex(digest(header.toXDR())) === row.hash && (!ms || (header.ledgerVersion >= 30 && effective / 1000n === closeTime)),
  'ledger header bytes conflict with sequence, hash, or close time');
  history(page, ledger, Number(closeTime), 'number');
  return { ledger, hash: row.hash, previous: header.previousLedgerHash.toXDR('hex'), protocol: header.ledgerVersion,
    closeTime: Number(closeTime), effective, ms, history: row.headerXdr, resultHash: hex(header.txSetResultHash.value) };
}

function checkLink(prior, row) {
  check(row.protocol === prior.protocol && row.effective >= prior.effective + BigInt(row.ledger - prior.ledger),
    'header protocol or effective close time differs');
  if (row.ledger === prior.ledger + 1) check(row.previous === prior.hash && row.ms === (prior.protocol >= 30),
    'consecutive ledger headers do not link');
}

function checkNetwork(review, raw) {
  const { passphrase, protocolVersion, friendbotUrl } = result(raw, 'getNetwork');
  check(passphrase === TESTNET && protocolVersion === review.protocol &&
    (friendbotUrl === review.friendbot || friendbotUrl === `${review.friendbot}/`), 'RPC network, protocol, or Friendbot differs');
}

function verifyChain(review, raw, ledgers) {
  checkNetwork(review, raw.network);
  const reset = Number(review.resetAnchor.ledger);
  const wanted = [...new Set([reset, ...ledgers])].sort((a, b) => a - b);
  check(wanted.every(ledger => sequence(ledger) && ledger >= reset) && Array.isArray(raw.ledgers) &&
    raw.ledgers.length === wanted.length, 'missing, extra, or pre-reset ledger evidence');
  const byLedger = new Map();
  let prior;
  for (const [index, ledger] of wanted.entries()) {
    const row = readLedger(raw.ledgers[index], ledger);
    if (!prior) check(row.hash === review.resetAnchor.ledgerHash && row.protocol === review.protocol, 'reset anchor or protocol differs');
    else checkLink(prior, row);
    byLedger.set(ledger, row);
    prior = row;
  }
  return byLedger;
}

function chain(review, ledger) {
  return { networkPassphrase: TESTNET, xlmSac: XLM_SAC, receivingContract: review.contract, resetAnchor: review.resetAnchor,
    evidenceLedger: String(ledger.ledger), evidenceLedgerHash: ledger.hash };
}

function readEntries(reply, actualKeys, expectedKeys) {
  check(Array.isArray(actualKeys) && actualKeys.length === expectedKeys.length &&
    expectedKeys.every((key, i) => actualKeys[i] === key), 'requested keys differ from approved ledger keys');
  const { entries, latestLedger } = result(reply, 'getLedgerEntries');
  check(sequence(latestLedger) && Array.isArray(entries) && entries.length <= expectedKeys.length, 'invalid ledger entry cut');
  const seen = new Set(expectedKeys);
  return entries.map(row => {
    check(seen.delete(row?.key) && sequence(row.lastModifiedLedgerSeq) && row.lastModifiedLedgerSeq <= latestLedger &&
      (!Object.hasOwn(row, 'liveUntilLedgerSeq') ||
        (sequence(row.liveUntilLedgerSeq) && row.liveUntilLedgerSeq >= latestLedger)), 'unrequested, duplicate, or expired entry');
    check(entryKey(canonical(xdr.LedgerEntryData, row.xdr)) === row.key, 'ledger entry bytes conflict with the requested key');
    return { keyXdr: row.key, entryXdr: row.xdr, lastModifiedLedger: String(row.lastModifiedLedgerSeq) };
  });
}

export function validateSnapshot(review, raw) {
  requireReview(review);
  const keys = snapshotKeys(review);
  const entries = readEntries(raw.entries, raw.keys, keys);
  const ledger = result(raw.entries, 'getLedgerEntries').latestLedger;
  const anchor = verifyChain(review, raw, [ledger]).get(ledger);
  const capture = { version: ROUTE_VERSION, chain: chain(review, anchor), entries };
  const pool = entries.find(row => row.keyXdr === keys[0]);
  if (pool) readRouteBalances(pins(review), capture, treasuries(review));
  else {
    check(entries.length === keys.length - 1 && entries.every(row => canonical(xdr.LedgerEntryData, row.entryXdr).value.balance >= 0n),
      'missing or invalid treasury balance');
  }
  return { ledger: String(ledger), ledgerHash: anchor.hash, entries, raw, capture };
}

function ledgerRequest(review, ledger) {
  return rpc(review, 'getLedgers', { startLedger: ledger, pagination: { limit: 1 } });
}

async function getAnchors(review, ledgers, raw) {
  const reset = Number(review.resetAnchor.ledger);
  const wanted = [...new Set([reset, ...ledgers])].sort((a, b) => a - b);
  check(wanted.every(ledger => sequence(ledger) && ledger >= reset), 'unapproved ledger lookup');
  for (const ledger of wanted) {
    if (ledger !== reset) raw.ledgers.push(await ledgerRequest(review, ledger));
  }
}

async function begin(review) {
  requireReview(review);
  const network = await rpc(review, 'getNetwork', {});
  checkNetwork(review, network);
  const raw = { network, ledgers: [await ledgerRequest(review, Number(review.resetAnchor.ledger))] };
  verifyChain(review, raw, []);
  return raw;
}

export async function snapshot(review) {
  const raw = await begin(review);
  raw.keys = snapshotKeys(review);
  raw.entries = await rpc(review, 'getLedgerEntries', { keys: raw.keys });
  await getAnchors(review, [result(raw.entries, 'getLedgerEntries').latestLedger], raw);
  return validateSnapshot(review, raw);
}

function requireAction(review, action, hash) {
  check(isHash(hash) && ['fund', 'upload', 'deploy', 'deposit', 'release'].includes(action?.kind) &&
    isDeepStrictEqual(review.actions?.find(candidate => candidate.obligation === action.obligation), action) && action.asset === 'XLM' &&
    ['amount', 'maxInclusionFee', 'maxResourceFee', 'minTime', 'maxTime'].every(field => uint(action[field])) &&
    ledgerNumber(action.minLedger) && ledgerNumber(action.maxLedger), 'operation or original hash not approved');
}

function txReply(raw, hash) {
  const tx = result(raw.transaction, 'getTransaction');
  available(tx.status !== 'NOT_FOUND', 'original transaction not found');
  check((tx.status === 'SUCCESS' || tx.status === 'FAILED') && tx.txHash === hash && tx.feeBump === false &&
    sequence(tx.ledger) && Number.isInteger(tx.applicationOrder) && tx.applicationOrder > 0 && tx.applicationOrder < 0xfffff,
  'transaction hash, envelope type, or application order differs');
  return tx;
}

function checkClose(action, ledger, anchor) {
  const closeTime = BigInt(anchor.closeTime);
  check(ledger >= Number(action.minLedger) && ledger <= Number(action.maxLedger) &&
    closeTime >= BigInt(action.minTime) && closeTime <= BigInt(action.maxTime), 'inclusion outside reviewed time or ledger bounds');
}

function resultAndMeta(tx, body) {
  const { feeCharged, result: outcome } = canonical(xdr.TransactionResult, tx.resultXdr);
  const meta = canonical(xdr.TransactionMeta, tx.resultMetaXdr);
  const applied = tx.status === 'SUCCESS';
  check(feeCharged >= 0n && feeCharged <= BigInt(body.fee) &&
    (applied ? outcome.type === 'txSuccess' : outcome.type !== 'txSuccess' && outcome.type !== 'txFeeBumpInnerSuccess' &&
      outcome.type !== 'txFeeBumpInnerFailed'), 'result XDR contradicts the status or fee');
  check(meta.type === 'v4', 'expected protocol-30 transaction metadata');
  if (applied) check(outcome.value.length === 1 && meta.value.operations.length === 1 && outcome.value[0].type === 'opInner',
    'missing sole applied operation result');
  else check(meta.value.operations.length === 0, 'failed transaction includes operation effects');
  return { feeCharged, applied, outcome, meta: meta.value };
}

function changesFor(operation, key) {
  return operation.changes.filter(change => change.value?.data && entryKey(change.value.data) === key);
}

function delta(operation, key, ledger, readValue, expected) {
  const changes = changesFor(operation, key);
  const after = changes.at(-1);
  check(after?.value.lastModifiedLedgerSeq === ledger &&
    ((changes.length === 1 && after.type === 'ledgerEntryCreated') ||
      (changes.length === 2 && changes[0].type === 'ledgerEntryState' && changes[0].value.lastModifiedLedgerSeq <= ledger &&
        after.type === 'ledgerEntryUpdated')), 'missing or ambiguous operation balance change');
  const before = changes.length === 2 ? readValue(changes[0].value.data) : 0n;
  check(readValue(after.value.data) - before === expected, 'operation balance delta differs from reviewed principal');
}

function classicBalance(data) {
  check(data.type === 'account' && data.value.balance >= 0n, 'invalid account balance');
  return data.value.balance;
}

function fund(action, envelope, body, evidence, tx, review) {
  check(body.sourceAccount.type === 'keyTypeEd25519' && isAccount(action.recipient) &&
    Object.values(review.roles).includes(action.recipient) && object(action.intent) && Object.keys(action.intent).length === 0 &&
    action.signer === null && action.feePayer === null && action.amount === '100000000000' &&
    action.maxInclusionFee === '0' && action.maxResourceFee === '0' && envelope.value.signatures.length > 0 && body.ext.type === 'v0',
  'invalid classic Friendbot envelope');
  const op = body.operations[0];
  const source = op.sourceAccount ?? body.sourceAccount;
  check(source.type === 'keyTypeEd25519', 'expected a classic Friendbot funding source');
  const serviceFeePayer = StrKey.encodeEd25519PublicKey(body.sourceAccount.value.value);
  const fundingSource = StrKey.encodeEd25519PublicKey(source.value.value);
  check(!Object.values(review.roles).some(role => role === serviceFeePayer || role === fundingSource) && op.body.type === 'createAccount' &&
    b64(op.body.value.destination) === b64(address(action.recipient).value) &&
    op.body.value.startingBalance === BigInt(action.amount), 'Friendbot deferred operation differs from the fresh account funding intent');
  if (evidence.applied) {
    const operation = evidence.outcome.value[0].value;
    check(operation.type === 'createAccount' && operation.value.type === 'createAccountSuccess', 'Friendbot did not create the account');
    const credit = changesFor(evidence.meta.operations[0], accountKey(action.recipient));
    check(credit.length === 1 && credit[0].type === 'ledgerEntryCreated', 'Friendbot did not create a fresh balance');
    delta(evidence.meta.operations[0], accountKey(action.recipient), tx.ledger, classicBalance, BigInt(action.amount));
    delta(evidence.meta.operations[0], accountKey(fundingSource), tx.ledger, classicBalance, -BigInt(action.amount));
  }
  return { fundingSource, serviceFeePayer, serviceFee: String(evidence.feeCharged) };
}

function verifyHost(evidence) {
  const operation = evidence.outcome.value[0].value;
  const returnValue = evidence.meta.sorobanMeta?.returnValue;
  const events = evidence.meta.operations[0].events;
  check(operation.type === 'invokeHostFunction' && operation.value.type === 'invokeHostFunctionSuccess' && returnValue &&
    hex(digest(new xdr.InvokeHostFunctionSuccessPreImage({ returnValue, events }).toXDR())) === hex(operation.value.value.value),
  'host result is not bound to the operation return and events');
  return { returnValue, events };
}

function verifyCode(review, row) {
  const code = canonical(xdr.LedgerEntryData, row.entryXdr).value;
  check(hex(code.hash.value) === review.wasmHash && hex(digest(code.code)) === review.wasmHash, 'retained Wasm differs from the pin');
}

function exactMap(value, size) {
  check(value?.type === 'scvMap' && value.value?.length === size, 'unexpected receiver configuration field count');
  const fields = new Map(value.value.map(({ key, val }) => [b64(key), val]));
  check(fields.size === size, 'duplicate receiver configuration key');
  return key => fields.get(b64(key));
}

function verifyInstance(review, row) {
  const instance = canonical(xdr.LedgerEntryData, row.entryXdr).value.val;
  const deploy = review.actions.find(action => action.kind === 'deploy');
  check(instance.type === 'scvContractInstance' && instance.value.executable.type === 'contractExecutableWasm' &&
    hex(instance.value.executable.value.value) === review.wasmHash && deploy?.intent.routes?.length === 3, 'wrong installed executable');
  const config = exactMap(xdr.ScVal.scvMap(instance.value.storage), 1)(symbol('config'));
  const read = exactMap(config, 3);
  const routes = exactMap(read(symbol('routes')), 3);
  const matches = (actual, expected) => actual && b64(actual) === b64(scVal(expected));
  check(matches(read(symbol('authority')), review.roles.authority) && matches(read(symbol('xlm_sac')), XLM_SAC) &&
    treasuries(review).every((treasury, i) => deploy.intent.routes[i].routeId === String(i + 1) &&
      deploy.intent.routes[i].treasury === treasury && matches(routes(xdr.ScVal.scvU64(BigInt(i + 1))), treasury)),
  'installed authority, native SAC, or exact treasury map differs');
}

function matchCreated(operation, key, row, ledger) {
  const changes = changesFor(operation, key);
  check(changes.length === 1 && changes[0].type === 'ledgerEntryCreated' &&
    changes[0].value.lastModifiedLedgerSeq === ledger && row.lastModifiedLedger === String(ledger) &&
    b64(changes[0].value.data) === row.entryXdr, 'new instance, code, or release marker did not match the observed ledger entry');
}

function eventsRequest(review, ledger) {
  return rpc(review, 'getEvents', { startLedger: ledger, endLedger: ledger + 1,
    filters: [{ type: 'contract', contractIds: [XLM_SAC] }], pagination: { limit } });
}

function eventPage(reply, anchor) {
  const page = result(reply, 'getEvents');
  const { ledger, closeTime } = anchor;
  history(page, ledger, closeTime, 'string');
  const terminal = `${String((BigInt(ledger + 1) << 32n) - 1n).padStart(19, '0')}-4294967295`;
  available(Array.isArray(page.events) && page.events.length < limit && page.cursor === terminal, 'incomplete native SAC event page');
  const closedAt = new Date(closeTime * 1000).toISOString();
  let previous = '';
  const seenSlots = new Map();
  const seenHashes = new Map();
  for (const row of page.events) {
    check(/^\d{19}-\d{10}$/.test(row?.id) && row.id > previous && row.id < terminal && row.ledger === ledger &&
      (row.ledgerClosedAt === closedAt || row.ledgerClosedAt === closedAt.replace('.000Z', 'Z')) && row.type === 'contract' &&
      row.contractId === XLM_SAC && isHash(row.txHash) && Array.isArray(row.topic ?? []) &&
      (!Object.hasOwn(row, 'inSuccessfulContractCall') || typeof row.inSuccessfulContractCall === 'boolean'), 'invalid event row');
    const position = BigInt(row.id.slice(0, 19));
    const order = Number((position >> 12n) & 0xfffffn);
    const op = Number(position & 0xfffn);
    check(position >> 32n === BigInt(ledger) && row.transactionIndex === order && row.operationIndex === op &&
      Number(row.id.slice(20)) <= 0xffff_ffff, 'event cursor disagrees with ledger or operation coordinates');
    const value = canonical(xdr.ScVal, row.value);
    const topics = (row.topic ?? []).map(topic => canonical(xdr.ScVal, topic));
    if (order === 0 || order === 0xfffff) {
      check(op === 0 && topics.length === 2 && topics[0].type === 'scvSymbol' && topics[0].value === 'fee' &&
        topics[1].type === 'scvAddress' && topics[1].value.type === 'scAddressTypeAccount' && value.type === 'scvI128' &&
        (order === 0 ? (value.value.hi << 64n | value.value.lo) > 0n : value.value.hi < 0n), 'invalid native SAC fee sentinel');
    } else {
      check((!seenSlots.has(order) || seenSlots.get(order) === row.txHash) &&
        (!seenHashes.has(row.txHash) || seenHashes.get(row.txHash) === order), 'event transaction hash disagrees with its slot');
      seenSlots.set(order, row.txHash);
      seenHashes.set(row.txHash, order);
    }
    previous = row.id;
  }
  return page.events;
}

function readAppliedSoroban(review, action, raw, tx, anchor, evidence, stateAnchor) {
  const { returnValue, events } = verifyHost(evidence);
  const [instanceKey, codeKey, markerKey] = receiverKeys(review, action);
  const keys = action.kind === 'upload' ? [codeKey] : markerKey ? [instanceKey, codeKey, markerKey] : [instanceKey, codeKey];
  const entries = readEntries(raw.entries, raw.keys, keys);
  check(stateAnchor.ledger >= tx.ledger, 'entry snapshot predates the transaction');
  available(entries.length === keys.length, 'required receiver evidence has disappeared');
  check(entries.every(entry => Number(entry.lastModifiedLedger) <= tx.ledger), 'receiver evidence changed after the transaction');
  const byKey = new Map(entries.map(entry => [entry.keyXdr, entry]));
  const code = byKey.get(codeKey);
  const operation = evidence.meta.operations[0];
  verifyCode(review, code);
  if (action.kind === 'upload') {
    check(returnValue.type === 'scvBytes' && hex(returnValue.value.toBytes()) === review.wasmHash && events.length === 0,
      'upload returned a different Wasm hash or unexpected events');
    const writes = changesFor(operation, codeKey).filter(change => change.type !== 'ledgerEntryState');
    if (writes.length) matchCreated(operation, codeKey, code, tx.ledger);
    return { entries, codeStatus: writes.length ? 'stored' : 'already-present' };
  }
  const instance = byKey.get(instanceKey);
  verifyInstance(review, instance);
  if (action.kind === 'deploy') {
    check(b64(returnValue) === b64(scVal(review.contract)) && events.length === 0, 'deployment returned a different instance or unexpected events');
    matchCreated(operation, instanceKey, instance, tx.ledger);
    return { entries };
  }
  const receiver = pins(review);
  const captureChain = chain(review, stateAnchor);
  const { transaction, coordinates } = captureTransaction(captureChain, tx, eventPage(raw.events, anchor));
  check(coordinates.length === 1, 'expected exactly one routed SAC transfer');
  const capture = { version: ROUTE_VERSION, chain: captureChain, transaction, entries,
    coordinates: normalizeRouteCoordinates(coordinates) };
  const amount = BigInt(action.amount);
  const pool = poolKey(review);
  const poolBalance = data => readRouteBalances(receiver, { version: ROUTE_VERSION, chain: captureChain,
    entries: [{ keyXdr: pool, entryXdr: b64(data), lastModifiedLedger: String(tx.ledger) }] }, []).pool;
  let transfer;
  if (action.kind === 'deposit') {
    const routeId = action.intent.routeId;
    const treasury = treasuries(review)[Number(routeId) - 1];
    check(treasury && action.recipient === wAddress(review.contract, routeId), 'reviewed W address differs from the route');
    transfer = readRouteDeposit(receiver, capture);
    check(transfer.from === action.signer && transfer.to === review.contract && transfer.routeId === routeId &&
      transfer.amountStroops === action.amount, 'deposit event differs from reviewed route, sender, or amount');
    delta(operation, pool, tx.ledger, poolBalance, amount);
    delta(operation, accountKey(action.signer), tx.ledger, classicBalance, -amount);
  } else {
    transfer = readRouteRelease(receiver, capture, { releaseId: action.intent.allocationId, treasury: action.recipient,
      treasuryRouteId: action.intent.routeId, amountStroops: action.amount });
    matchCreated(operation, markerKey, byKey.get(markerKey), tx.ledger);
    delta(operation, pool, tx.ledger, poolBalance, -amount);
    delta(operation, accountKey(action.recipient), tx.ledger, classicBalance, amount);
  }
  return { capture, transfer, entries, eventId: transfer.eventId };
}

/** Revalidate the original raw readback without RPC, signing, or dispatcher claims. */
export function validateCapture(review, action, hash, raw) {
  requireReview(review);
  requireAction(review, action, hash);
  const tx = txReply(raw, hash);
  const ledgers = [tx.ledger];
  const sorobanSuccess = action.kind !== 'fund' && tx.status === 'SUCCESS';
  const stateLedger = sorobanSuccess ? result(raw.entries, 'getLedgerEntries').latestLedger : undefined;
  if (sorobanSuccess) ledgers.push(stateLedger);
  const anchors = verifyChain(review, raw, ledgers);
  const anchor = anchors.get(tx.ledger);
  check(tx.ledger > Number(review.resetAnchor.ledger) && tx.createdAt === String(anchor.closeTime), 'transaction predates reset or differs from its header time');
  checkClose(action, tx.ledger, anchor);
  history(tx, tx.ledger, anchor.closeTime, 'string');
  const envelope = canonical(xdr.TransactionEnvelope, tx.envelopeXdr);
  check(envelope.type === 'envelopeTypeTx', 'expected standard transaction envelope');
  const { tx: body } = envelope.value;
  check(body.operations.length === 1 && hex(new Transaction(envelope, TESTNET).hash()) === hash, 'original transaction hash or operation count differs');
  const evidence = resultAndMeta(tx, body);
  let service;
  if (action.kind === 'fund') service = fund(action, envelope, body, evidence, tx, review);
  else {
    check(inspectSigned(review, action, tx.envelopeXdr) === hash, 'signature or signed operation conflicts with the review');
    const { ledgerBounds, timeBounds } = body.cond.value;
    check(tx.ledger >= ledgerBounds.minLedger && tx.ledger < ledgerBounds.maxLedger &&
      BigInt(anchor.closeTime) >= timeBounds.minTime && BigInt(anchor.closeTime) <= timeBounds.maxTime,
    'inclusion outside signed ledger or time bounds');
  }
  const detail = sorobanSuccess ? readAppliedSoroban(review, action, raw, tx, anchor, evidence, anchors.get(stateLedger)) : {};
  return { obligation: action.obligation, kind: action.kind, hash, ledger: String(tx.ledger), ledgerHash: anchor.hash,
    ledgerTime: String(anchor.closeTime), order: tx.applicationOrder, status: evidence.applied ? 'applied' : 'failed',
    fee: service ? '0' : String(evidence.feeCharged), feePayer: action.feePayer,
    amount: evidence.applied ? action.amount : '0', ...service, raw, ...detail };
}

/** Perform read-only, bounded RPC acquisition for an already identified transaction. No retries. */
export async function acquire(review, action, hash) {
  requireReview(review);
  requireAction(review, action, hash);
  const raw = await begin(review);
  raw.transaction = await rpc(review, 'getTransaction', { hash });
  const tx = txReply(raw, hash);
  check(tx.ledger > Number(review.resetAnchor.ledger) && tx.ledger >= Number(action.minLedger) && tx.ledger <= Number(action.maxLedger),
    'transaction outside the reviewed ledger range');
  const ledgers = [tx.ledger];
  if (tx.status === 'SUCCESS' && action.kind !== 'fund') {
    const keys = receiverKeys(review, action);
    raw.keys = action.kind === 'upload' ? [keys[1]] : keys;
    raw.entries = await rpc(review, 'getLedgerEntries', { keys: raw.keys });
    ledgers.push(result(raw.entries, 'getLedgerEntries').latestLedger);
    if (action.kind === 'deposit' || action.kind === 'release') {
      raw.events = await eventsRequest(review, tx.ledger);
    }
  }
  await getAnchors(review, ledgers, raw);
  return validateCapture(review, action, hash, raw);
}

function transactionResults(reply, anchor) {
  const { metadataXdr } = result(reply, 'getLedgers').ledgers[0];
  available(typeof metadataXdr === 'string' && metadataXdr.length > 0, 'complete ledger metadata unavailable');
  check(metadataXdr.length <= (16 << 20), 'ledger metadata exceeds the read bound');
  const { ledgerHeader, txProcessing } = canonical(xdr.LedgerCloseMeta, metadataXdr).value;
  check(ledgerHeader && b64(ledgerHeader) === anchor.history && Array.isArray(txProcessing), 'ledger metadata differs from header');
  const results = new xdr.TransactionResultSet({ results: txProcessing.map(tx => tx.result) });
  check(hex(digest(results.toXDR())) === anchor.resultHash, 'ledger transaction results are incomplete or differ from the header commitment');
  return txProcessing;
}

function byChangedKey(changes) {
  const groups = new Map();
  for (const change of changes) {
    const data = change.value?.data;
    const key = change.type === 'ledgerEntryRemoved' ? b64(change.value) : data && entryKey(data);
    if (!key) return null;
    const ordered = groups.get(key);
    if (ordered) ordered.push(b64(change));
    else groups.set(key, [b64(change)]);
  }
  return [...groups].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
}

// Normalize only interleaving of independent key changes. Keep every phase,
// operation, event slot and same-key change in its original order.
function metadataPayload(meta) {
  if (meta.type !== 'v4') return b64(meta);
  const { ext, sorobanMeta, txChangesBefore, txChangesAfter, events, diagnosticEvents, operations } = meta.value;
  const before = byChangedKey(txChangesBefore), after = byChangedKey(txChangesAfter);
  if (!before || !after) return b64(meta);
  const ops = [];
  for (const operation of operations) {
    const changes = byChangedKey(operation.changes);
    if (!changes) return b64(meta);
    ops.push([b64(operation.ext), changes, operation.events.map(b64)]);
  }
  return [b64(ext), sorobanMeta ? b64(sorobanMeta) : null, before, after, events.map(b64), diagnosticEvents.map(b64), ops];
}

function sameMeta(left, right) {
  return b64(left) === b64(right) || isDeepStrictEqual(metadataPayload(left), metadataPayload(right));
}

/** Comparison identity only; retain the original metadata XDR for provenance. */
export function metadataPayloadDigest(encoded) {
  return hex(digest(Buffer.from(JSON.stringify(metadataPayload(canonical(xdr.TransactionMeta, encoded))))));
}

/** Read the original obligations only. Caller must wrap this in the separate audit RPC grant guard. */
export async function corroborateInclusion(review, records) {
  requireReview(review);
  available(Array.isArray(records) && records.length > 0 && records.length === review.actions.length,
    'incomplete original observations');
  const byObligation = new Map(records.map(row => [row.obligation, row]));
  check(byObligation.size === records.length, 'repeated original obligation');
  const seen = new Set();
  const originals = review.actions.map(action => {
    const record = byObligation.get(action.obligation);
    available(record, 'original observation missing');
    const validated = validateCapture(review, action, record.hash, record.raw);
    check(!seen.has(validated.hash), 'reused original transaction hash');
    seen.add(validated.hash);
    return validated;
  });

  const base = await begin(review);
  const txLedgers = originals.map(row => Number(row.ledger));
  await getAnchors(review, txLedgers, base);
  const anchors = verifyChain(review, base, txLedgers);
  const retained = new Map(base.ledgers.map(page => [page.result.ledgers[0].sequence, page]));
  const processed = new Map(), eventPages = new Map();
  for (const original of originals) {
    const tx = txReply({ transaction: await rpc(review, 'getTransaction', { hash: original.hash }) }, original.hash);
    const approved = original.raw.transaction.result;
    const anchor = anchors.get(Number(original.ledger));
    check(anchor.hash === original.ledgerHash && tx.ledger === anchor.ledger && tx.createdAt === String(anchor.closeTime) &&
      tx.applicationOrder === original.order && tx.status === approved.status &&
      tx.envelopeXdr === approved.envelopeXdr && tx.resultXdr === approved.resultXdr,
    'fresh transaction or header differs from the original obligation');
    history(tx, tx.ledger, anchor.closeTime, 'string');

    if (!processed.has(tx.ledger)) processed.set(tx.ledger, transactionResults(retained.get(tx.ledger), anchor));
    const slot = processed.get(tx.ledger)[tx.applicationOrder - 1];
    const independentMeta = canonical(xdr.TransactionMeta, tx.resultMetaXdr);
    check(slot?.result && hex(slot.result.transactionHash.value) === original.hash && b64(slot.result.result) === tx.resultXdr &&
      slot.txApplyProcessing && sameMeta(slot.txApplyProcessing, independentMeta) &&
      (tx.resultMetaXdr === approved.resultMetaXdr ||
        sameMeta(independentMeta, canonical(xdr.TransactionMeta, approved.resultMetaXdr))),
    'ledger result, application slot, or operation metadata differs from original');
    if (!original.capture) continue;
    if (!eventPages.has(tx.ledger)) eventPages.set(tx.ledger, eventPage(await eventsRequest(review, tx.ledger), anchor));
    const { coordinates } = captureTransaction(chain(review, anchor), tx, eventPages.get(tx.ledger));
    check(isDeepStrictEqual(normalizeRouteCoordinates(coordinates), original.capture.coordinates),
      'fresh transfer event differs from the original operation slot');
  }
  return true;
}

function includesTransaction(row, hash) {
  const { transactionHash, result } = row.result;
  if (hex(transactionHash.value) === hash) return true;
  const outcome = result.result;
  return (outcome.type === 'txFeeBumpInnerSuccess' || outcome.type === 'txFeeBumpInnerFailed') &&
    hex(outcome.value.transactionHash.value) === hash;
}

/** Prove non-inclusion from a separately obtained and pinned, complete linked ledger scan. */
export function verifyAbsence(review, action, hash, raw) {
  requireReview(review);
  requireAction(review, action, hash);
  available(action.kind !== 'fund', 'Friendbot envelope validity is not bounded by the review');
  checkNetwork(review, raw?.network);
  available(Array.isArray(raw.ledgers) && raw.ledgers.length >= 2, 'complete ledger interval missing');
  check(raw.ledgers.length <= maxAbsenceLedgers, 'ledger interval exceeds the bounded absence scope');

  const reset = Number(review.resetAnchor.ledger);
  const minimum = Number(action.minLedger);
  const maximum = Number(action.maxLedger);
  const lastTime = Number(action.maxTime);
  let prior;
  for (const [i, reply] of raw.ledgers.entries()) {
    const row = readLedger(reply, reset + i);
    if (i === 0) check(row.hash === review.resetAnchor.ledgerHash && row.protocol === review.protocol, 'reset anchor or protocol differs');
    else checkLink(prior, row);
    const closed = row.ledger >= minimum && (row.ledger > maximum || row.closeTime > lastTime);
    if (row.ledger >= minimum) {
      const results = transactionResults(reply, row);
      check(!results.some(tx => includesTransaction(tx, hash)), 'original transaction is in the examined ledger history');
    }
    if (closed) {
      check(i === raw.ledgers.length - 1, 'ledger evidence extends beyond the first validity closure');
      return { ledger: String(row.ledger), ledgerTime: String(row.closeTime), ledgerHash: row.hash };
    }
    prior = row;
  }
  available(false, 'the complete ledger scan did not reach the end of the original validity window');
}
