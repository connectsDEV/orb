import { createRequire } from 'node:module';
import { isDeepStrictEqual } from 'node:util';
import { digest, pin } from './authorization.mjs';
import { fleetTestnetKeys, observeFleetTestnetCut, verifyFleetTestnetState } from '../fleet/audit/testnet.mjs';
import { beaconBuild } from '../room/beacon/definition.mjs';
import { exact, isHash, token } from '../offline-dispatch.mjs';

const { Address, Asset, Keypair, Networks, Operation, StrKey, Transaction, xdr } =
  createRequire(new URL('../../tools/stellar/package.json', import.meta.url))('@stellar/stellar-sdk');
const phases = ['reviewed', 'activated', 'rolledBack'];
const members = ['a', 'b', 'pinned', 'late'];
const roleNames = ['deployer', 'issuer', 'reviewer', 'operator', 'creatorA', 'creatorB', 'player'];
const { scvSymbol: symbol, scvU32: u32, scvBool: bool, scvVoid: voidValue, scvVec: vector } = xdr.ScVal;
const bytes = hex => xdr.ScVal.scvBytes(Buffer.from(hex, 'hex'));
const addr = value => Address.fromString(value).toScVal();
const b64 = value => value.toXDR('base64');
const hex = value => value.toXDR('hex');
const struct = fields => xdr.ScVal.scvMap(Object.keys(fields).sort().map(name => new xdr.ScMapEntry({ key: symbol(name), val: fields[name] })));
const decimal = value => typeof value === 'string' && /^(0|[1-9]\d{0,11})$/u.test(value);
const isAccount = value => typeof value === 'string' && StrKey.isValidEd25519PublicKey(value);
const isContract = value => typeof value === 'string' && StrKey.isValidContract(value);
const same = (a, b) => a != null && b != null && b64(a) === b64(b);
const number = value => Number.isInteger(value) && value > 0 && value <= 0x7fff_ffff;
const distinct = values => new Set(values).size === values.length;
function check(condition, reason) {
  if (!condition) throw Object.assign(new Error(`Shared fleet: ${reason}`), { code: 'conflict' });
}
function held(condition, reason) {
  if (!condition) throw Object.assign(new Error(`Shared fleet: ${reason}`), { code: 'held' });
}
function decode(type, wire, limit = 2 ** 20) {
  check(typeof wire === 'string' && wire.length > 0 && wire.length <= limit, 'missing or oversized XDR');
  const value = type.fromXDR(wire, 'base64');
  check(b64(value) === wire, 'noncanonical XDR');
  return value;
}

function controlPlan(review) {
  const controls = review.sharedFleet.controls;
  if (!controls || !review.sharedFleet.controlsDigest) return null;
  const { verifier, payments, room } = controls;
  check(pin(controls) === review.sharedFleet.controlsDigest && exact(controls, ['verifier', 'payments', 'room']) &&
    exact(verifier, ['contract', 'wasmHash', 'instanceHash', 'context', 'meetingHash', 'signals', 'proof']) &&
    isContract(verifier.contract) && [verifier.wasmHash, verifier.instanceHash, verifier.context, verifier.meetingHash].every(isHash) &&
    exact(payments, ['payer', 'author', 'artist']) && Object.values(payments).every(isAccount) &&
    distinct([...Object.values(review.roles), ...Object.values(payments)]) &&
    exact(room, ['projectId', 'buildId', 'roomId', 'buildHash']) && room.projectId === beaconBuild.projectId &&
    room.buildId === beaconBuild.buildId && token(room.roomId) && isHash(room.buildHash), 'invalid reviewed verifier, payment accounts or Beacon build');
  const plan = review.sharedFleet.plan;
  check(![plan.factory.id, plan.review.probe, ...members.map(member => plan.issuers[member].id)].includes(verifier.contract),
    'verifier must be outside the badge fleet');
  const signals = decode(xdr.ScVal, verifier.signals, 4096);
  const proof = decode(xdr.ScVal, verifier.proof, 4096);
  check(signals.type === 'scvVec' && signals.value.length === 10 &&
    signals.value.every(value => value.type === 'scvBytes' && value.value.value.length === 32) &&
    proof.type === 'scvMap' && proof.value?.length === 3 &&
    proof.value.every(({ key, val }, index) => same(key, symbol(['a', 'b', 'c'][index])) &&
      val.type === 'scvBytes' && val.value.value.length === [64, 128, 64][index]), 'wrong verdict verify arguments');
  const context = Buffer.from(verifier.context, 'hex');
  const halves = [Buffer.alloc(32), Buffer.alloc(32)];
  context.copy(halves[0], 16, 0, 16);
  context.copy(halves[1], 16, 16, 32);
  check(signals.value.slice(0, 2).every((value, i) => Buffer.from(value.value.value).equals(halves[i])),
    'verifier signals do not bind the reviewed meeting');
  const outcome = Buffer.from(signals.value[9].value.value);
  outcome[31] ^= 1;
  const changed = vector([...signals.value.slice(0, 9), xdr.ScVal.scvBytes(outcome)]);
  const dataKey = key => b64(xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
    contract: Address.fromString(verifier.contract).toScAddress(), key, durability: xdr.ContractDataDurability.persistent,
  })));
  const controlKeys = [
    dataKey(xdr.ScVal.scvLedgerKeyContractInstance()),
    b64(xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: verifier.wasmHash }))),
    dataKey(vector([symbol('Meeting'), bytes(verifier.context)])),
    ...Object.values(payments).map(account => b64(xdr.LedgerKey.account(new xdr.LedgerKeyAccount({
      accountId: Address.fromString(account).toScAddress().value,
    })))),
  ];
  return { ...controls, controlKeys, signals, changed, proof };
}

