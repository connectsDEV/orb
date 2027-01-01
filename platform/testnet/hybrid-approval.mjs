import { createPublicKey, verify } from 'node:crypto';
import { createRequire } from 'node:module';
import { isAbsolute } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { digest, pin, readBytes } from './authorization.mjs';
import { predictContract } from './stellar.mjs';
import { exact, intentFor, isDigest, obligationDigest } from '../spending/binding.mjs';
import { canonicalProposal, checkedKey, fingerprint, verifyApproval } from '../spending/hybrid.mjs';
import { preflightTestnetHybridAccount } from '../spending/preflight/testnet.mjs';

const { Address, Asset, Contract, FeeBumpTransaction, Keypair, Networks, Operation, StrKey, buildAuthorizationEntryPreimage,
  nativeToScVal, xdr } = createRequire(new URL('../../tools/stellar/package.json', import.meta.url))('@stellar/stellar-sdk');
// check-local.mjs, #141 correction 4. This does not authorize a deployment.
const candidateHash = 'f051d3b327856925a006b919db7955acd3200499fbae3cbc2d0cc267fc6f0dcf';
const sac = Asset.native().contractId(Networks.TESTNET);
const claimCases = {
  constructor: ['upload', 'deploy'], 'initial permit and spend': ['fund-policy', 'approve-initial', 'spend-initial'],
  'hybrid coapproval': ['without-coapproval', 'budget'], 'new limit enforced': ['approve-raised', 'spend-raised', 'excess'],
  'rotation and retirement': ['without-possession', 'rotate', 'retired-key'],
  'no legacy bypass or recovery/upgrade entry': ['deploy', 'legacy-propose', 'legacy-apply'],
  'separate fee sponsorship': ['spend-initial', 'spend-raised'],
};
const shaBytes = d => Buffer.from(d, 'hex');
const hex = bytes => Buffer.from(bytes).toString('hex');
const b64 = value => value.toXDR('base64');
const same = (a, b) => a && b && b64(a) === b64(b);
const numeric = (v, bits) => typeof v === 'string' && /^(0|[1-9]\d{0,38})$/.test(v) && BigInt(v) < 1n << BigInt(bits);
const nonzero = (v, bits) => numeric(v, bits) && v !== '0';
const token = v => typeof v === 'string' && /^[a-zA-Z0-9_.:-]{1,128}$/.test(v);
const path = v => typeof v === 'string' && isAbsolute(v);
const enc = (type, value) => nativeToScVal(BigInt(value), { type });
const asI128 = v => {
  check(v?.type === 'scvI128', 'expected an exact signed 128-bit value');
  return (v.value.hi << 64n) | v.value.lo;
};
const bytes = v => xdr.ScVal.scvBytes(shaBytes(v));
const addr = v => Address.fromString(v).toScVal();
const sym = xdr.ScVal.scvSymbol;
const vec = (...values) => xdr.ScVal.scvVec(values);
const g = v => typeof v === 'string' && StrKey.isValidEd25519PublicKey(v);
const voidVal = xdr.ScVal.scvVoid();
const map = fields => xdr.ScVal.scvMap(Object.entries(fields).sort(([a], [b]) => a < b ? -1 : 1)
  .map(([key, val]) => new xdr.ScMapEntry({ key: sym(key), val })));
const field = (entries, key) => entries?.find(entry => same(entry.key, key))?.val;

function check(ok, reason) { if (!ok) throw new Error(`Hybrid Testnet: ${reason}`); }

function policyVal(p, scope, state) {
  return map({ administrator: addr(p.administratorAccount), co_approver: addr(p.coApproverAccount), signer: addr(p.policySignerAccount),
    network: bytes(p.networkId), scope: bytes(scope), asset: addr(p.asset), merchant: addr(p.merchant), hybrid_key: bytes(state.active_key),
    total: enc('i128', state.total), daily: enc('i128', state.daily), maximum_total: enc('i128', p.maximumTotal),
    maximum_daily: enc('i128', p.maximumDaily), expires_at: enc('u64', p.expiresAt), expires_ledger: enc('u32', p.expiresLedger) });
}

function proposalVal(p) {
  return map({ network: bytes(p.networkId), account: addr(p.account), scope: bytes(p.scope), policy_digest: bytes(p.policyDigest),
    key_digest: bytes(p.keyDigest), revision: enc('u32', p.revision), expires_at: enc('u64', p.expiresAt), expires_ledger: enc('u32', p.expiresLedger),
    action: p.action.kind === 'budget' ? vec(sym('Budget'), enc('i128', p.action.total), enc('i128', p.action.daily)) :
      vec(sym('Rotate'), bytes(p.action.publicKey)) });
}

