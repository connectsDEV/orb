import { Address, Asset, Networks, StrKey, Transaction, hash, xdr } from '@stellar/stellar-sdk';

const networkPassphrase = Networks.TESTNET;
const networkId = hash(Buffer.from(networkPassphrase));
const xlm = Asset.native().contractId(networkPassphrase);
const digestPattern = /^[a-f0-9]{64}$/;
const decimal = /^(?:0|[1-9][0-9]*)$/;
const vector = (...values) => xdr.ScVal.scvVec(values);
const symbol = xdr.ScVal.scvSymbol;
const instanceKey = xdr.ScVal.scvLedgerKeyContractInstance();
const persistent = xdr.ContractDataDurability.persistent;

function requireThat(condition, reason) {
  if (!condition) throw new Error(`Ledger: ${reason}`);
}

function decode(type, encoded) {
  const value = type.fromXDR(encoded, 'base64');
  requireThat(value.toXDR('base64') === encoded, 'noncanonical XDR encoding');
  return value;
}

function integer(value, label, bits) {
  requireThat(typeof value === 'string' && decimal.test(value), `invalid ${label}`);
  const amount = BigInt(value);
  requireThat(amount < (1n << BigInt(bits)), `${label} out of range`);
  return amount;
}

function ledgerNumber(value) {
  const n = integer(value, 'ledger number', 31);
  requireThat(n > 0n, 'invalid ledger number');
  return n;
}

function arm(value, type) {
  requireThat(value?.type === type, `expected ${type}, got ${value?.type ?? 'missing value'}`);
  return value.value;
}

function i128(value) {
  const { hi, lo } = arm(value, 'scvI128');
  return (hi << 64n) | lo;
}

const hex = (bytes) => Buffer.from(bytes).toString('hex');
const fingerprint = (encoded) => hex(hash(encoded.toXDR()));
const same = (a, b) => a.toXDR('base64') === b.toXDR('base64');
const bytes = (value) => arm(value, 'scvBytes').value;

function baseAddress(scAddress) {
  requireThat(scAddress?.type === 'scAddressTypeAccount' || scAddress?.type === 'scAddressTypeContract',
    'expected an untagged account or contract address');
  return Address.fromScAddress(scAddress).toString();
}

const address = (value) => baseAddress(arm(value, 'scvAddress'));

function fields(entries, readKey = (key) => arm(key, 'scvSymbol')) {
  requireThat(Array.isArray(entries), 'expected an XDR map');
  const result = new Map();
  for (const { key, val } of entries) {
    const name = readKey(key);
    requireThat(!result.has(name), 'duplicate XDR map key');
    result.set(name, val);
  }
  return result;
}

const map = (value) => fields(arm(value, 'scvMap'));

function namedEvents(events, contract, name) {
  return events.filter((event) => event.type.name === 'contract' && event.contractId &&
    StrKey.encodeContract(event.contractId.value) === contract &&
    event.body.v0.topics[0]?.type === 'scvSymbol' && event.body.v0.topics[0].value === name);
}

function transfer(event) {
  const { topics, data } = event.body.v0;
  if (event.type.name !== 'contract' || !event.contractId || StrKey.encodeContract(event.contractId.value) !== xlm ||
      topics[0]?.type !== 'scvSymbol' || topics[0].value !== 'transfer') return null;
  requireThat(topics.length === 4 && arm(topics[3], 'scvString') === 'native', 'wrong native SAC transfer topics');
  let value = data;
  let routeId = null;
  if (data.type === 'scvMap') {
    const tagged = map(data);
    requireThat(tagged.size === 2, 'wrong muxed SAC transfer data');
    value = tagged.get('amount');
    routeId = arm(tagged.get('to_muxed_id'), 'scvU64').toString();
  }
  const amount = i128(value);
  requireThat(amount >= 0n, 'negative SAC amount');
  return { from: address(topics[1]), to: address(topics[2]), asset: xlm, amountStroops: amount.toString(), routeId };
}

function parseTransaction(record, anchor, end) {
  const ledger = ledgerNumber(record.ledger);
  requireThat(ledger >= anchor && ledger <= end, 'transaction outside captured ledger range');
  const envelope = decode(xdr.TransactionEnvelope, record.envelopeXdr);
  const body = arm(envelope, 'envelopeTypeTx').tx;
  requireThat(hex(new Transaction(envelope, networkPassphrase).hash()) === record.hash, 'transaction hash mismatch');
  const { result, feeCharged } = decode(xdr.TransactionResult, record.resultXdr);
  const results = arm(result, 'txSuccess');
  const meta = arm(decode(xdr.TransactionMeta, record.metaXdr), 'v4');
  requireThat(body.operations.length === 1 && results.length === 1 && meta.operations.length === 1,
    'expected one Soroban host operation');
  const op = body.operations[0];
  const { hostFunction, auth } = arm(op.body, 'invokeHostFunction');
  const source = op.sourceAccount ?? body.sourceAccount;
  const sourceAddress = StrKey.encodeEd25519PublicKey((source.type === 'keyTypeEd25519' ? source.ed25519 : source.med25519.ed25519).value);
  const operation = meta.operations[0];
  const success = arm(arm(arm(results[0], 'opInner'), 'invokeHostFunction'), 'invokeHostFunctionSuccess');
  requireThat(integer(record.feeStroops, 'transaction fee', 63) === feeCharged && feeCharged <= BigInt(body.fee),
    'transaction fee mismatch');
  const returnValue = meta.sorobanMeta?.returnValue;
  requireThat(returnValue && fingerprint(new xdr.InvokeHostFunctionSuccessPreImage({
    returnValue, events: operation.events,
  })) === hex(success.value), 'operation events or return value do not match the successful result');
  // Native SAC contract transfers in this path come from the sole host operation, never fee/diagnostic arrays.
  requireThat(!meta.events.some(({ event }) => transfer(event)), 'unexpected transaction-level SAC transfer');
  const invocation = hostFunction.type === 'hostFunctionTypeInvokeContract' ? hostFunction.value : null;
  return { hash: record.hash, ledger, hostFunction, invocation, auth, sourceAddress, events: operation.events, changes: operation.changes,
    returnValue, transfers: operation.events.map(transfer), txIndex: null };
}