function predicted(owner, salt) {
  const contractIdPreimage = xdr.ContractIdPreimage.contractIdPreimageFromAddress(new xdr.ContractIdPreimageFromAddress({
    address: Address.fromString(owner).toScAddress(), salt: Buffer.from(salt, 'hex'),
  }));
  const preimage = xdr.HashIdPreimage.envelopeTypeContractId(new xdr.HashIdPreimageContractId({
    networkId: digest(Networks.TESTNET), contractIdPreimage,
  }));
  return StrKey.encodeContract(Buffer.from(digest(preimage.toXDR()), 'hex'));
}
const deployAddress = (factory, ...fields) => predicted(factory, digest(vector(fields).toXDR()));
const controller = roles => struct({ issuer: addr(roles.issuer), operator: addr(roles.operator), reviewer: addr(roles.reviewer) });
const release = (hash, version) => struct({ hash: bytes(hash), version: u32(version) });
const presentation = version => struct({ schema: u32(1), version: u32(version), finish: symbol(version === 1 ? 'classic' : 'foil') });

/** Exact public calls and expected results; bounds and obligations still come from the reviewed envelope. */
export function fleetSteps(review) {
  const { plan, factorySalt, issuerSalts } = review.sharedFleet;
  const { roles } = review;
  const keys = fleetTestnetKeys(plan);
  const { factory, baselineHash, candidateHash, releaseId, baseEpoch, issuers, inventory } = plan;
  const target = factory.id;
  check(review.contract === target && review.wasmHash === factory.wasmHash && isHash(factorySalt) &&
    exact(roles, roleNames) && roleNames.every(role => isAccount(roles[role])) && distinct(Object.values(roles)) &&
    target === predicted(roles.deployer, factorySalt) && !plan.cuts && baseEpoch === 0 && releaseId === 1 &&
    plan.review.probe === deployAddress(target, symbol('probe'), u32(releaseId)), 'wrong fresh factory, roles, epoch, counter or probe');
  check(issuers.a.creator === roles.creatorA && issuers.b.creator === roles.creatorB && inventory.player === roles.player &&
    exact(issuerSalts, members) && members.every(member => isHash(issuerSalts[member]) && issuers[member].id ===
      deployAddress(target, symbol('issuer'), bytes(issuers[member].project), bytes(issuerSalts[member]))),
  'wrong issuer project, salt, creator or player');
  const controls = controlPlan(review);
  const steps = [];
  const add = (id, kind, signer, recipient, args, result, sourceAuth = false, outcome = 'applied') => steps.push({ id,
    action: { kind, signer, feePayer: signer, recipient, asset: 'XLM', amount: '0', intent: { ...args, sourceAuth, outcome } },
    outcome, result, sourceAuth });
  for (const [name, wasmHash] of Object.entries({ factory: factory.wasmHash, classic: baselineHash, foil: candidateHash }))
    add(`upload-${name}`, 'fleet-upload', roles.deployer, target, { wasmHash }, bytes(wasmHash));
  add('deploy-factory', 'fleet-deploy', roles.deployer, target, { wasmHash: factory.wasmHash, salt: factorySalt,
    constructorArgs: [controller(roles), bytes(baselineHash)].map(b64) }, addr(target), true);
  const call = (id, signer, contract, method, args, { result = voidValue(), sourceAuth = true, coauthorizers = [], outcome } = {}) =>
    add(id, 'fleet-invoke', signer, contract, { method, args: args.map(b64), coauthorizers }, result, sourceAuth, outcome);
  const invoke = (id, actor, method, args, options) => call(id, roles[actor], target, method, args, options);
  for (const member of ['a', 'b'])
    invoke(`register-${member}`, 'issuer', 'register_project', [bytes(issuers[member].project), addr(issuers[member].creator)]);
  const create = (member, epoch) => {
    const issuer = issuers[member];
    const args = [bytes(issuer.project), bytes(issuerSalts[member])];
    if (member !== 'pinned') args.push(u32(epoch));
    call(`create-${member}`, issuer.creator, target, member === 'pinned' ? 'create_pinned' : 'create_enrolled', args,
      { result: addr(issuer.id) });
  };
  const badge = (id, member, actor, method, args, options) => call(id, actor, issuers[member].id, method, args, options);
  const checkVerifier = phase => {
    if (!controls) return;
    for (const [caseId, signals, accepted] of [['prior', controls.signals, true], ['altered', controls.changed, false]])
      call(`verify-${phase}-${caseId}`, roles.operator, controls.verifier.contract, 'verify', [signals, controls.proof],
        { result: bool(accepted), sourceAuth: false });
  };
  const show = (phase, member, version) => badge(`show-${phase}-${member}`, member, roles.operator, 'presentation', [],
    { result: presentation(version), sourceAuth: false });
  const award = (phase, member, name) => badge(`award-${phase}-${member}`, member, issuers[member].creator, 'award',
    [addr(inventory.player), symbol(name)]);
  const equip = (phase, member, name) => badge(`equip-${phase}-${member}`, member, roles.player, 'equip',
    [addr(inventory.player), symbol(name)]);
  for (const member of ['a', 'b', 'pinned']) {
    create(member, 0);
    show('classic', member, 1);
    award('classic', member, inventory.prior);
    equip('classic', member, inventory.prior);
  }
  award('other', 'b', inventory.other);
  const id = u32(releaseId), foil = bytes(candidateHash);
  invoke('propose', 'issuer', 'propose', [u32(baseEpoch), release(candidateHash, 2), u32(plan.review.expiresAt)], { result: id });
  invoke('rehearse-forward', 'operator', 'rehearse_forward', [id]);
  invoke('rehearse-backward', 'operator', 'rehearse_backward', [id]);
  invoke('review', 'reviewer', 'review', [id, foil]);
  checkVerifier('reviewed');
  invoke('denied-activate', 'creatorA', 'activate', [id, foil], { sourceAuth: false, outcome: 'failed' });
  invoke('activate', 'operator', 'activate', [id, foil]);
  create('late', 1);
  for (const member of members) {
    show('active', member, member === 'pinned' ? 1 : 2);
    if (member === 'pinned') continue;
    award('active', member, inventory.next);
    equip('active', member, inventory.next);
  }
  checkVerifier('activated');
  invoke('rollback', 'operator', 'rollback', [id, foil], { coauthorizers: [roles.issuer] });
  for (const member of members) {
    show('restored', member, 1);
    if (member === 'pinned') continue;
    if (member !== 'late') equip('restored-prior', member, inventory.prior);
    equip('restored-next', member, inventory.next);
  }
  checkVerifier('rolledBack');
  return { keys, controlKeys: controls?.controlKeys ?? [], steps };
}