function transfer(p, scope, revision, t) {
  const { amount, nonce, obligation, resourceFee, inclusionFee, expiresAt, expiresLedger } = t;
  intentFor(p, scope, { scope, networkId: p.networkId, revision, obligation, nonce, resourceFee, inclusionFee, expiresAt, expiresLedger,
    transactionSource: p.transactionSource, feePayerAccount: p.feePayerAccount,
    invocation: { contract: p.asset, function: 'transfer', from: p.account, to: p.merchant, amount, children: [] } });
  const op = new Contract(p.asset).call('transfer', addr(p.account), addr(p.merchant), enc('i128', amount));
  const inv = root(op.body.value.hostFunction.value);
  const credentials = xdr.SorobanCredentials.sorobanCredentialsAddressV2(new xdr.SorobanAddressCredentials({
    address: Address.fromString(p.account).toScAddress(), nonce: BigInt(nonce), signatureExpirationLedger: expiresLedger,
    signature: enc('u64', nonce),
  }));
  const auth = new xdr.SorobanAuthorizationEntry({ rootInvocation: inv, credentials });
  const payload = digest(buildAuthorizationEntryPreimage(auth, expiresLedger, Networks.TESTNET).toXDR());
  return { op, auth, permit: map({ scope: bytes(scope), obligation: bytes(obligationDigest(p, obligation)), payload: bytes(payload),
    revision: enc('u32', revision), nonce: enc('u64', nonce), amount: enc('i128', amount), expires_at: enc('u64', expiresAt),
    expires_ledger: enc('u32', expiresLedger) }) };
}

function invocation(fn) { return new xdr.SorobanAuthorizedInvocation({ function: fn, subInvocations: [] }); }
const root = args => invocation(xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(args));
const sourceAuth = rootInvocation => new xdr.SorobanAuthorizationEntry({
  rootInvocation, credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
});