function keyFor(contract, key) {
  return xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
    contract: Address.fromString(contract).toScAddress(), key, durability: persistent,
  }));
}

function codeKey(hashHex) {
  return xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: Buffer.from(hashHex, 'hex') }));
}

function dataKey(data) {
  if (data.type === 'contractData') {
    const { contract, key, durability } = data.value;
    return xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({ contract, key, durability }));
  }
  if (data.type === 'contractCode') return codeKey(hex(data.value.hash.value));
  requireThat(false, 'unsupported captured entry type');
}

function readEntries(records, end) {
  const entries = new Map();
  for (const record of records) {
    const key = decode(xdr.LedgerKey, record.keyXdr);
    const data = decode(xdr.LedgerEntryData, record.entryXdr);
    const ledger = ledgerNumber(record.lastModifiedLedger);
    requireThat(ledger <= end && same(key, dataKey(data)), 'snapshot ledger entry key or ledger mismatch');
    requireThat(!entries.has(record.keyXdr), 'duplicate snapshot ledger entry');
    entries.set(record.keyXdr, { data, ledger });
  }
  return (key) => {
    const entry = entries.get(key.toXDR('base64'));
    requireThat(entry, 'missing required snapshot ledger entry');
    return entry;
  };
}

function readInstance(entry, contract, pin) {
  const instance = arm(entry(keyFor(contract, instanceKey)).data.value.val, 'scvContractInstance');
  const codeHash = hex(arm(instance.executable, 'contractExecutableWasm').value);
  requireThat(pin === undefined || codeHash === pin, 'contract instance code hash differs from pinned code');
  const code = entry(codeKey(codeHash)).data.value.code;
  requireThat(hex(hash(code)) === codeHash, 'contract code bytes differ from executable hash');
  return instance;
}

function invocation(tx, contract, name, argsCount) {
  const call = tx.invocation;
  requireThat(call && baseAddress(call.contractAddress) === contract && call.functionName.toString() === name &&
    call.args.length === argsCount, `expected ${name} invocation on the pinned contract`);
  return call.args;
}

function matchesInvocation({ function: fn }, call) {
  return fn.type === 'sorobanAuthorizedFunctionTypeContractFn' && same(fn.value, call);
}

function authorizes(tx, credentials, authority) {
  if (credentials.type === 'sorobanCredentialsSourceAccount') return tx.sourceAddress === authority;
  if (credentials.type === 'sorobanCredentialsAddress' || credentials.type === 'sorobanCredentialsAddressV2') {
    const signer = credentials.value.address;
    return (signer.type === 'scAddressTypeAccount' || signer.type === 'scAddressTypeContract') &&
      baseAddress(signer) === authority;
  }
  return false;
}

function hasInvocationAuthority(tx, authority) {
  return tx.auth.some(({ credentials, rootInvocation }) =>
    matchesInvocation(rootInvocation, tx.invocation) && authorizes(tx, credentials, authority));
}

function hasTransferAuthority(tx, sender, call, occurrences) {
  const expected = call.toXDR('base64');
  for (const { credentials, rootInvocation } of tx.auth) {
    if (!authorizes(tx, credentials, sender)) continue;
    // Soroban records calls that require this signer's auth, not every frame of the host call.
    // A transfer can itself be an auth root or appear below other authorized calls.
    const pending = [rootInvocation];
    while (pending.length) {
      const { function: fn, subInvocations } = pending.pop();
      if (fn.type === 'sorobanAuthorizedFunctionTypeContractFn' && fn.value.toXDR('base64') === expected &&
          --occurrences === 0) return true;
      for (const child of subInvocations) pending.push(child);
    }
  }
  return false;
}

function changedEntry(tx, key, kinds) {
  const changes = tx.changes.filter((change) => kinds.includes(change.type) &&
    change.value?.data?.type === 'contractData' && same(dataKey(change.value.data), key));
  requireThat(changes.length === 1 && BigInt(changes[0].value.lastModifiedLedgerSeq) === tx.ledger,
    'missing or ambiguous recorded ledger entry change');
  return changes[0].value.data;
}

function matchEntryChange(tx, key, actual, kinds) {
  requireThat(same(changedEntry(tx, key, kinds), actual.data) && actual.ledger === tx.ledger,
    'snapshot does not match the recorded ledger entry change');
}

function eventPosition(id) {
  return typeof id === 'string' ? /^(\d{19})-(\d{10})$/.exec(id) : null;
}