function prepareFleet(review) {
  check(review?.exercise === 'shared-fleet' && review.operator === 'Shipyard' && /^[a-f0-9]{40}$/u.test(review.revision) &&
    review.network === Networks.TESTNET && review.protocol === 30 && review.rpc === 'https://soroban-testnet.stellar.org' &&
    decimal(review.resetAnchor?.ledger) && number(Number(review.resetAnchor.ledger)) && isHash(review.resetAnchor.ledgerHash),
  'wrong exercise, network, protocol, revision or reset anchor');
  const intents = review.actions;
  const blockers = [];
  if (!review.sharedFleet?.plan || !review.roles || !review.sharedFleet.factorySalt || !review.sharedFleet.issuerSalts)
    return { intents, blockers: ['reviewed fleet artifact, deployment and identity pins required'] };
  const { keys, controlKeys, steps } = fleetSteps(review);
  if (!Array.isArray(intents) || !intents.length) blockers.push('ordered fleet actions and bounds required');
  if (!review.limits) blockers.push('approved fleet fee ceiling required');
  if (!controlKeys.length) blockers.push('approved unchanged rules, payment and verifier controls required');
  if (blockers.length) return { intents, blockers, keys, controlKeys };
  check(intents.length === steps.length && distinct(intents.map(action => action.obligation)), 'missing, extra or duplicate fleet action');
  const bounds = ['minLedger', 'maxLedger', 'minTime', 'maxTime', 'maxInclusionFee', 'maxResourceFee'];
  for (const [index, step] of steps.entries()) {
    const { obligation, minLedger, maxLedger, minTime, maxTime, maxInclusionFee, maxResourceFee, ...intent } = intents[index];
    check(token(obligation) && bounds.every(field => decimal(intents[index][field])) && isDeepStrictEqual(intent, step.action) &&
      Number(minLedger) >= Number(review.resetAnchor.ledger) && number(Number(maxLedger)) &&
      BigInt(maxLedger) > BigInt(minLedger) && BigInt(maxLedger) - BigInt(minLedger) <= 720n &&
      BigInt(maxTime) > BigInt(minTime) && BigInt(maxTime) - BigInt(minTime) <= 3600n &&
      BigInt(maxInclusionFee) >= 100n && BigInt(maxResourceFee) > 0n &&
      BigInt(maxInclusionFee) + BigInt(maxResourceFee) <= 0xffff_ffffn, `wrong call, authorization or limits for ${step.id}`);
  }
  const activateAt = steps.findIndex(({ id }) => id === 'activate');
  const rollbackAt = steps.findIndex(({ id }) => id === 'rollback');
  const activation = intents[activateAt], rollback = intents[rollbackAt];
  check(Number(activation.maxLedger) < review.sharedFleet.plan.review.expiresAt &&
    Number(rollback.minLedger) <= Number(activation.maxLedger) && Number(rollback.minTime) <= Number(activation.maxTime) &&
    Number(rollback.maxLedger) > Number(activation.maxLedger) && Number(rollback.maxTime) > Number(activation.maxTime),
  'activation is not bounded by proposal expiry and a compatible rollback window');
  const { limits } = review;
  const fees = intents.reduce((total, action) => total + BigInt(action.maxInclusionFee) + BigInt(action.maxResourceFee), 0n);
  check(limits.runs === 1 && limits.usdMicros === '0' && exact(limits.assets, ['XLM']) && limits.assets.XLM === '0' &&
    decimal(limits.fees) && fees <= BigInt(limits.fees), 'reviewed cumulative fee or asset exposure exceeded');
  return { intents, blockers, keys, controlKeys, steps };
}

export function prepare(review) {
  const { steps, ...prepared } = prepareFleet(review);
  return prepared;
}