function plan(review, describe = false) {
  check(review?.exercise === 'hybrid-approval' && review.operator === 'Shipyard' && /^[a-f0-9]{40}$/.test(review.revision) &&
    review.network === Networks.TESTNET && review.rpc === 'https://soroban-testnet.stellar.org' && review.protocol === 30 &&
    exact(review.resetAnchor, ['ledger', 'ledgerHash']) && nonzero(review.resetAnchor.ledger, 32) && isDigest(review.resetAnchor.ledgerHash) &&
    Array.isArray(review.actions), 'invalid scope');
  const h = review.hybridApproval;
  if (!h) return { blockers: ['independently reviewed locked Wasm, binding JSON, deployment and exact trial inputs required'] };
  check(review.wasmHash === candidateHash && path(review.wasmPath) && path(h.bindingPath) && isDigest(h.bindingReview?.bindingSha256) &&
    isDigest(h.salt) && g(h.deployer) && g(h.funder) && nonzero(h.openingFunding, 63), 'unbound Testnet artifact or deployment');
  let wasm, bindingJson;
  try { wasm = readBytes(review.wasmPath); bindingJson = readBytes(h.bindingPath, 64 * 1024); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return { blockers: ['reviewed Wasm or exact binding bytes unavailable'] }; }
  const binding = preflightTestnetHybridAccount({ review: h.bindingReview, wasm, bindingJson, reviewedTestnetWasmSha256: candidateHash });
  const { scope } = binding;
  const { policy: p, anchor, transfer: initial, budgetChange } = JSON.parse(bindingJson);
  const identities = { deployer: h.deployer, funder: h.funder, administrator: p.administratorAccount,
    coApprover: p.coApproverAccount, policySigner: p.policySignerAccount, transactionSource: p.transactionSource, feePayer: p.feePayerAccount };
  check(isDeepStrictEqual(review.roles, identities) && Object.values(identities).every(g) &&
    new Set([...Object.values(identities), p.merchant]).size === 8 && p.account === review.contract && p.asset === sac &&
    p.account === predictContract(h.deployer, h.salt) && p.projectId === review.projectId &&
    anchor.ledger === Number(review.resetAnchor.ledger), 'constructor roles, native SAC, project, or reset ledger differ');
  const genesis = { total: p.total, daily: p.daily, active_key: p.hybridPublicKey, revision: 1 };
  const proposal = canonicalProposal(p, scope, genesis, anchor, budgetChange);
  const changed = { ...genesis, total: proposal.action.total, daily: proposal.action.daily, revision: 2 };
  const rotation = canonicalProposal(p, scope, changed, anchor, h.rotation);
  check(rotation.action.kind === 'rotate', 'expected a key rotation');
  checkedKey(rotation.action.publicKey);
  const rotated = { ...changed, active_key: rotation.action.publicKey, revision: 3 };
  const retired = canonicalProposal(p, scope, rotated, anchor, h.retiredKeyProbe);
  check(retired.action.kind === 'budget' && (retired.action.total !== changed.total || retired.action.daily !== changed.daily),
    'retired-key probe must try a fresh allowed budget');
  const { raised, excess } = h;
  const used = BigInt(initial.amount) + BigInt(raised.amount);
  check(BigInt(raised.amount) > BigInt(genesis.daily) && used <= BigInt(changed.daily) && used <= BigInt(changed.total) &&
    (used + BigInt(excess.amount) > BigInt(changed.daily) || used + BigInt(excess.amount) > BigInt(changed.total)) &&
    BigInt(excess.amount) <= BigInt(changed.daily) && BigInt(h.openingFunding) >= used + BigInt(excess.amount) &&
    new Set([initial.nonce, raised.nonce, excess.nonce]).size === 3 &&
    new Set([initial.obligation, raised.obligation, excess.obligation]).size === 3, 'trial amounts do not isolate the changed limit');
  const admin = p.administratorAccount;
  const accountCall = (name, args) => new Contract(p.account).call(name, ...args);
  const initialPlan = transfer(p, scope, 1, initial);
  const raisedPlan = transfer(p, scope, 2, raised);
  const excessPlan = transfer(p, scope, 2, excess);
  const permit = q => accountCall('approve', [q.permit]);
  const funding = new Contract(sac).call('transfer', addr(h.funder), addr(p.account), enc('i128', h.openingFunding));
  const legacyChange = map({ network: bytes(p.networkId), account: addr(p.account), scope: bytes(scope), revision: enc('u32', 4),
    total: enc('i128', retired.action.total), daily: enc('i128', retired.action.daily), expires_at: enc('u64', retired.expiresAt) });
  const operation = (kind, signer, op, details = {}) => ({ kind, signer, op, recipient: p.account, amount: '0', ...details });
  const hybrid = (kind, change, state, denial) => operation(kind, admin, undefined, { change, state, denial });
  const spend = (kind, row, rowPlan) => operation(kind, p.transactionSource, rowPlan.op,
    { auth: rowPlan.auth, permit: rowPlan.permit, permitNonce: row.nonce, transfer: row, recipient: p.merchant, amount: row.amount });
  const approve = (kind, row, q, denial) => operation(kind, p.policySignerAccount, permit(q), { approve: row, permit: q.permit, denial });
  const steps = [operation('upload', h.deployer, Operation.uploadContractWasm({ wasm })),
    operation('deploy', h.deployer, Operation.createCustomContract({ address: Address.fromString(h.deployer), wasmHash: shaBytes(candidateHash),
      salt: shaBytes(h.salt), constructorArgs: [policyVal(p, scope, genesis)] }), { state: genesis }),
    operation('fund-policy', h.funder, funding, { amount: h.openingFunding }),
    approve('approve-initial', initial, initialPlan), spend('spend-initial', initial, initialPlan),
    hybrid('without-coapproval', proposal, undefined, 'crypto'), hybrid('budget', proposal, changed),
    approve('approve-raised', raised, raisedPlan), spend('spend-raised', raised, raisedPlan), approve('excess', excess, excessPlan, 10),
    hybrid('without-possession', rotation, undefined, 12), hybrid('rotate', rotation, rotated), hybrid('retired-key', retired, undefined, 'crypto'),
    operation('legacy-propose', admin, accountCall('propose_budget', [legacyChange]), { denial: 12 }),
    operation('legacy-apply', p.coApproverAccount, accountCall('apply_budget', [legacyChange]), { denial: 12 }),
  ];
  const unsigned = steps.map(step => ({
    kind: step.kind, signer: step.signer, feePayer: p.feePayerAccount, recipient: step.recipient, amount: step.amount, asset: 'XLM',
    intent: step.kind === 'upload' ? { wasmHash: candidateHash } : step.change ?
      { proposalSha256: digest(shaBytes(step.change.message)), refusal: step.denial ?? null } :
      { hostFunctionXdr: b64(step.op.body.value.hostFunction), authorizationXdr: step.auth ? b64(step.auth) : null, refusal: step.denial ?? null },
  }));
  if (describe) return { unsigned };
  check(review.actions.length === steps.length && isDigest(review.parameterHash) && pin(review.actions) === review.parameterHash &&
    new Set(review.actions.map(a => a.obligation)).size === steps.length, 'incomplete, duplicate or unpinned exercise actions');
  let fees = 0n, principal = 0n;
  for (const [i, step] of steps.entries()) {
    const a = review.actions[i];
    const linked = step.transfer ?? step.approve;
    check(token(a.obligation) && (!step.transfer || a.obligation === step.transfer.obligation) &&
      Object.entries(unsigned[i]).every(([key, value]) => isDeepStrictEqual(a[key], value)) &&
      nonzero(a.minTime, 48) && nonzero(a.maxTime, 48) &&
      nonzero(a.minLedger, 32) && nonzero(a.maxLedger, 32) && nonzero(a.maxInclusionFee, 32) && nonzero(a.maxResourceFee, 32) &&
      Number(a.minTime) >= anchor.at && Number(a.maxTime) > Number(a.minTime) && Number(a.maxTime) - anchor.at <= 3600 &&
      Number(a.minLedger) >= anchor.ledger && Number(a.maxLedger) > Number(a.minLedger) && Number(a.maxLedger) - anchor.ledger <= 720 &&
      Number(a.maxTime) < (step.change ?? linked ?? p).expiresAt && Number(a.maxLedger) <= (step.change ?? linked ?? p).expiresLedger &&
      BigInt(a.maxResourceFee) <= BigInt(linked?.resourceFee ?? p.perResourceFee) &&
      BigInt(a.maxInclusionFee) <= BigInt(linked?.inclusionFee ?? p.perInclusionFee) &&
      BigInt(a.maxResourceFee) + BigInt(a.maxInclusionFee) <= 0xffffffffn, `action or bounds differ for ${step.kind}`);
    fees += BigInt(a.maxInclusionFee) + BigInt(a.maxResourceFee);
    principal += BigInt(a.amount);
  }
  check(fees <= BigInt(p.totalFees) && numeric(review.limits?.fees, 63) && fees <= BigInt(review.limits.fees) &&
    numeric(review.limits?.assets?.XLM, 63) && principal <= BigInt(review.limits.assets.XLM) && review.limits.usdMicros === '0' &&
    review.limits.runs === 1, 'project exposure exceeds a reviewed limit');
  // W-only signer, acquisition, and journal progression cannot execute a hybrid fee bump or an expected failed action.
  const blockers = ['hybrid-specific signer inspection, fee-bump submission and expected-refusal settlement not enabled'];
  if (!h.authorizationPins) blockers.push('separate real holder/passkey, administrator, limited signer, active/replacement hybrid signer and fee-sponsor evidence required');
  return { blockers, steps, p, scope, h, anchor, genesis, changed, rotated };
}