function locateTransfer(ref, transactions, claimed, cursors, resetAnchor) {
  const tx = transactions.get(ref.transactionHash);
  requireThat(tx && ref.scope === 'operation' && ref.operationIndex === 0 &&
    Number.isInteger(ref.eventIndex) && ref.eventIndex >= 0 && tx.transfers[ref.eventIndex],
  'missing successful SAC transfer at the claimed event coordinates');
  const match = eventPosition(ref.eventId);
  requireThat(match, 'invalid RPC event ID');
  const toid = BigInt(match[1]);
  const txIndex = (toid >> 12n) & 0xfffffn;
  requireThat((toid >> 32n) === tx.ledger && (toid & 0xfffn) === 0n && txIndex > 0n &&
    BigInt(match[2]) === BigInt(ref.eventIndex), 'RPC event ID does not match the supplied event coordinates');
  const position = match[1];
  requireThat((tx.txIndex === null || tx.txIndex === txIndex) &&
    (!cursors.has(position) || cursors.get(position) === tx), 'inconsistent RPC transaction position');
  tx.txIndex = txIndex;
  cursors.set(position, tx);
  const key = `${tx.hash}:${ref.eventIndex}`;
  requireThat(!claimed.has(key), 'SAC transfer reused');
  claimed.add(key);
  return { tx, transfer: {
    transactionHash: tx.hash, eventId: ref.eventId, scope: 'operation', operationIndex: 0, eventIndex: ref.eventIndex,
    ledger: tx.ledger.toString(), ...tx.transfers[ref.eventIndex], networkPassphrase, resetAnchor, successful: true,
  } };
}

function chainRange(chain) {
  const { resetAnchor, receivingContract } = chain;
  requireThat(chain.networkPassphrase === networkPassphrase && chain.xlmSac === xlm &&
    StrKey.isValidContract(receivingContract) && receivingContract !== xlm, 'expected a testnet receiver and the native XLM SAC');
  requireThat(digestPattern.test(resetAnchor.ledgerHash) && digestPattern.test(chain.evidenceLedgerHash), 'invalid ledger digest');
  const anchor = ledgerNumber(resetAnchor.ledger);
  const end = ledgerNumber(chain.evidenceLedger);
  requireThat(anchor <= end && (anchor !== end || resetAnchor.ledgerHash === chain.evidenceLedgerHash), 'inconsistent reset anchor');
  return { anchor, end };
}

function checkDeposit(tx, movement, receiver, direct = false) {
  const { from, to, routeId, amountStroops, eventIndex } = movement;
  const amount = BigInt(amountStroops);
  requireThat(to === receiver && from !== receiver && routeId !== null && amount > 0n,
    'expected a positive routed SAC deposit');
  requireThat(tx.invocation, 'expected a contract call for the routed SAC deposit');
  const args = new xdr.InvokeContractArgs({
    contractAddress: Address.fromString(xlm).toScAddress(),
    functionName: 'transfer',
    args: [
      Address.fromString(from).toScVal(),
      xdr.ScVal.scvAddress(xdr.ScAddress.scAddressTypeMuxedContract(new xdr.MuxedContract({
        contractId: new xdr.ContractId(StrKey.decodeContract(receiver)), id: BigInt(routeId),
      }))),
      xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: amount >> 64n, lo: BigInt.asUintN(64, amount) })),
    ],
  });
  // Do not reuse one authorization for duplicate-looking events, even across separate decode calls.
  let occurrences = 1;
  for (let index = 0; index < eventIndex; index++) {
    const earlier = tx.transfers[index];
    if (earlier?.from === from && earlier.to === to && earlier.routeId === routeId &&
        earlier.amountStroops === amountStroops) occurrences++;
  }
  if (baseAddress(tx.invocation.contractAddress) === xlm) {
    requireThat(occurrences === 1 && same(tx.invocation, args), 'deposit transfer does not match the routed SAC invocation');
    requireThat(hasInvocationAuthority(tx, from), 'deposit invocation lacks the sender authority');
  } else {
    requireThat(!direct && hasTransferAuthority(tx, from, args, occurrences), 'deposit transfer lacks exact sender authority or is not direct');
  }
}

/** Decodes referenced SAC transfers in one capture, requiring exact sender authorization for routed deposits. */
export function decodeTransfers(chain, transaction, coordinates, { directDeposit = false } = {}) {
  const { anchor, end } = chainRange(chain);
  const tx = parseTransaction(transaction, anchor, end);
  const transactions = new Map([[tx.hash, tx]]);
  const claimed = new Set();
  const cursors = new Map();
  if (directDeposit) requireThat(coordinates.length === 1 && tx.transfers.filter(Boolean).length === 1,
    'expected one direct deposit transfer');
  return coordinates.map((ref) => {
    const located = locateTransfer(ref, transactions, claimed, cursors, chain.resetAnchor);
    if (directDeposit || located.transfer.to === chain.receivingContract)
      checkDeposit(tx, located.transfer, chain.receivingContract, directDeposit);
    return located.transfer;
  });
}