function reply(raw, label) {
  held(raw != null, `${label} missing`);
  check(raw.jsonrpc === '2.0' && (typeof raw.id === 'string' || Number.isSafeInteger(raw.id)), `${label} is not an RPC reply`);
  held(!Object.hasOwn(raw, 'error'), `${label} unavailable`);
  check(raw.result && typeof raw.result === 'object' && !Array.isArray(raw.result), `invalid ${label} result`);
  return raw.result;
}
function headers(review, archive) {
  check(reply(archive.network, 'getNetwork').passphrase === Networks.TESTNET, 'RPC network differs');
  held(Array.isArray(archive.ledgers) && archive.ledgers.length > 0, 'ledger headers missing');
  check(archive.ledgers.length <= 722, 'oversized ledger history');
  const byLedger = new Map();
  let previous;
  for (const envelope of archive.ledgers) {
    const page = reply(envelope, 'getLedgers');
    const row = page.ledgers?.[0];
    held(row, 'ledger header unavailable');
    const { header, hash } = decode(xdr.LedgerHeaderHistoryEntry, row.headerXdr, 32768);
    const closeTime = header.scpValue.closeTime;
    check(page.ledgers.length === 1 && number(row.sequence) && page.cursor === String(row.sequence) &&
      page.oldestLedger <= row.sequence && page.latestLedger >= row.sequence && row.sequence === header.ledgerSeq &&
      row.ledgerCloseTime === String(closeTime) && closeTime > 0n && header.ledgerVersion === review.protocol &&
      row.hash === hex(hash) && digest(header.toXDR()) === row.hash, 'ledger reply differs from its header');
    if (!previous) check(row.sequence === Number(review.resetAnchor.ledger) && row.hash === review.resetAnchor.ledgerHash,
      'ledger history does not start at the approved reset anchor');
    else {
      const firstRunHeader = byLedger.size === 1 && row.sequence <= Number(review.actions[0].minLedger);
      check(row.sequence > previous.sequence && closeTime >= previous.closeTime && (row.sequence === previous.sequence + 1
        ? hex(header.previousLedgerHash) === previous.hash : firstRunHeader), 'disconnected or unordered run ledger headers');
    }
    previous = { sequence: row.sequence, hash: row.hash, closeTime, header: b64(header) };
    byLedger.set(row.sequence, previous);
  }
  return byLedger;
}

function expectedHost(step, host) {
  const { kind, signer, recipient, intent } = step.action;
  if (kind === 'fleet-upload') {
    check(host.type === 'hostFunctionTypeUploadContractWasm' && digest(host.value) === intent.wasmHash, 'wrong upload executable');
    return null;
  }
  if (kind === 'fleet-deploy') {
    const expected = Operation.createCustomContract({ address: Address.fromString(signer),
      salt: Buffer.from(intent.salt, 'hex'), wasmHash: Buffer.from(intent.wasmHash, 'hex'),
      constructorArgs: intent.constructorArgs.map(wire => decode(xdr.ScVal, wire)),
    }).body.value.hostFunction;
    check(same(host, expected), 'wrong factory deployment or constructor');
    return xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeCreateContractV2HostFn(host.value);
  }
  const call = host.value;
  check(host.type === 'hostFunctionTypeInvokeContract' && same(call.contractAddress, Address.fromString(recipient).toScAddress()) &&
    call.functionName.toString() === intent.method && isDeepStrictEqual(call.args.map(b64), intent.args), 'wrong invoked function, target or arguments');
  return xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(call);
}

function verifyAuth(auth, fn, step, ledger, maxLedger) {
  const expected = new Set([...(step.sourceAuth ? ['source'] : []), ...(step.action.intent.coauthorizers ?? [])]);
  check(auth.length === expected.size, 'wrong authorization count');
  for (const entry of auth) {
    const { credentials, rootInvocation } = entry;
    check(same(rootInvocation.function, fn) && rootInvocation.subInvocations.length === 0, 'wrong authorization root or subtree');
    if (credentials.type === 'sorobanCredentialsSourceAccount') check(expected.delete('source'), 'unexpected source authorization');
    else {
      const { address, signatureExpirationLedger, signature } = credentials.value;
      check(credentials.type === 'sorobanCredentialsAddress' && expected.delete(Address.fromScAddress(address).toString()) &&
        ledger <= signatureExpirationLedger && signatureExpirationLedger <= maxLedger && signature.type !== 'scvVoid',
      'wrong, expired or overbroad coauthorization');
    }
  }
}

const ledgerKeyForAccount = account => b64(xdr.LedgerKey.account(new xdr.LedgerKeyAccount(account)));

function ledgerKey(data) {
  if (data?.type === 'contractData') return b64(xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData(data.value)));
  if (data?.type === 'contractCode') return b64(xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode(data.value)));
  return null;
}