/** Describe the domain calls for assembly of an unsigned review. No amount, fee or time approval is implied. */
export function describeHybridIntents(review) {
  const { unsigned, blockers } = plan(review, true);
  check(unsigned, blockers?.[0]);
  return unsigned;
}

export function prepare(review) {
  return { intents: review.actions, blockers: plan(review).blockers };
}

function read(Type, value) {
  check(typeof value === 'string' && value.length <= 3 * 1024 * 1024, 'missing or oversized original XDR');
  const decoded = Type.fromXdr(value, 'base64');
  check(b64(decoded) === value, 'noncanonical XDR');
  return decoded;
}

function reply(envelope) {
  check(envelope?.jsonrpc === '2.0' && !envelope.error && envelope.result, 'missing original RPC reply');
  return envelope.result;
}

function header(row) {
  const { hash, header } = read(xdr.LedgerHeaderHistoryEntry, row.headerXdr);
  check(header.ledgerVersion === 30 && header.ledgerSeq === row.sequence && hex(hash.toBytes()) === row.hash &&
    digest(header.toXDR()) === row.hash && String(header.scpValue.closeTime) === row.ledgerCloseTime, 'invalid ledger header');
  return { ledger: row.sequence, ledgerHash: row.hash, seconds: row.ledgerCloseTime, previous: hex(header.previousLedgerHash.toBytes()) };
}

function signature(tx, account) {
  const key = Keypair.fromPublicKey(account);
  const [sig] = tx.signatures;
  return tx.signatures.length === 1 && hex(sig.hint.toBytes()) === hex(key.signatureHint()) && key.verify(tx.hash(), sig.signature);
}

function hybridCall(p, step, args, ledgerState) {
  check(args.length === 3 && same(args[0], proposalVal(step.change)) && args[1].type === 'scvBytes', 'changed hybrid invocation');
  const signature = args[1].value.toBytes();
  check(signature.length === 3309, 'wrong hybrid signature length');
  const proof = { signature: hex(signature) };
  if (step.kind === 'rotate') {
    check(args[2].type === 'scvBytes', 'rotation needs possession');
    const possession = args[2].value.toBytes();
    check(possession.length === 3309, 'wrong possession signature length');
    proof.possession = hex(possession);
  } else check(same(args[2], voidVal), 'unexpected possession bytes');
  if (step.kind === 'without-coapproval') check(signature.every(b => b === 0), 'missing coapproval probe supplied a proof');
  else if (step.kind === 'retired-key') {
    verifyApproval(p.hybridPublicKey, step.change, proof);
    let retiredRejected = false;
    try { verifyApproval(ledgerState.rotated.active_key, step.change, proof); } catch { retiredRejected = true; }
    check(retiredRejected, 'retired-key probe also authorizes against the current key');
  } else if (step.kind === 'without-possession') {
    const key = createPublicKey({ key: shaBytes(ledgerState.changed.active_key), format: 'raw-public', asymmetricKeyType: 'ml-dsa-65' });
    check(verify(null, shaBytes(step.change.message), key, signature), 'missing-possession probe needs current-key approval');
  } else verifyApproval(step.kind === 'rotate' ? ledgerState.changed.active_key : p.hybridPublicKey, step.change, proof);
  return new Contract(p.account).call('apply_hybrid', ...args);
}

const instanceKey = xdr.ScVal.scvLedgerKeyContractInstance();
const nonceKey = n => vec(sym('Nonce'), enc('u64', n));
const balanceKey = id => vec(sym('Balance'), addr(id));
const contractEntry = (d, id, key) => d.type === 'contractData' && d.value.durability.name === 'persistent' &&
  same(d.value.contract, Address.fromString(id).toScAddress()) && same(d.value.key, key);
const classicEntry = (d, id) => d.type === 'account' && StrKey.encodeEd25519PublicKey(d.value.accountId.value.toBytes()) === id;

function delta(changes, select, ledger) {
  const rows = changes.filter(change => change.value?.data && select(change.value.data));
  if (!rows.length) return undefined;
  const after = rows.at(-1);
  check(after.value.lastModifiedLedgerSeq === ledger && ((rows.length === 1 && after.type === 'ledgerEntryCreated') ||
    (rows.length === 2 && rows[0].type === 'ledgerEntryState' && after.type === 'ledgerEntryUpdated')), 'ambiguous ledger state delta');
  return { before: rows.length === 2 ? rows[0].value.data : undefined, after: after.value.data };
}