/** Preserve the bytes and associate each SAC transfer with its actual RPC cursor. */
export function captureTransaction(chain, rpcTransaction, rpcEvents) {
  const {anchor, end} = chainRange(chain);
  const {txHash, ledger, envelopeXdr, resultXdr, resultMetaXdr, applicationOrder} = rpcTransaction;
  requireThat(rpcTransaction.status === 'SUCCESS' && rpcTransaction.feeBump === false &&
    digestPattern.test(txHash) && Number.isSafeInteger(ledger) && Number.isInteger(applicationOrder) &&
    applicationOrder > 0 && applicationOrder <= 0xfffff, 'invalid successful RPC transaction');
  const feeStroops = decode(xdr.TransactionResult, resultXdr).feeCharged.toString();
  const transaction = {hash:txHash, ledger:String(ledger), envelopeXdr, resultXdr, metaXdr:resultMetaXdr, feeStroops};
  const tx = parseTransaction(transaction, anchor, end);
  const transactions = new Map([[txHash, tx]]), claimed = new Set(), cursors = new Map();
  const transferTopic = symbol('transfer').toXDR('base64');
  const matched = new Map();
  for (const event of rpcEvents) {
    const position = eventPosition(event?.id);
    const toid = position ? BigInt(position[1]) : 0n;
    const eventIndex = position ? Number(position[2]) : -1;
    const inOperation = (toid >> 32n) === tx.ledger && ((toid >> 12n) & 0xfffffn) === BigInt(applicationOrder) &&
      (toid & 0xfffn) === 0n;
    if (!inOperation || !tx.transfers[eventIndex]) {
      requireThat(!(event?.txHash === txHash && event.topic?.[0] === transferTopic),
        'unexpected RPC transfer event position');
      continue;
    }
    requireThat(!matched.has(eventIndex), 'ambiguous RPC transfer event');
    matched.set(eventIndex, event);
  }
  const coordinates = [];
  for (const [eventIndex, movement] of tx.transfers.entries()) {
    if (!movement) continue;
    const event = matched.get(eventIndex);
    requireThat(event, 'missing RPC transfer event');
    const {topics, data} = tx.events[eventIndex].body.v0;
    requireThat(event.txHash === txHash && event.ledger === ledger && event.contractId === chain.xlmSac &&
      event.type === 'contract' && event.inSuccessfulContractCall !== false &&
      (event.transactionIndex === undefined || event.transactionIndex === applicationOrder) &&
      (event.operationIndex === undefined || event.operationIndex === 0) &&
      Array.isArray(event.topic) && event.topic.length === topics.length &&
      topics.every((topic, i) => topic.toXDR('base64') === event.topic[i]) &&
      data.toXDR('base64') === event.value, 'RPC event does not match the operation transfer');
    const ref = {transactionHash:txHash, eventId:event.id, scope:'operation', operationIndex:0, eventIndex};
    locateTransfer(ref, transactions, claimed, cursors, chain.resetAnchor);
    coordinates.push(ref);
  }
  return {transaction, coordinates};
}

function checkDeployment(transactions, channel, delay) {
  let deployment;
  let deposit;
  for (const tx of transactions.values()) {
    if (tx.hostFunction.type !== 'hostFunctionTypeCreateContractV2') continue;
    const { contractIdPreimage, executable, constructorArgs } = tx.hostFunction.value;
    const preimage = xdr.HashIdPreimage.envelopeTypeContractId(new xdr.HashIdPreimageContractId({
      networkId, contractIdPreimage,
    }));
    if (StrKey.encodeContract(hash(preimage.toXDR())) !== channel.instance) continue;
    requireThat(!deployment && address(tx.returnValue) === channel.instance && constructorArgs.length === 6 &&
      hex(arm(executable, 'contractExecutableWasm').value) === channel.codeHash, 'wrong channel deployment');
    const [asset, from, key, to, amount, period] = constructorArgs;
    deposit = i128(amount);
    requireThat(address(asset) === xlm && address(from) === channel.treasury && address(to) === channel.recipient &&
      hex(bytes(key)) === channel.commitmentPublicKey && BigInt(arm(period, 'scvU32')) === delay && deposit >= 0n,
    'channel constructor arguments differ from configuration');
    const opened = namedEvents(tx.events, channel.instance, 'open');
    requireThat(opened.length === 1, 'missing unique channel open event');
    const event = map(opened[0].body.v0.data);
    requireThat(address(event.get('token')) === xlm && address(event.get('from')) === channel.treasury &&
      address(event.get('to')) === channel.recipient && hex(bytes(event.get('commitment_key'))) === channel.commitmentPublicKey &&
      i128(event.get('amount')) === deposit && BigInt(arm(event.get('refund_waiting_period'), 'scvU32')) === delay,
    'channel open event differs from constructor');
    deployment = tx;
  }
  requireThat(deployment, 'missing pinned channel deployment');
  return { deployment, deposit };
}

function checkChannelEvent(tx, channel, name, party, destination, amount) {
  const events = namedEvents(tx.events, channel, name);
  requireThat(events.length === 1, `missing or ambiguous channel ${name} event`);
  const event = map(events[0].body.v0.data);
  requireThat(address(event.get(party)) === destination && i128(event.get('amount')) === amount,
    `channel ${name} event differs from SAC transfer`);
}

function channelStorage(instance, pins) {
  const store = fields(instance.storage, key => {
    const tuple = arm(key, 'scvVec');
    requireThat(tuple?.length === 1, 'invalid channel storage key');
    return arm(tuple[0], 'scvSymbol');
  });
  requireThat(address(store.get('Token')) === xlm && address(store.get('From')) === pins.treasury &&
    address(store.get('To')) === pins.recipient && hex(bytes(store.get('CommitmentKey'))) === pins.commitmentPublicKey &&
    BigInt(arm(store.get('RefundWaitingPeriod'), 'scvU32')) === BigInt(pins.refundDelay),
  'channel instance configuration differs from pins');
  return store;
}

const balanceKeyFor = instance => keyFor(xlm, vector(symbol('Balance'), Address.fromString(instance).toScVal()));
const releaseMarker = (receiver, releaseId) => keyFor(receiver, vector(symbol('Released'),
  xdr.ScVal.scvBytes(Buffer.from(releaseId, 'hex'))));