function readTransaction(review, action, step, record, ledgers) {
  check(record?.obligation === action.obligation && isHash(record.hash), 'unapproved transaction identity');
  const tx = reply(record.raw?.transaction, 'getTransaction');
  held(tx.status !== 'NOT_FOUND', 'original transaction unavailable');
  const anchor = ledgers.get(tx.ledger);
  held(anchor, 'transaction ledger header unavailable');
  const applied = step.outcome === 'applied';
  check(tx.txHash === record.hash && tx.feeBump === false && tx.status === (applied ? 'SUCCESS' : 'FAILED') &&
    tx.oldestLedger <= tx.ledger && tx.latestLedger >= tx.ledger && number(tx.applicationOrder) && tx.applicationOrder < 0xfffff &&
    Number(action.minLedger) <= tx.ledger && tx.ledger <= Number(action.maxLedger) &&
    BigInt(action.minTime) <= anchor.closeTime && anchor.closeTime <= BigInt(action.maxTime), `${step.id} status, coordinates or inclusion bounds differ`);
  const envelope = decode(xdr.TransactionEnvelope, tx.envelopeXdr);
  check(envelope.type === 'envelopeTypeTx', 'wrong transaction envelope');
  const { tx: body, signatures } = envelope.value;
  const reconstructed = new Transaction(envelope, review.network);
  const hash = reconstructed.hash();
  const signer = Keypair.fromPublicKey(action.signer);
  check(Buffer.from(hash).toString('hex') === record.hash && reconstructed.source === action.signer &&
    signatures.length === 1 && hex(signatures[0].hint) === Buffer.from(signer.signatureHint()).toString('hex') &&
    signer.verify(hash, signatures[0].signature), 'transaction hash, source or signature differs');
  const conditions = body.cond.value;
  const { timeBounds, ledgerBounds } = conditions;
  const resources = body.ext.value.resourceFee;
  check(body.cond.type === 'precondV2' && ledgerBounds && timeBounds && !conditions.minSeqNum &&
    conditions.minSeqAge === 0n && conditions.minSeqLedgerGap === 0 && conditions.extraSigners.length === 0 &&
    ledgerBounds.minLedger >= Number(action.minLedger) && ledgerBounds.minLedger <= tx.ledger &&
    ledgerBounds.maxLedger > tx.ledger && ledgerBounds.maxLedger <= Number(action.maxLedger) &&
    timeBounds.minTime >= BigInt(action.minTime) && timeBounds.minTime <= anchor.closeTime &&
    timeBounds.maxTime >= anchor.closeTime && timeBounds.maxTime <= BigInt(action.maxTime) && body.ext.type === 'sorobanData' &&
    resources > 0n && resources <= BigInt(action.maxResourceFee) && BigInt(body.fee) - resources >= 100n &&
    BigInt(body.fee) - resources <= BigInt(action.maxInclusionFee), 'wrong transaction bounds or fee');
  const [operation] = body.operations;
  check(body.memo.type === 'memoNone' && body.operations.length === 1 && !operation.sourceAccount &&
    operation.body.type === 'invokeHostFunction', 'unexpected operation or source override');
  const { hostFunction, auth } = operation.body.value;
  verifyAuth(auth, expectedHost(step, hostFunction), step, tx.ledger, Number(action.maxLedger));
  const { feeCharged, result } = decode(xdr.TransactionResult, tx.resultXdr);
  const meta = decode(xdr.TransactionMeta, tx.resultMetaXdr);
  check(feeCharged > 0n && feeCharged <= BigInt(body.fee) && meta.type === 'v4', 'wrong charged fee or metadata version');
  const { operations, sorobanMeta } = meta.value;
  const operationResult = result.value?.[0]?.value;
  const hostResult = operationResult?.value;
  check((applied ? result.type === 'txSuccess' : result.type === 'txFailed') && result.value.length === 1 &&
    result.value[0].type === 'opInner' && operationResult.type === 'invokeHostFunction', 'result does not describe the reviewed host operation');
  const changes = new Map();
  const events = [];
  if (applied) {
    const rv = sorobanMeta?.returnValue;
    check(hostResult.type === 'invokeHostFunctionSuccess' && operations.length === 1 && same(rv, step.result) &&
      digest(new xdr.InvokeHostFunctionSuccessPreImage({ returnValue: rv, events: operations[0].events }).toXDR()) === hex(hostResult.value),
    'returned presentation, value or event commitment differs');
    const fleet = review.sharedFleet.plan;
    const contracts = new Set([fleet.factory.id, fleet.review.probe, ...Object.values(fleet.issuers).map(issuer => issuer.id)]);
    for (const change of operations[0].changes) {
      const { type, value } = change;
      if (type === 'ledgerEntryState') continue;
      const data = value?.data;
      check(['ledgerEntryCreated', 'ledgerEntryUpdated'].includes(type) && value.lastModifiedLedgerSeq === tx.ledger &&
        (data.type === 'ttl' || (data.type === 'contractCode' && step.action.kind === 'fleet-upload' &&
          hex(data.value.hash) === step.action.intent.wasmHash && digest(data.value.code) === step.action.intent.wasmHash) ||
          (data.type === 'contractData' && contracts.has(Address.fromScAddress(data.value.contract).toString()))), 'unexpected operation state effect');
      if (data.type !== 'ttl') changes.set(ledgerKey(data), b64(data));
    }
    for (const [index, event] of operations[0].events.entries()) {
      if (event.type !== xdr.ContractEventType.contract) continue;
      const rollingBack = step.id === 'rollback';
      const epoch = rollingBack ? 2 : 1;
      const data = event.body.value;
      const expected = struct({ active: struct({
        epoch: u32(epoch), release: release(rollingBack ? fleet.baselineHash : fleet.candidateHash, rollingBack ? 1 : 2),
      }) });
      check((step.id === 'activate' || rollingBack) && event.contractId &&
        hex(event.contractId) === Buffer.from(StrKey.decodeContract(fleet.factory.id)).toString('hex') &&
        isDeepStrictEqual(data.topics.map(b64), [symbol('tag_updated'), u32(fleet.releaseId), bool(rollingBack)].map(b64)) &&
        same(data.data, expected), 'unexpected or mismatched release event');
      events.push(index);
    }
    check(events.length === (['activate', 'rollback'].includes(step.id) ? 1 : 0), 'missing or duplicate release event');
    if (step.id.startsWith('verify-') || step.id.startsWith('show-')) check(!changes.size, 'read-only function changed application state');
  } else {
    check(hostResult.type === 'invokeHostFunctionTrapped' && operations.every(op => !op.changes.length && !op.events.length),
      'denied operation was not a no-effect host trap');
    const diagnostics = meta.value.diagnosticEvents;
    held(diagnostics.length > 0, 'reason for failed activation unavailable');
    check(diagnostics.some(({ inSuccessfulContractCall, event }) => {
      const [name, error] = event.body.value.topics;
      return !inSuccessfulContractCall && same(name, symbol('error')) && error?.type === 'scvError' && error.value.type === 'sceAuth';
    }), 'failed activation was not an authorization refusal');
  }
  return { id: step.id, obligation: record.obligation, hash: record.hash, status: step.outcome,
    ledger: tx.ledger, ledgerHash: anchor.hash, order: tx.applicationOrder, fees: String(feeCharged), events,
    payload: pin([tx.envelopeXdr, tx.resultXdr, tx.resultMetaXdr]), changes };
}