function balance(changes, id, ledger, expected) {
  const classic = g(id);
  const edit = delta(changes, d => classic ? classicEntry(d, id) : contractEntry(d, sac, balanceKey(id)), ledger);
  function units(d) {
    if (!d) return 0n;
    if (classic) return d.value.balance;
    const data = d.value.val;
    check(data.type === 'scvMap' && data.value.length === 3 &&
      same(field(data.value, sym('authorized')), xdr.ScVal.scvBool(true)) &&
      same(field(data.value, sym('clawback')), xdr.ScVal.scvBool(false)), 'SAC state is not usable native test XLM');
    return asI128(field(data.value, sym('amount')));
  }
  check(edit && units(edit.after) - units(edit.before) === expected, 'SAC balance delta differs from principal');
}

function instanceState(d, candidate) {
  const instance = d?.value.val;
  check(instance?.type === 'scvContractInstance' && instance.value.executable.type === 'contractExecutableWasm' &&
    hex(instance.value.executable.value.toBytes()) === candidateHash, 'wrong policy executable');
  const storage = instance.value.storage;
  const policy = field(storage, vec(sym('Policy')));
  const usage = field(storage, vec(sym('Usage')))?.value;
  check(policy?.type === 'scvMap', 'missing account policy');
  const total = asI128(field(policy.value, sym('total')));
  const daily = asI128(field(policy.value, sym('daily')));
  const activeKey = field(policy.value, sym('hybrid_key'));
  check(activeKey?.type === 'scvBytes', 'missing active hybrid key');
  const active_key = hex(activeKey.value.toBytes());
  check(same(policy, policyVal(candidate.p, candidate.scope, { total, daily, active_key })) &&
    same(field(usage, sym('stopped')), xdr.ScVal.scvBool(false)) &&
    same(field(usage, sym('revoked')), xdr.ScVal.scvBool(false)), 'unexpected policy principals, scope, limits or flags');
  const revision = field(usage, sym('revision'))?.value;
  const spent = asI128(field(usage, sym('spent')));
  return { policy, revision, spent, limits: { total: String(total), daily: String(daily), keyFingerprint: fingerprint(active_key) } };
}

function effects(step, candidate, changes, ledger) {
  const { p } = candidate;
  if (step.kind === 'upload') {
    const row = delta(changes, d => d.type === 'contractCode' && hex(d.value.hash.toBytes()) === candidateHash, ledger);
    check(row && !row.before && digest(row.after.value.code) === candidateHash, 'reviewed Wasm not newly installed');
  }
  if (step.kind === 'fund-policy' || step.transfer) {
    balance(changes, step.kind === 'fund-policy' ? step.signer : p.account, ledger, -BigInt(step.amount));
    balance(changes, step.recipient, ledger, BigInt(step.amount));
  }
  if (step.state || step.approve || step.transfer) {
    const edit = delta(changes, d => contractEntry(d, p.account, instanceKey), ledger);
    check(edit, 'missing policy account state change');
    const after = instanceState(edit.after, candidate);
    const before = edit.before && instanceState(edit.before, candidate);
    if (step.kind === 'deploy') check(!before && after.spent === 0n && after.revision === 1, 'not a fresh account');
    else check(before && (step.state ? after.revision === before.revision + 1 : after.revision === before.revision) &&
      after.spent === before.spent + BigInt(step.transfer ? step.amount : 0), 'unexpected spending or revision change');
    if (step.state) check(after.revision === step.state.revision && same(after.policy, policyVal(p, candidate.scope, step.state)),
      'wrong installed policy or key');
    else check(same(before.policy, after.policy), 'permit or transfer changed policy');
    if (step.approve || step.transfer) {
      const ticket = delta(changes, d => contractEntry(d, p.account, nonceKey(step.approve?.nonce ?? step.permitNonce)), ledger);
      check(ticket && (step.approve ? !ticket.before && same(ticket.after.value.val, vec(sym('Pending'), step.permit)) &&
        delta(changes, d => contractEntry(d, p.account, vec(sym('Obligation'), bytes(obligationDigest(p, step.approve.obligation)))), ledger)?.after.value.val.value === true :
        same(ticket.before?.value.val, vec(sym('Pending'), step.permit)) &&
        same(ticket.after.value.val, vec(sym('Spent')))), 'missing exact permit or consumption');
    }
    const state = s => ({ revision: s.revision, spent: String(s.spent), policy: digest(s.policy.toXDR()), ...s.limits });
    return { ...state(after), prior: before ? state(before) : null };
  }
  return null;
}