/** Exact ordered LedgerKey XDRs for one atomic getLedgerEntries request. */
export function captureKeys(pins, kind) {
  const keys = [keyFor(pins.receivingContract, instanceKey), codeKey(pins.receiverCodeHash)];
  switch (kind) {
    case 'deposit-a':
    case 'deposit-b':
      break;
    case 'release':
      keys.push(releaseMarker(pins.receivingContract, pins.releaseId));
      break;
    case 'open':
    case 'close':
    case 'close_start':
    case 'refund':
      keys.push(releaseMarker(pins.receivingContract, pins.releaseId), keyFor(pins.instance, instanceKey),
        codeKey(pins.codeHash), balanceKeyFor(pins.instance));
      break;
    default: throw new Error('Unknown capture stage.');
  }
  return keys.map(key => key.toXDR('base64'));
}

function checkBalance(data, expected) {
  const balance = map(data.value.val);
  requireThat(arm(balance.get('authorized'), 'scvBool') && !arm(balance.get('clawback'), 'scvBool') &&
    i128(balance.get('amount')) === expected, 'SAC balance differs from replayed channel movements');
}

function checkChannelBalance(tx, instance, expected) {
  checkBalance(changedEntry(tx, balanceKeyFor(instance), ['ledgerEntryCreated', 'ledgerEntryUpdated']), expected);
}

function receiverConfiguration(entry, pins, approvedRoutes) {
  const instance = readInstance(entry, pins.receivingContract, pins.receiverCodeHash);
  const config = map(fields(instance.storage).get('config'));
  const routes = fields(arm(config.get('routes'), 'scvMap'), key => arm(key, 'scvU64').toString());
  requireThat(address(config.get('authority')) === pins.authority && address(config.get('xlm_sac')) === xlm &&
    routes.get(pins.routeId) && address(routes.get(pins.routeId)) === pins.treasury, 'receiver configuration mismatch');
  if (approvedRoutes) {
    requireThat(approvedRoutes.length === 2 && routes.size === approvedRoutes.length &&
      new Set(approvedRoutes.map(route => route.routeId)).size === approvedRoutes.length &&
      approvedRoutes.some(route => route.routeId === pins.routeId && route.campaignId === pins.campaignId &&
        route.treasury === pins.treasury), 'receiver campaign map mismatch');
    for (const {routeId, treasury} of approvedRoutes) {
      requireThat(routes.get(routeId) && address(routes.get(routeId)) === treasury, 'pinned route treasury mismatch');
    }
  }
}

function checkCaptureChain(chain, pins) {
  const range = chainRange(chain);
  requireThat(chain.networkPassphrase === pins.networkPassphrase && chain.receivingContract === pins.receivingContract &&
    chain.xlmSac === pins.xlmSac && chain.resetAnchor.ledger === pins.resetAnchor.ledger &&
    chain.resetAnchor.ledgerHash === pins.resetAnchor.ledgerHash, 'unexpected chain pins');
  return range;
}

/** Validate a collected or archived snapshot; this never establishes voucher authorization. */
export function validateObservation(pins, kind, capture, approvedRoutes) {
  requireThat(capture, 'missing capture');
  const {chain, transaction, coordinates, entries} = capture;
  const {end} = checkCaptureChain(chain, pins);
  const expectedKeys = new Set(captureKeys(pins, kind));
  requireThat(Array.isArray(entries) && entries.length === expectedKeys.size &&
    entries.every(record => expectedKeys.delete(record.keyXdr)), 'unexpected or missing snapshot entries');
  const entry = readEntries(entries, end);
  const receiverKey = keyFor(pins.receivingContract, instanceKey);
  requireThat(entry(receiverKey).ledger <= ledgerNumber(transaction.ledger),
    'receiver configuration snapshot is newer than the observed transaction');
  receiverConfiguration(entry, pins, approvedRoutes);
  if (kind === 'deposit-a' || kind === 'deposit-b') {
    const [deposit] = decodeTransfers(chain, transaction, coordinates, {directDeposit:true});
    requireThat((deposit.routeId === pins.routeId) === (kind === 'deposit-a'), 'deposit does not match pinned campaign route');
    return deposit;
  }
  const marker = entry(releaseMarker(pins.receivingContract, pins.releaseId));
  requireThat(arm(marker.data.value.val, 'scvBool') === true && marker.ledger <= ledgerNumber(transaction.ledger),
    'missing released allocation marker in snapshot');
  return observeChannel(pins, kind, capture, null, entry);
}

// Only feed these records from the operator's approved capture source. As with the
// offline replay, successful XDR decoding is not an independent ledger inclusion proof.
export function channelObservation(pins, kind, capture, accepted = null) {
  return observeChannel(pins, kind, capture, accepted);
}