function ordered(review, records, steps, byLedger) {
  check(Array.isArray(records) && records.length <= steps.length, 'unexpected additional transaction');
  const out = [];
  for (const [i, record] of records.entries()) {
    const previous = out.at(-1);
    const tx = readTransaction(review, review.actions[i], steps[i], record, byLedger);
    check(!previous || tx.ledger > previous.ledger || (tx.ledger === previous.ledger && tx.order > previous.order),
      'duplicate or out-of-order fleet transaction');
    out.push(tx);
  }
  check(distinct(out.map(({ hash }) => hash)), 'repeated transaction hash');
  return out;
}

/** Normalize original records for independent readback; an observed status is not an inclusion verdict. */
export function observe(review, records) {
  const { blockers, steps } = prepareFleet(review);
  if (blockers.length) return { records: [], missing: blockers };
  check(Array.isArray(records) && records.length <= review.actions.length, 'unexpected observation list');
  const missing = [], found = [];
  for (const [i, action] of review.actions.entries()) {
    const record = records[i];
    if (!record?.raw?.transaction) { missing.push(action.obligation); continue; }
    check(record.obligation === action.obligation && isHash(record.hash), 'observation does not identify the exact obligation');
    let tx;
    try { tx = reply(record.raw.transaction, 'getTransaction'); }
    catch (error) {
      if (error.code !== 'held') throw error;
      missing.push(action.obligation);
      continue;
    }
    if (tx.status === 'NOT_FOUND') { missing.push(action.obligation); continue; }
    const status = tx.status === 'SUCCESS' ? 'applied' : tx.status === 'FAILED' ? 'failed' : null;
    check(tx.txHash === record.hash && number(tx.ledger) && number(tx.applicationOrder) &&
      status === steps[i].outcome, 'observation status or coordinates differ');
    found.push({ obligation: record.obligation, hash: record.hash, status, ledger: tx.ledger, order: tx.applicationOrder,
      raw: { transaction: record.raw.transaction } });
  }
  return { records: found, missing };
}

function captureCut(review, phase, keys, byLedger, capture, transactions) {
  const ledger = capture?.snapshot?.latestLedger;
  held(capture, `${phase} cut missing`);
  const anchor = byLedger.get(ledger);
  held(anchor, `${phase} cut header unavailable`);
  check(capture.ledger.id === anchor.hash && capture.ledger.sequence === ledger && capture.ledger.headerXdr === anchor.header &&
    capture.network.passphrase === review.network && isDeepStrictEqual(capture.request.keys, keys), 'cut differs from the independent header or request');
  const changes = new Map();
  for (const tx of transactions) {
    if (tx.ledger > ledger) break;
    for (const [key, data] of tx.changes) changes.set(key, { data, ledger: tx.ledger });
  }
  const seen = new Set();
  for (const entry of capture.snapshot.entries) {
    const key = decode(xdr.LedgerKey, entry.key);
    if (key.type === 'contractCode') continue;
    const actual = changes.get(entry.key);
    check(actual?.data === entry.xdr && actual.ledger === entry.lastModifiedLedgerSeq, 'cut entry does not match the last reviewed write');
    seen.add(entry.key);
  }
  for (const key of keys) {
    if (changes.has(key) && decode(xdr.LedgerKey, key).type !== 'contractCode')
      check(seen.has(key), 'cut omits an entry written by a reviewed transaction');
  }
  return { sequence: ledger, hash: anchor.hash };
}

function reviewedCut(review, keys, byLedger, before, after, txs) {
  const plan = review.sharedFleet.plan;
  const reviewed = captureCut(review, 'before denied attempt', keys, byLedger, before, txs);
  const afterDenied = captureCut(review, 'after denied attempt', keys, byLedger, after, txs);
  const reviewTx = txs.find(tx => tx.id === 'review');
  const denied = txs.find(tx => tx.id === 'denied-activate');
  held(reviewTx && denied, 'review or denied attempt unavailable');
  const byKey = cut => new Map(cut.snapshot.entries.map(entry => [entry.key, entry]));
  check(reviewTx.ledger <= reviewed.sequence && reviewed.sequence < denied.ledger && denied.ledger <= afterDenied.sequence &&
    isDeepStrictEqual(byKey(before), byKey(after)), 'unauthorized activation changed fleet state or lacks separate before/after cuts');
  for (const [cut, serialized] of [[reviewed, before], [afterDenied, after]])
    observeFleetTestnetCut({ ...plan, cuts: { reviewed: cut } }, 'reviewed', JSON.stringify(serialized));
  return afterDenied;
}