function readAction(a, step, candidate, record) {
  const { raw, hash } = record;
  const tx = reply(raw.transaction);
  if (tx.status === 'NOT_FOUND') return null;
  check(tx.txHash === hash && tx.feeBump === true && ['SUCCESS', 'FAILED'].includes(tx.status) &&
    Number.isSafeInteger(tx.applicationOrder) && tx.applicationOrder > 0, 'missing exact sponsored inclusion');
  const page = reply(raw.header);
  check(page.ledgers?.length === 1, 'missing action ledger header');
  const cut = header(page.ledgers[0]);
  check(cut.ledger === tx.ledger && cut.seconds === String(tx.createdAt) && cut.ledger > candidate.anchor.ledger &&
    cut.ledger >= Number(a.minLedger) && cut.ledger < Number(a.maxLedger) &&
    Number(cut.seconds) >= Number(a.minTime) && Number(cut.seconds) <= Number(a.maxTime), 'action not in its reviewed epoch or bounds');
  const envelope = read(xdr.TransactionEnvelope, tx.envelopeXdr);
  const outer = new FeeBumpTransaction(envelope, Networks.TESTNET);
  const inner = outer.innerTransaction;
  const body = envelope.value.tx.innerTx.value.tx;
  const op = body.operations[0];
  check(hex(outer.hash()) === hash && outer.feeSource === a.feePayer && inner.source === a.signer &&
    signature(outer, a.feePayer) && signature(inner, a.signer) && body.operations.length === 1 && !op.sourceAccount &&
    body.memo.type === 'memoNone' && body.cond.type === 'precondV2' && op.body.type === 'invokeHostFunction', 'changed signed action or signer');
  const { timeBounds, ledgerBounds, minSeqNum, minSeqAge, minSeqLedgerGap, extraSigners } = body.cond.value;
  check(timeBounds && ledgerBounds && timeBounds.minTime >= BigInt(a.minTime) && timeBounds.maxTime <= BigInt(a.maxTime) &&
    BigInt(cut.seconds) >= timeBounds.minTime && BigInt(cut.seconds) <= timeBounds.maxTime &&
    ledgerBounds.minLedger >= Number(a.minLedger) && ledgerBounds.maxLedger <= Number(a.maxLedger) &&
    cut.ledger >= ledgerBounds.minLedger && cut.ledger < ledgerBounds.maxLedger && minSeqNum === null && minSeqAge === 0n &&
    minSeqLedgerGap === 0 && !extraSigners.length, 'unexpected signed time, ledger or sequence bounds');
  const resourceFee = body.ext.value?.resourceFee;
  check(body.ext.type === 'sorobanData' && body.ext.value.ext.type === 'v0' && resourceFee > 0n && resourceFee <= BigInt(a.maxResourceFee) &&
    BigInt(body.fee) > resourceFee && BigInt(outer.fee) >= BigInt(body.fee) &&
    BigInt(outer.fee) - resourceFee <= BigInt(a.maxInclusionFee), 'invalid sponsored fee caps or archived ledger footprint');
  const { hostFunction, auth } = op.body.value;
  const wanted = (step.change ? hybridCall(candidate.p, step, hostFunction.value.args, candidate) : step.op).body.value.hostFunction;
  check(same(hostFunction, wanted), 'transaction did not invoke exact reviewed call');
  let expectedAuth;
  if (step.auth) expectedAuth = step.auth;
  else if (step.kind === 'deploy') expectedAuth = sourceAuth(invocation(
    xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeCreateContractV2HostFn(wanted.value)));
  else if (step.change) expectedAuth = sourceAuth(root(new xdr.InvokeContractArgs({
    contractAddress: wanted.value.contractAddress, functionName: wanted.value.functionName, args: [wanted.value.args[0]],
  })));
  else if (step.kind !== 'upload' && step.kind !== 'without-possession' && !step.kind.startsWith('legacy-'))
    expectedAuth = sourceAuth(root(wanted.value));
  if (step.kind === 'without-possession') expectedAuth = undefined; // contract refuses before require_auth_for_args
  check(expectedAuth ? auth.length === 1 && same(auth[0], expectedAuth) : auth.length === 0, 'unapproved authorization tree');
  const result = read(xdr.TransactionResult, tx.resultXdr);
  const meta = read(xdr.TransactionMeta, tx.resultMetaXdr);
  const success = tx.status === 'SUCCESS';
  const pair = result.result.value;
  const opResult = pair?.result.result.value?.[0];
  const hostResult = opResult?.value;
  check(result.feeCharged > 0n && result.feeCharged <= BigInt(outer.fee) &&
    result.result.type === (success ? 'txFeeBumpInnerSuccess' : 'txFeeBumpInnerFailed') && hex(pair.transactionHash.toBytes()) === hex(inner.hash()) &&
    pair.result.result.type === (success ? 'txSuccess' : 'txFailed') && pair.result.result.value.length === 1 &&
    opResult.type === 'opInner' && hostResult.type === 'invokeHostFunction' && meta.type === 'v4', 'result does not match the included inner operation');
  let state = null, transfer = null;
  if (success) {
    check(!step.denial && hostResult.value.type === 'invokeHostFunctionSuccess' && meta.value.operations.length === 1 &&
      meta.value.sorobanMeta?.returnValue, 'unreviewed success or missing operation effects');
    const { returnValue } = meta.value.sorobanMeta;
    const { events, changes } = meta.value.operations[0];
    check(digest(new xdr.InvokeHostFunctionSuccessPreImage({ returnValue, events }).toXDR()) === hex(hostResult.value.value.toBytes()),
      'return and events are not bound to the host result');
    state = effects(step, candidate, changes, cut.ledger);
    if (step.kind === 'fund-policy' || step.transfer) {
      const from = step.kind === 'fund-policy' ? step.signer : candidate.p.account;
      const transfers = events.flatMap((event, position) => event.type.name === 'contract' &&
        event.contractId && StrKey.encodeContract(event.contractId.toBytes()) === sac &&
        same(event.body.value.topics[0], sym('transfer')) ? [{ event, position }] : []);
      const nativeTransfer = transfers[0]?.event.body.value;
      check(transfers.length === 1 && nativeTransfer.topics.length === 4 && same(nativeTransfer.topics[1], addr(from)) &&
        same(nativeTransfer.topics[2], addr(step.recipient)) && same(nativeTransfer.topics[3], xdr.ScVal.scvString('native')) &&
        asI128(nativeTransfer.data) === BigInt(step.amount), 'missing exact SAC transfer event');
      transfer = { from, to: step.recipient, amount: step.amount, position: transfers[0].position };
    }
  } else {
    check(step.denial && hostResult.value.type === 'invokeHostFunctionTrapped' && meta.value.operations.length === 0,
      'expected contract denial, not a failed transport, fee or resource probe');
    const expectedError = error => step.denial === 'crypto' ? error.type === 'sceCrypto' && error.value.name === 'scecInvalidInput' :
      error.type === 'sceContract' && error.value === step.denial;
    check(meta.value.diagnosticEvents.some(({ event, inSuccessfulContractCall }) => !inSuccessfulContractCall &&
      event.body.value.topics.some(t => t.type === 'scvError' && expectedError(t.value))), 'expected denial reason not recorded');
    const { p } = candidate;
    check([...meta.value.txChangesBefore, ...meta.value.txChangesAfter].every(change => {
      const d = change.value?.data;
      return d && (classicEntry(d, a.signer) || classicEntry(d, a.feePayer));
    }), 'failed call did not preserve account and merchant principal');
  }
  return { kind: a.kind, obligation: a.obligation, hash, ...cut, order: tx.applicationOrder, fee: String(result.feeCharged),
    status: success ? 'applied' : 'denied', receipt: pin([tx.envelopeXdr, tx.resultXdr, tx.resultMetaXdr]), state, transfer };
}

