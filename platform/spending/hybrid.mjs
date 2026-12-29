import { createPublicKey, verify } from 'node:crypto';
import { Address, hash, nativeToScVal, xdr, digest, exact, ledger, requireCondition, time, validLimits } from './binding.mjs';

const publicKeyHex = /^[a-f0-9]{3904}$/;
const signatureHex = /^[a-f0-9]{6618}$/;
const asBytes = hex => xdr.ScVal.scvBytes(Buffer.from(hex, 'hex'));
const asAddress = address => new Address(address).toScVal();
const asString = xdr.ScVal.scvString.bind(xdr.ScVal);
const u32 = xdr.ScVal.scvU32.bind(xdr.ScVal);
const u64 = value => nativeToScVal(BigInt(value), { type: 'u64' });
const i128 = value => nativeToScVal(BigInt(value), { type: 'i128' });
const vec = (...values) => xdr.ScVal.scvVec(values);
const hexHash = bytes => Buffer.from(hash(bytes)).toString('hex');
const sameContext = ({ networkId, account, scope }) => vec(asBytes(networkId), asAddress(account), asBytes(scope));

export function checkedKey(value) {
  requireCondition(typeof value === 'string' && publicKeyHex.test(value), 'Invalid ML-DSA-65 public key length or encoding.');
  return value;
}

export function hybridScope(policy) {
  // Project/build, fee authority and fee bounds remain bound, without mixing in a local registry ID.
  const { hybridPublicKey, total, daily, ...immutable } = policy;
  return digest('bagle/spending/hybrid-scope/v1', immutable);
}

export const fingerprint = key => hexHash(Buffer.from(key, 'hex'));

export function hybridPolicyDigest(policy, scope, state, keyDigest) {
  return hexHash(vec(asString('bagle/spending/active-policy/xdr/v1'), sameContext({ networkId: policy.networkId, account: policy.account, scope }),
    vec(asAddress(policy.administratorAccount), asAddress(policy.coApproverAccount), asAddress(policy.policySignerAccount),
      asAddress(policy.asset), asAddress(policy.merchant)),
    vec(i128(state.total), i128(state.daily), i128(policy.maximumTotal), i128(policy.maximumDaily),
      u64(policy.expiresAt), u32(policy.expiresLedger)),
    u32(state.revision), asBytes(keyDigest)).toXdr());
}

function actionTerms(policy, state, action) {
  if (action?.kind === 'budget') {
    requireCondition(exact(action, ['kind', 'total', 'daily']) && validLimits(action.total, action.daily), 'Invalid budget proposal.');
    const { total, daily } = action;
    requireCondition(BigInt(total) <= BigInt(policy.maximumTotal) && BigInt(daily) <= BigInt(policy.maximumDaily),
      'Proposal exceeds sponsor ceilings.');
    return { kind: 'budget', total, daily };
  }
  requireCondition(action?.kind === 'rotate' && exact(action, ['kind', 'publicKey']), 'Invalid hybrid action.');
  const publicKey = checkedKey(action.publicKey);
  requireCondition(publicKey !== state.active_key, 'Replacement must differ from the active key.');
  return { kind: 'rotate', publicKey };
}

export function canonicalProposal(policy, scope, state, now, request) {
  requireCondition(exact(request, ['action', 'expiresAt', 'expiresLedger']) && time(request.expiresAt) &&
    ledger(request.expiresLedger) && now.at < request.expiresAt && request.expiresAt <= policy.expiresAt &&
    now.ledger < request.expiresLedger && request.expiresLedger <= policy.expiresLedger &&
    state.revision < 0xffff_ffff, 'Invalid hybrid proposal expiry or revision.');
  const keyDigest = fingerprint(state.active_key);
  const proposal = {
    networkId: policy.networkId, account: policy.account, scope, policyDigest: hybridPolicyDigest(policy, scope, state, keyDigest),
    keyDigest, revision: state.revision + 1,
    expiresAt: request.expiresAt, expiresLedger: request.expiresLedger, action: actionTerms(policy, state, request.action),
  };
  const { action } = proposal;
  const bytes = vec(asString('bagle/spending/hybrid-change/xdr/v1'), sameContext(proposal),
    vec(asBytes(proposal.policyDigest), asBytes(proposal.keyDigest), u32(proposal.revision)),
    vec(u64(proposal.expiresAt), u32(proposal.expiresLedger)), action.kind === 'budget'
      ? vec(u32(0), vec(i128(action.total), i128(action.daily))) : vec(u32(1), asBytes(fingerprint(action.publicKey)))).toXdr();
  return { ...proposal, message: Buffer.from(bytes).toString('hex') };
}

export function matchesProposal(value, expected) {
  return exact(value, Object.keys(expected)) && exact(value.action, Object.keys(expected.action)) &&
    Object.keys(expected.action).every(key => value.action[key] === expected.action[key]) &&
    Object.keys(expected).every(key => key === 'action' || value[key] === expected[key]);
}

function checkedSignature(signature) {
  requireCondition(typeof signature === 'string' && signatureHex.test(signature), 'An exact ML-DSA-65 signature is required.');
  return Buffer.from(signature, 'hex');
}

export function verifyApproval(activeKey, proposal, proofs) {
  const rotation = proposal.action.kind === 'rotate';
  requireCondition(exact(proofs, rotation ? ['signature', 'possession'] : ['signature']), 'Missing or unexpected ML-DSA-65 approval.');
  const signature = checkedSignature(proofs.signature);
  const possession = rotation ? checkedSignature(proofs.possession) : undefined;
  const message = Buffer.from(proposal.message, 'hex');
  function verified(key, proof) {
    const publicKey = createPublicKey({ key: Buffer.from(key, 'hex'), format: 'raw-public', asymmetricKeyType: 'ml-dsa-65' });
    return verify(null, message, publicKey, proof);
  }
  requireCondition(verified(activeKey, signature), 'Invalid active ML-DSA-65 approval.');
  if (rotation) requireCondition(verified(proposal.action.publicKey, possession), 'Invalid replacement ML-DSA-65 possession proof.');
}