function observeChannel(pins, kind, capture, accepted, strictEntry) {
  const { chain, transaction, coordinates, entries } = capture;
  const { anchor, end } = checkCaptureChain(chain, pins);
  const tx = parseTransaction(transaction, anchor, end);
  const transactions = new Map([[tx.hash, tx]]), claimed = new Set(), cursors = new Map();
  const transfers = coordinates.map(ref => locateTransfer(ref, transactions, claimed, cursors, chain.resetAnchor).transfer);
  requireThat(tx.transfers.filter(Boolean).length === transfers.length, 'unaccounted channel transfer');
  const amount = BigInt(pins.capStroops);
  const delay = BigInt(pins.refundDelay);
  const instance = keyFor(pins.instance, instanceKey);
  const balanceKey = balanceKeyFor(pins.instance);
  const storage = strictEntry && kind !== 'release'
    ? channelStorage(readInstance(strictEntry, pins.instance, pins.codeHash), pins) : null;
  const withdrawn = storage?.get('WithdrawnAmount');
  const paidInSnapshot = withdrawn === undefined ? 0n : i128(withdrawn);
  function checkSnapshotBalance(expected, changed = true) {
    if (!strictEntry) return;
    const record = strictEntry(balanceKey);
    checkBalance(record.data, expected);
    requireThat(record.ledger <= tx.ledger, 'SAC balance snapshot is newer than the observed transaction');
    if (changed) matchEntryChange(tx, balanceKey, record, ['ledgerEntryCreated', 'ledgerEntryUpdated']);
  }
  function payment(from, to, value) {
    const matches = transfers.filter(m => m.from === from && m.to === to && m.routeId === null &&
      m.amountStroops === String(value));
    requireThat(matches.length === 1, 'missing or ambiguous movement of pinned funds');
    return matches[0];
  }
  const result = { hash: tx.hash, ledger: Number(tx.ledger), position:transfers[0]?.eventId.slice(0, 19), transfer:null };
  switch (kind) {
    case 'release': {
      const [id, route, value] = invocation(tx, pins.receivingContract, 'release', 3);
      requireThat(hasInvocationAuthority(tx, pins.authority) && tx.returnValue.type === 'scvVoid' && bytes(id).length === 16 &&
        hex(bytes(id)) === pins.releaseId && arm(route, 'scvU64').toString() === pins.routeId &&
        i128(value) === amount && transfers.length === 1, 'wrong release or operator authority');
      if (strictEntry) {
        const marker = releaseMarker(pins.receivingContract, pins.releaseId);
        matchEntryChange(tx, marker, strictEntry(marker), ['ledgerEntryCreated']);
      } else receiverConfiguration(readEntries(entries, end), pins);
      result.transfer = payment(pins.receivingContract, pins.treasury, amount);
      break;
    }
    case 'open': {
      const { deposit } = checkDeployment(transactions, pins, delay);
      requireThat(deposit === amount && transfers.length === 1 && tx.sourceAddress === pins.treasury,
        'wrong funding source or amount');
      const entry = strictEntry ?? readEntries(entries, end);
      const opened = storage ?? channelStorage(readInstance(entry, pins.instance, pins.codeHash), pins);
      matchEntryChange(tx, instance, entry(instance), ['ledgerEntryCreated']);
      requireThat(!opened.has('CloseEffectiveAtLedger') && !opened.has('WithdrawnAmount'), 'wrong channel state at opening');
      if (strictEntry) checkSnapshotBalance(amount);
      else checkChannelBalance(tx, pins.instance, amount);
      result.transfer = payment(pins.treasury, pins.instance, amount);
      break;
    }
    case 'close_start':
    case 'close': {
      const start = kind === 'close_start';
      const args = invocation(tx, pins.instance, kind, start ? 0 : 2);
      requireThat(hasInvocationAuthority(tx, start ? pins.treasury : pins.recipient), 'wrong closing authority');
      const closes = namedEvents(tx.events, pins.instance, 'close');
      const effective = start ? (tx.ledger + delay > 0xffff_ffffn ? 0xffff_ffffn : tx.ledger + delay) : tx.ledger;
      requireThat(closes.length === 1 && BigInt(arm(map(closes[0].body.v0.data).get('effective_at_ledger'), 'scvU32')) === effective,
        'missing or incorrect effective close ledger');
      result.effectiveAt = Number(effective);
      if (strictEntry) {
        matchEntryChange(tx, instance, strictEntry(instance), ['ledgerEntryUpdated']);
        requireThat(BigInt(arm(storage.get('CloseEffectiveAtLedger'), 'scvU32')) === effective,
          'snapshot effective close ledger mismatch');
      }
      if (start) {
        requireThat(transfers.length === 0 && paidInSnapshot === 0n, 'unexpected close_start payout');
        checkSnapshotBalance(amount, false);
        break;
      }
      const paid = i128(args[0]);
      requireThat(paid > 0n && paid <= amount && bytes(args[1]).length === 64 &&
        (strictEntry ? paidInSnapshot === paid : accepted && paid.toString() === accepted.cumulativeStroops &&
          hex(bytes(args[1])) === accepted.signature) && transfers.length >= 1 && transfers.length <= 2,
      'close does not match the recorded payout or accepted voucher');
      payment(pins.instance, pins.recipient, paid);
      checkChannelEvent(tx, pins.instance, 'withdraw', 'to', pins.recipient, paid);
      if (transfers.length === 2) {
        requireThat(amount > paid, 'unexpected refund');
        result.transfer = payment(pins.instance, pins.treasury, amount - paid);
        checkChannelEvent(tx, pins.instance, 'refund', 'from', pins.treasury, amount - paid);
      }
      const remaining = result.transfer ? 0n : amount - paid;
      if (strictEntry) checkSnapshotBalance(remaining);
      else checkChannelBalance(tx, pins.instance, remaining);
      break;
    }
    case 'refund': {
      invocation(tx, pins.instance, 'refund', 0);
      requireThat(hasInvocationAuthority(tx, pins.treasury) && transfers.length === 1, 'expected a treasury-authorized refund');
      const remainder = amount - (strictEntry ? paidInSnapshot : BigInt(accepted?.cumulativeStroops ?? '0'));
      if (strictEntry) {
        const effective = BigInt(arm(storage.get('CloseEffectiveAtLedger'), 'scvU32'));
        requireThat(effective > 0n && effective <= tx.ledger && strictEntry(instance).ledger <= tx.ledger &&
          paidInSnapshot >= 0n && remainder > 0n, 'refund snapshot does not show an effective close');
      }
      result.transfer = payment(pins.instance, pins.treasury, remainder);
      checkChannelEvent(tx, pins.instance, 'refund', 'from', pins.treasury, remainder);
      if (strictEntry) checkSnapshotBalance(0n);
      else checkChannelBalance(tx, pins.instance, 0n);
      break;
    }
    default: throw new Error('Unknown channel transition.');
  }
  return result;
}