export function observe(review, records) {
  const candidate = plan(review);
  check(Array.isArray(records) && records.length <= review.actions.length, 'unexpected records');
  const collected = new Map();
  const unique = new Set();
  for (const record of records) {
    check(review.actions.some(a => a.obligation === record?.obligation) && isDigest(record.hash) &&
      !collected.has(record.obligation) && !unique.has(record.hash), 'unknown or duplicated record');
    collected.set(record.obligation, record);
    unique.add(record.hash);
  }
  const transactions = [], missing = [];
  let previous, policyState;
  for (const [i, a] of review.actions.entries()) {
    const record = collected.get(a.obligation);
    const observed = candidate.steps && record && readAction(a, candidate.steps[i], candidate, record);
    if (!observed) { missing.push(a.obligation); continue; }
    check(!previous || observed.ledger > previous.ledger || (observed.ledger === previous.ledger &&
      observed.ledgerHash === previous.ledgerHash && observed.order > previous.order), 'action order differs');
    previous = observed;
    if (observed.state) {
      const { prior, ...state } = observed.state;
      check(!policyState || isDeepStrictEqual(prior, policyState), 'policy or cumulative spending changed between actions');
      policyState = state;
    }
    transactions.push(observed);
  }
  return { transactions, missing };
}

function verifyAssertion(enrollment, raw, challenge) {
  const decode = (s, max) => {
    check(typeof s === 'string' && s.length <= max && /^[A-Za-z0-9_-]+$/.test(s), 'invalid passkey bytes');
    const data = Buffer.from(s, 'base64url');
    check(data.toString('base64url') === s, 'noncanonical passkey bytes');
    return data;
  };
  const origin = new URL(enrollment.origin);
  check(origin.origin === enrollment.origin && origin.protocol === 'https:' && origin.hostname === enrollment.rpId &&
    origin.hostname !== 'localhost' && !origin.hostname.endsWith('.localhost') &&
    raw.id === enrollment.id && raw.rawId === enrollment.id && raw.type === 'public-key', 'wrong relying party or credential');
  const client = decode(raw.response.clientDataJSON, 4096);
  const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(client));
  const auth = decode(raw.response.authenticatorData, 128);
  const key = createPublicKey({ key: decode(enrollment.publicKey, 512), format: 'der', type: 'spki' });
  check(data.type === 'webauthn.get' && data.origin === origin.origin && data.challenge === challenge && data.crossOrigin === false &&
    data.topOrigin === undefined && (raw.response.userHandle == null || raw.response.userHandle === enrollment.userHandle) &&
    auth.length === 37 && hex(auth.subarray(0, 32)) === digest(enrollment.rpId) && (auth[32] & 0xc5) === 5 &&
    key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails.namedCurve === 'prime256v1' &&
    verify('sha256', Buffer.concat([auth, shaBytes(digest(client))]), key, decode(raw.response.signature, 128)), 'invalid exact holder assertion');
}