function unchangedControls(review, archive, cuts, transactions) {
  const plan = controlPlan(review);
  const byId = new Map(transactions.map(tx => [tx.id, tx]));
  held(archive.controls?.ledger && archive.controls.room, 'independent ledger and Beacon room controls missing');
  const { verifier, payments, controlKeys, room } = plan;
  const balanceCuts = phases.map(phase => {
    const capture = archive.controls.ledger[phase];
    held(capture, `${phase} control snapshot missing`);
    const snapshot = reply(capture.reply, 'control getLedgerEntries');
    check(isDeepStrictEqual(capture.keys, controlKeys) && snapshot.latestLedger === cuts[phase].sequence &&
      Array.isArray(snapshot.entries) && snapshot.entries.length === controlKeys.length, 'incorrect control keys or snapshot ledger');
    const rows = new Map(snapshot.entries.map(row => [row.key, row]));
    const values = controlKeys.map(key => {
      const row = rows.get(key);
      check(row && number(row.lastModifiedLedgerSeq) && row.lastModifiedLedgerSeq <= snapshot.latestLedger, 'missing or stale control entry');
      const data = decode(xdr.LedgerEntryData, row.xdr);
      let actual = ledgerKey(data);
      if (data.type === 'account') actual = ledgerKeyForAccount(data.value);
      else check(row.liveUntilLedgerSeq >= snapshot.latestLedger, 'archived control entry');
      check(actual === key, 'control row does not match its requested ledger key');
      return data.value;
    });
    const [instance, code, meeting, ...accounts] = values;
    check(hex(code.hash) === verifier.wasmHash && digest(code.code) === verifier.wasmHash &&
      instance.val.type === 'scvContractInstance' && instance.val.value.executable.type === 'contractExecutableWasm' &&
      hex(instance.val.value.executable.value) === verifier.wasmHash && digest(instance.val.toXDR()) === verifier.instanceHash &&
      digest(meeting.val.toXDR()) === verifier.meetingHash && meeting.val.type === 'scvVec' &&
      same(meeting.val.value?.[0], symbol('Sealed')) &&
      same(meeting.val.value?.[1], vector([2, 3, 4, 6, 7, 8].map(i => plan.signals.value[i]))),
    'verifier executable, configuration or sealed meeting changed');
    const configuration = instance.val.value.storage.find(({ key }) => same(key, symbol('config')))?.val;
    const field = name => configuration?.value?.find(({ key }) => same(key, symbol(name)))?.val;
    check(same(field('author'), addr(payments.author)) && same(field('artist'), addr(payments.artist)) &&
      same(field('xlm_sac'), addr(Asset.native().contractId(Networks.TESTNET))), 'verifier does not bind native XLM and the reviewed recipients');
    return accounts.map((account, i) => ({ balance: String(account.balance), modified: rows.get(controlKeys[i + 3]).lastModifiedLedgerSeq }));
  });
  check(balanceCuts.every(balances => isDeepStrictEqual(balances, balanceCuts[0])), 'payout control balances changed');
  const { buildHash, ...roomScope } = room;
  const trace = archive.controls.room;
  check(trace.buildHash === buildHash && isDeepStrictEqual(trace.scope, roomScope) &&
    Array.isArray(trace.turns) && trace.turns.length === 4, 'Beacon observations do not bind one reviewed room and rules build');
  const submissions = new Set();
  for (const [i, turn] of trace.turns.entries()) {
    const num = i + 1;
    const expectedLedger = cuts[phases[Math.min(i, 2)]].sequence;
    const { before, after, proposal, acknowledgement } = turn;
    check(turn.ledger === expectedLedger && token(proposal?.submissionId) && proposal.status === 'proposed' &&
      acknowledgement?.submissionId === proposal.submissionId && acknowledgement.status === 'applied' &&
      !submissions.has(proposal.submissionId) && isDeepStrictEqual(before?.choices, ['push', 'hold']) &&
      before.public.turn === num && before.public.position === 5 - num && before.public.winner === null &&
      after?.public.resolvedTurn === num && after.public.position === 4 - num && after.public.winner === (num === 4 ? 'L' : null) &&
      (i === 0 || isDeepStrictEqual(trace.turns[i - 1].after.public, before.public)), 'Beacon room turn or applied effect differs');
    submissions.add(proposal.submissionId);
  }
  const verifierTransactions = phases.map(phase => {
    const prior = byId.get(`verify-${phase}-prior`), altered = byId.get(`verify-${phase}-altered`);
    const bounds = phase === 'reviewed' ? [byId.get('review').ledger, cuts.reviewed.sequence] :
      phase === 'activated' ? [byId.get('activate').ledger, cuts.activated.sequence] :
      [byId.get('rollback').ledger, Number(review.actions.at(-1).maxLedger)];
    check(prior.ledger >= bounds[0] && altered.ledger <= bounds[1], 'verifier calls fall outside their phase');
    return [prior.hash, altered.hash];
  });
  return { verifierTransactions, roomBuild: buildHash, roomTurnCount: 4, unchangedPaymentBalances: true };
}