/** Checks consistency of the captured ledger half of a v1 run; does not establish ledger inclusion. */
export function verifyLedger(run) {
  const { chain, channel, transactions: records, entries } = run.ledger;
  const { credits, routes, accounting } = run.operator;
  const { resetAnchor, receivingContract: receiver } = chain;
  requireThat(run.schemaVersion === 1, 'expected v1 evidence');
  const { anchor, end } = chainRange(chain);
  requireThat(digestPattern.test(channel.codeHash) && digestPattern.test(channel.commitmentPublicKey), 'invalid channel digest');
  requireThat(StrKey.isValidContract(channel.instance) &&
    new Set([receiver, channel.instance, xlm]).size === 3 && StrKey.isValidEd25519PublicKey(channel.treasury) &&
    StrKey.isValidEd25519PublicKey(channel.recipient), 'invalid or overlapping receiver/channel addresses');
  const delay = integer(channel.refundDelay, 'refund delay', 32);
  const cap = integer(channel.capStroops, 'channel cap', 127);
  const allocation = integer(accounting.allocationStroops, 'allocation', 127);
  requireThat(delay > 0n && allocation > 0n && allocation === cap, 'invalid channel delay, cap or allocation');
  const transactions = new Map();
  for (const record of records) {
    const tx = parseTransaction(record, anchor, end);
    requireThat(!transactions.has(record.hash), 'duplicate transaction hash');
    transactions.set(record.hash, tx);
  }
  const entry = readEntries(entries, end);

  const receiverStorage = fields(readInstance(entry, receiver).storage);
  const config = map(receiverStorage.get('config'));
  const authority = address(config.get('authority'));
  const pinnedRoutes = fields(arm(config.get('routes'), 'scvMap'), (key) => arm(key, 'scvU64').toString());
  requireThat(StrKey.isValidEd25519PublicKey(authority) && address(config.get('xlm_sac')) === xlm &&
    routes.length === 2 && pinnedRoutes.size === routes.length && new Set(routes.map((route) => route.campaignId)).size === 2 &&
    new Set(routes.map((route) => route.routeId)).size === 2 &&
    routes.every(({ treasury }) => StrKey.isValidEd25519PublicKey(treasury)), 'invalid receiving contract configuration or campaign map');
  const commitmentAccount = StrKey.encodeEd25519PublicKey(Buffer.from(channel.commitmentPublicKey, 'hex'));
  requireThat(new Set([authority, ...routes.map(({ treasury }) => treasury), commitmentAccount, channel.recipient]).size ===
    routes.length + 3, 'overlapping operator and channel roles');
  for (const route of routes) requireThat(address(pinnedRoutes.get(route.routeId)) === route.treasury, 'pinned route treasury mismatch');
  const campaign = routes.find(({ campaignId }) => campaignId === accounting.campaignId);
  requireThat(campaign?.treasury === channel.treasury, 'allocation campaign treasury differs from channel funder');
  const channelInstance = readInstance(entry, channel.instance, channel.codeHash);
  const storage = channelStorage(channelInstance, channel);

  const claimed = new Set();
  const cursors = new Map();
  const transfers = [];
  const locate = (ref) => {
    const located = locateTransfer(ref, transactions, claimed, cursors, resetAnchor);
    transfers.push(located.transfer);
    return located;
  };
  requireThat(credits.length === 2 && new Set(credits.map(({ campaignId }) => campaignId)).size === 2 &&
    credits[0].amountStroops === credits[1].amountStroops, 'expected equal deposits for both campaigns');
  const deposits = credits.map((credit) => {
    const { tx, transfer: movement } = locate(credit.deposit);
    const route = routes.find(({ campaignId }) => campaignId === credit.campaignId);
    checkDeposit(tx, movement, receiver);
    requireThat(route && movement.routeId === route.routeId && movement.routeId === credit.routeId &&
      movement.from !== channel.instance && movement.amountStroops === credit.amountStroops && BigInt(movement.amountStroops) >= allocation,
    'deposit transfer does not match the approved route or amount');
    return movement;
  });

  const release = locate(accounting.release);
  const [allocationId, releaseRoute, releaseAmount] = invocation(release.tx, receiver, 'release', 3);
  requireThat(hasInvocationAuthority(release.tx, authority), 'release invocation lacks the configured authority');
  requireThat(release.tx.returnValue.type === 'scvVoid' && bytes(allocationId).length === 16 &&
    hex(bytes(allocationId)) === run.manifest.runId &&
    arm(releaseRoute, 'scvU64').toString() === campaign.routeId && i128(releaseAmount) === allocation &&
    release.transfer.from === receiver && release.transfer.to === channel.treasury && release.transfer.routeId === null &&
    release.transfer.amountStroops === accounting.allocationStroops && deposits.every((deposit) => deposit.eventId < release.transfer.eventId),
  'release does not match the allocation, route and treasury');
  const marker = keyFor(receiver, vector(symbol('Released'), allocationId));
  const recordedMarker = entry(marker);
  requireThat(arm(recordedMarker.data.value.val, 'scvBool') === true, 'missing released allocation marker');
  matchEntryChange(release.tx, marker, recordedMarker, ['ledgerEntryCreated']);

  const { deployment, deposit: initialFunding } = checkDeployment(transactions, channel, delay);
  const close = transactions.get(accounting.closeTransactionHash);
  requireThat(close, 'missing successful channel close');
  const [closeAmountVal, signature] = invocation(close, channel.instance, 'close', 2);
  const closeAmount = i128(closeAmountVal);
  requireThat(bytes(signature).length === 64 && closeAmount >= 0n && closeAmount <= allocation,
    'invalid close commitment arguments');
  const closed = namedEvents(close.events, channel.instance, 'close');
  requireThat(closed.length === 1 && BigInt(arm(map(closed[0].body.v0.data).get('effective_at_ledger'), 'scvU32')) === close.ledger &&
    BigInt(arm(storage.get('CloseEffectiveAtLedger'), 'scvU32')) === close.ledger, 'missing immediate channel close evidence');
  const atOrBeforeClose = (tx) => tx === close || tx.ledger < close.ledger ||
    (tx.ledger === close.ledger && (close.txIndex === null || tx.txIndex < close.txIndex));

  const balances = new Map();

  let funding = 0n;
  let paid = 0n;
  let returned = 0n;
  let lastMovement;
  let recordedInitialFunding = 0n;
  const movements = accounting.movements.map((movement) => ({ ...locate(movement.evidence), ...movement }));
  movements.sort((a, b) => a.transfer.eventId < b.transfer.eventId ? -1 : 1);
  for (const { tx, transfer: movement, amountStroops, kind } of movements) {
    const amount = integer(amountStroops, 'channel movement', 127);
    requireThat(amount > 0n && amountStroops === movement.amountStroops && movement.routeId === null,
      'wrong channel movement amount or tagged payment');
    if (kind === 'funding') {
      requireThat(movement.from === channel.treasury && movement.to === channel.instance &&
        movement.eventId > release.transfer.eventId && tx.ledger >= deployment.ledger && atOrBeforeClose(tx) &&
        paid === 0n && returned === 0n, 'channel funding does not trace to the treasury release');
      if (tx === deployment) recordedInitialFunding += amount;
      else requireThat(i128(invocation(tx, channel.instance, 'top_up', 1)[0]) === amount, 'top-up amount mismatch');
      funding += amount;
    } else if (kind === 'payout') {
      requireThat(movement.from === channel.instance && movement.to === channel.recipient &&
        atOrBeforeClose(tx) && returned === 0n, 'wrong channel payout');
      const [cumulative, voucher] = invocation(tx, channel.instance, tx === close ? 'close' : 'settle', 2);
      paid += amount;
      requireThat(bytes(voucher).length === 64 && i128(cumulative) === paid, 'payout differs from cumulative commitment');
      checkChannelEvent(tx, channel.instance, 'withdraw', 'to', channel.recipient, amount);
    } else {
      requireThat(kind === 'refund' && movement.from === channel.instance && movement.to === channel.treasury &&
        (tx === close || tx.ledger > close.ledger ||
          (tx.ledger === close.ledger && close.txIndex !== null && tx.txIndex > close.txIndex)) && paid === closeAmount,
      'wrong channel refund or refund before close');
      if (tx !== close) invocation(tx, channel.instance, 'refund', 0);
      requireThat(amount === funding - paid - returned, 'refund did not return the entire remainder');
      returned += amount;
      checkChannelEvent(tx, channel.instance, 'refund', 'from', channel.treasury, amount);
    }
    requireThat(paid + returned <= funding && funding <= allocation, 'channel movement exceeded available allocation');
    balances.set(tx, funding - paid - returned);
    lastMovement = tx;
  }
  const withdrawn = storage.get('WithdrawnAmount');
  const balanceKey = keyFor(xlm, vector(symbol('Balance'), Address.fromString(channel.instance).toScVal()));
  const balanceEntry = entry(balanceKey);
  const balanceFields = map(balanceEntry.data.value.val);
  const balance = i128(balanceFields.get('amount'));
  requireThat(arm(balanceFields.get('authorized'), 'scvBool') && !arm(balanceFields.get('clawback'), 'scvBool') &&
    funding === allocation && recordedInitialFunding === initialFunding && paid === closeAmount &&
    (withdrawn === undefined ? 0n : i128(withdrawn)) === paid && balance === funding - paid - returned &&
    balance === 0n && accounting.residualStroops === '0' &&
    accounting.refundStatus === (returned > 0n ? 'confirmed' : 'not-needed'), 'channel balance, payout or refund does not reconcile');
  matchEntryChange(lastMovement, balanceKey, balanceEntry, ['ledgerEntryCreated', 'ledgerEntryUpdated']);
  matchEntryChange(close, keyFor(channel.instance, instanceKey), entry(keyFor(channel.instance, instanceKey)), ['ledgerEntryUpdated']);
  for (const [tx, expected] of balances) checkChannelBalance(tx, channel.instance, expected);

  for (const tx of transactions.values()) {
    for (const [index, movement] of tx.transfers.entries()) {
      if (movement && [movement.from, movement.to].some((party) => party === receiver || party === channel.instance)) {
        requireThat(claimed.has(`${tx.hash}:${index}`), 'unclaimed SAC transfer involving the receiver or channel');
      }
    }
  }
  return { transfers, closeAmountStroops: closeAmount.toString(), balanceStroops: balance.toString() };
}