function consent(review, candidate, independent, txs) {
  const pins = candidate.h?.authorizationPins;
  const authority = independent.authority;
  if (!pins || !authority) return false;
  const { enrollment, decisions, assertions } = authority;
  const identities = review.roles;
  const subjects = { holder: enrollment?.id, administrator: identities.administrator, policySigner: identities.policySigner,
    hybridSigner: fingerprint(candidate.genesis.active_key), replacementSigner: fingerprint(candidate.rotated.active_key),
    feePayer: identities.feePayer, transactionSource: identities.transactionSource, deployer: identities.deployer,
    funder: identities.funder, coApprover: identities.coApprover };
  check(exact(pins, ['enrollment', 'decisions']) && pin(enrollment) === pins.enrollment && exact(pins.decisions, Object.keys(subjects)) &&
    exact(decisions, Object.keys(subjects)) && enrollment?.principal === decisions.holder.principal &&
    typeof enrollment.source === 'string' && /^https:\/\//.test(enrollment.source) &&
    Date.parse(enrollment.observedAt) <= Date.parse(decisions.holder.issuedAt), 'missing review-pinned real enrollment or consent sources');
  const authorityScope = pin([review.exercise, review.revision, review.resetAnchor, review.parameterHash, review.limits]);
  for (const [role, subject] of Object.entries(subjects)) {
    const d = decisions[role];
    check(subject && pin(d) === pins.decisions[role] && d.subject === subject && d.scope === authorityScope &&
      typeof d.principal === 'string' && d.principal.trim() && typeof d.source === 'string' && /^https:\/\//.test(d.source) &&
      Date.parse(d.issuedAt) <= Math.min(...txs.map(tx => Number(tx.seconds))) * 1000 &&
      Date.parse(d.expiresAt) > Math.max(...txs.map(tx => Number(tx.seconds))) * 1000, 'wrong consent principal, authority, scope or validity');
  }
  const accountable = ['holder', 'administrator', 'policySigner', 'hybridSigner', 'feePayer'];
  check(new Set(accountable.map(role => decisions[role].principal)).size === accountable.length &&
    decisions.replacementSigner.principal !== decisions.administrator.principal,
    'credential labels are not separate accountable principals');
  for (const kind of ['spend-initial', 'spend-raised']) {
    const a = review.actions.find(a => a.kind === kind);
    const captured = assertions?.[kind];
    const receipt = txs.find(t => t.kind === kind);
    if (!captured || !receipt) return false;
    const { nonce, issuedAt, expiresAt, assertion } = captured;
    const when = Number(receipt.seconds);
    check(isDigest(nonce) && Number.isSafeInteger(issuedAt) && Number.isSafeInteger(expiresAt) &&
      issuedAt <= when && when < expiresAt && expiresAt - issuedAt <= 60, 'stale holder consent');
    verifyAssertion(enrollment, assertion, shaBytes(pin(['bagle/testnet/hybrid-holder/v1', authorityScope, a, nonce,
      issuedAt, expiresAt])).toString('base64url'));
  }
  return true;
}

export function audit(review, observations, independent) {
  const candidate = plan(review);
  let matched = [], chain = false;
  if (independent && candidate.steps) {
    check(independent.reviewDigest === pin(review) && pin(independent.review) === independent.reviewDigest &&
      reply(independent.network).passphrase === Networks.TESTNET, 'independent capture has another scope or network');
    const corroborated = observe(review, independent.records);
    if (independent.ledgers) {
      const headers = independent.ledgers.flatMap(page => reply(page).ledgers);
      check(headers.length > 0 && headers.length <= 721, 'invalid ledger history extent');
      const ledgerMap = new Map();
      let prior;
      for (const row of headers) {
        const cut = header(row);
        check(prior ? cut.ledger === prior.ledger + 1 && cut.previous === prior.ledgerHash && Number(cut.seconds) >= Number(prior.seconds) :
          cut.ledger === candidate.anchor.ledger && cut.seconds === String(candidate.anchor.at) && cut.ledgerHash === review.resetAnchor.ledgerHash,
        'independent history is not linked to reviewed reset anchor');
        ledgerMap.set(cut.ledger, cut.ledgerHash);
        prior = cut;
      }
      matched = corroborated.transactions.filter(tx => {
        const copy = observations.transactions.find(t => t.kind === tx.kind);
        if (!copy) return false;
        check(isDeepStrictEqual(tx, copy), 'independent transaction or state differs from original observation');
        if (!ledgerMap.has(tx.ledger)) return false;
        check(ledgerMap.get(tx.ledger) === tx.ledgerHash, 'independent history conflicts with transaction ledger');
        return true;
      });
      chain = true;
    }
  }
  const kinds = new Set(matched.map(tx => tx.kind));
  const claims = Object.fromEntries(Object.entries(claimCases).map(([name, expected]) => {
    const actual = matched.filter(tx => expected.includes(tx.kind)).map(({ kind, hash, status, ledger, order, fee, state, transfer }) =>
      ({ kind, hash, status, ledger, order, fee, state, transfer }));
    return [name, { status: expected.every(kind => kinds.has(kind)) ? 'verified' : 'held', expected, actual }];
  }));
  const separateConsent = matched.length === review.actions.length && matched.length > 0 && consent(review, candidate, independent, matched);
  claims['holder consent and accountable authorities'] = { status: separateConsent ? 'verified' : 'held',
    scope: 'WebAuthn assertion and separately reviewed enrollment/authority sources; not hardware attestation' };
  return { verified: chain && matched.length === review.actions.length && Object.values(claims).every(c => c.status === 'verified'), claims,
    missing: review.actions.filter(a => !kinds.has(a.kind)).map(a => a.obligation), sources: independent ? [pin(independent)] : [] };
}