/** A release caller must supply the independent readiness decision pin, not a flag from the run directory. */
export function checkActivation(review, evidence, trustedDigest, now) {
  const { blockers, keys, steps } = prepareFleet(review);
  held(!blockers.length, 'review inputs incomplete');
  held(isHash(trustedDigest) && evidence && Number.isSafeInteger(now), 'independent rollback readiness decision missing');
  check(pin(evidence) === trustedDigest && evidence.reviewHash === pin(review), 'readiness decision differs from the independent pin');
  const activationIndex = steps.findIndex(({ id }) => id === 'activate');
  const rollback = review.actions[steps.findIndex(({ id }) => id === 'rollback')];
  check(evidence.rollbackHash === pin(rollback) && evidence.source === 'https://soroban-testnet.stellar.org' &&
    isHash(evidence.grantHash) && isHash(evidence.rollbackReservationHash), 'readiness does not bind the original rollback, grant and reservation');
  held(Number.isSafeInteger(evidence.expiresAt) && now < evidence.expiresAt &&
    BigInt(now) < BigInt(review.actions[activationIndex].maxTime) * 1000n && evidence.expiresAt >= Number(rollback.maxTime) * 1000,
  'approval does not cover the rollback window');
  const byLedger = headers(review, evidence);
  const txs = ordered(review, evidence.actions, steps, byLedger);
  check(txs.length === activationIndex, 'readiness scope must end at the failed activation');
  const cut = reviewedCut(review, keys, byLedger, evidence.beforeDenied, evidence.cuts.reviewed, txs);
  const latest = [...byLedger.values()].at(-1);
  const cutAge = BigInt(now) - latest.closeTime * 1000n;
  const activation = review.actions[activationIndex];
  held(latest.sequence === cut.sequence && cutAge >= 0n && cutAge <= 15000n &&
    cut.sequence + 1 >= Number(activation.minLedger) && cut.sequence + 1 < Number(activation.maxLedger) &&
    cut.sequence + 1 >= Number(rollback.minLedger) && cut.sequence + 2 < Number(rollback.maxLedger) &&
    BigInt(now) >= BigInt(activation.minTime) * 1000n && BigInt(now) >= BigInt(rollback.minTime) * 1000n,
  'reviewed state is stale or activation and rollback are out of range');
  return cut;
}

/** Independently pinned raw RPC readback plus separately reviewed state cuts. No RPC here. */
export function audit(review, observations, independent) {
  const { blockers, keys, steps } = prepareFleet(review);
  const claims = [];
  const missing = reason => ({ verified: false, claims: [...claims, { claim: reason, status: 'missing' }] });
  if (blockers.length || !observations?.records || observations.missing?.length || !independent?.review ||
      !isHash(independent.reviewDigest) || !independent.actions || !independent.cuts) return missing('independent-fleet-evidence');
  const { review: receipt, reviewDigest, ...archive } = independent;
  check(pin(receipt) === reviewDigest && receipt.reviewHash === pin(review) && receipt.archiveDigest === pin(archive) &&
    receipt.source === 'https://soroban-testnet.stellar.org', 'independent archive differs from its approved reference');
  try {
    const byLedger = headers(review, archive);
    const readback = ordered(review, archive.actions, steps, byLedger);
    if (readback.length !== steps.length || observations.records.length !== steps.length) return missing('ordered-fleet-invocations');
    for (const [i, record] of observations.records.entries()) {
      const actual = readTransaction(review, review.actions[i], steps[i], record, byLedger);
      check(isDeepStrictEqual(actual, readback[i]), 'observed and independent transaction evidence differ');
    }
    const byId = new Map(readback.map(tx => [tx.id, tx]));
    const cuts = { reviewed: reviewedCut(review, keys, byLedger, archive.beforeDenied, archive.cuts.reviewed, readback) };
    for (const phase of phases.slice(1)) cuts[phase] = captureCut(review, phase, keys, byLedger, archive.cuts[phase], readback);
    const compared = verifyFleetTestnetState({ ...review.sharedFleet.plan, cuts },
      Object.fromEntries(phases.map(phase => [phase, JSON.stringify(archive.cuts[phase])])));
    const activation = byId.get('activate'), rollback = byId.get('rollback'), late = byId.get('create-late');
    check(cuts.reviewed.sequence < activation.ledger && compared.cuts[1].resolverLedger === activation.ledger &&
      late.ledger <= cuts.activated.sequence && byId.get('equip-active-late').ledger <= cuts.activated.sequence &&
      cuts.activated.sequence < rollback.ledger && compared.cuts[2].resolverLedger === rollback.ledger &&
      rollback.ledger <= cuts.rolledBack.sequence && cuts.rolledBack.sequence < byId.get('show-restored-a').ledger,
    'activation, late enrollment, inventory or rollback does not bracket the pinned cuts');
    const transactions = readback.map(({ changes, ...item }) => item);
    claims.push({ claim: 'ordered-fleet-calls', status: 'matched', actual: transactions },
      { claim: 'unauthorized-activation', status: 'matched', actual: byId.get('denied-activate').hash,
        expected: 'confirmed failed host invocation; no fleet state change; fee may apply' },
      { claim: 'factory-release-and-rollback', status: 'matched', expected: [0, 1, 2],
        actual: compared.cuts, source: reviewDigest });
    held(archive.readiness, 'independent pre-activation rollback readiness unavailable');
    const { evidence, decisionDigest, checkedAt } = archive.readiness;
    const readiness = checkActivation(review, evidence, decisionDigest, checkedAt);
    check(isDeepStrictEqual(readiness, cuts.reviewed) && BigInt(checkedAt) <= byLedger.get(activation.ledger).closeTime * 1000n &&
      evidence.actions.every((record, i) => record.hash === readback[i].hash),
      'rollback readiness is from a different reviewed cut or was checked after activation');
    claims.push({ claim: 'pre-activation-rollback-readiness', status: 'matched', actual: readiness, source: decisionDigest });
    const actual = unchangedControls(review, archive, cuts, readback);
    claims.push({ claim: 'unchanged-rules-payment-and-verifier', status: 'matched',
      expected: 'same payment balances and verifier configuration; original proof accepted, altered outcome rejected; same Beacon rules', actual,
      source: reviewDigest });
    return { verified: true, claims, sources: { reviewDigest, archiveDigest: receipt.archiveDigest } };
  } catch (error) {
    if (error.code === 'held') return missing(error.message);
    throw error;
  }
}
