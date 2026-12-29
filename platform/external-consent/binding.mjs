import { createHash, createPublicKey, verify } from 'node:crypto';

export const OFFLINE_NETWORK_ID = 'bagle-fictional-external-consent-v1';
export const SOURCE = 'offline-external-consent';
export const EXERCISE = 'external-wallet-consent';
const operation = 'simulate-one-unit-transfer';
export const digest = text => createHash('sha256').update(text, 'utf8').digest('hex');
export const isDigest = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
export const id = value => typeof value === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(value);
export const time = value => Number.isSafeInteger(value) && value > 0 && value <= 8_640_000_000_000_000;
export function requireCondition(condition, message) {
  if (!condition) throw new Error(message);
}
export function exact(record, keys) {
  if (!record || Object.getPrototypeOf(record) !== Object.prototype || Reflect.ownKeys(record).length !== keys.length) return false;
  return keys.every(key => {
    const field = Object.getOwnPropertyDescriptor(record, key);
    return field?.enumerable && Object.hasOwn(field, 'value');
  });
}

const policyFields = ['projectId', 'artifact', 'account', 'recipient', 'asset', 'feePayer', 'publicKey', 'assetLimit', 'feeLimit', 'expiresAt'];
const named = (value, prefix) => id(value) && value.startsWith(prefix) && value.length > prefix.length;
function checkDomain(value) {
  return id(value.projectId) && isDigest(value.artifact) && named(value.account, 'local-account-') &&
    named(value.recipient, 'local-recipient-') && named(value.asset, 'local-asset-') && named(value.feePayer, 'local-fee-payer-');
}

export function policyFor(policy) {
  requireCondition(exact(policy, policyFields) && checkDomain(policy) && time(policy.expiresAt) &&
    [1, 2].includes(policy.assetLimit) && [1, 2].includes(policy.feeLimit) &&
    typeof policy.publicKey === 'string' && /^[0-9a-f]{176}$/.test(policy.publicKey),
    'Invalid fictional policy or public key.');
  let key;
  try {
    key = createPublicKey({ key: Buffer.from(policy.publicKey, 'hex'), type: 'spki', format: 'der' });
  } catch {
    throw new Error('Expected a canonical secp256k1 SPKI public key.');
  }
  requireCondition(key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails.namedCurve === 'secp256k1' &&
    key.export({ type: 'spki', format: 'der' }).toString('hex') === policy.publicKey,
    'Expected a canonical secp256k1 SPKI public key.');
  return { terms: Object.fromEntries(policyFields.map(field => [field, policy[field]])), key };
}

export function policyPin(registry, terms) {
  requireCondition(isDigest(registry), 'A pinned external consent registry is required.');
  return digest(JSON.stringify(['bagle/local-external-consent/policy/v1', registry, OFFLINE_NETWORK_ID, EXERCISE, terms]));
}

export function linkFor(terms, scope, session, challenge, issuedAt, expiresAt) {
  return { networkId: OFFLINE_NETWORK_ID, exercise: EXERCISE, scope, projectId: terms.projectId, artifact: terms.artifact,
    account: terms.account, session, challenge, issuedAt, expiresAt };
}

export function actionFor(terms, scope, link, grantId, obligation, issuedAt, expiresAt) {
  return { networkId: OFFLINE_NETWORK_ID, exercise: EXERCISE, scope, projectId: terms.projectId, artifact: terms.artifact,
    account: terms.account, session: link.session, linkId: link.challenge, grantId, obligation, operation,
    recipient: terms.recipient, asset: terms.asset, units: 1, feePayer: terms.feePayer, feeUnits: 1, usdCents: 0, runs: 1,
    issuedAt, expiresAt };
}

const shared = ['networkId', 'exercise', 'scope', 'projectId', 'artifact', 'account', 'session', 'issuedAt', 'expiresAt'];
const linkFields = [...shared, 'challenge'];
const actionFields = [...shared, 'linkId', 'grantId', 'obligation', 'operation', 'recipient', 'asset', 'units', 'feePayer',
  'feeUnits', 'usdCents', 'runs'];
function validBase(value) {
  return value.networkId === OFFLINE_NETWORK_ID && value.exercise === EXERCISE && isDigest(value.scope) &&
    id(value.projectId) && isDigest(value.artifact) && named(value.account, 'local-account-') && id(value.session) &&
    time(value.issuedAt) && time(value.expiresAt) && value.issuedAt < value.expiresAt;
}

function domain(value) {
  return `Network: ${value.networkId}\nExercise: ${value.exercise}\nPolicy: ${value.scope}\nProject: ${value.projectId}\n` +
    `Build artifact: ${value.artifact}\nSmart account: ${value.account}\nSession: ${value.session}\n`;
}
function validity(value) {
  return `Issued (UTC): ${new Date(value.issuedAt).toISOString()}\n` +
    `Expires (UTC, exclusive): ${new Date(value.expiresAt).toISOString()}\n`;
}

export function externalLinkText(value) {
  requireCondition(exact(value, linkFields) && validBase(value) && isDigest(value.challenge), 'Invalid local link challenge.');
  return 'Bagle local wallet link v1\nPurpose: Link this session only; no action or fee permission.\n' +
    domain(value) + `Challenge: ${value.challenge}\n` + validity(value);
}

export function externalActionText(value) {
  requireCondition(exact(value, actionFields) && validBase(value) && checkDomain(value) && isDigest(value.linkId) &&
    id(value.grantId) && id(value.obligation) && value.operation === operation && value.units === 1 && value.feeUnits === 1 &&
    value.usdCents === 0 && value.runs === 1, 'Invalid local one-unit action intent.');
  return 'Bagle local action consent v1\nPurpose: Approve one fictional action; no transaction or fee payment.\n' + domain(value) +
    `Exact link: ${value.linkId}\nGrant: ${value.grantId}\nObligation: ${value.obligation}\nOperation: ${value.operation}\n` +
    `Recipient: ${value.recipient}\nAsset: ${value.asset}\nUnits: ${value.units}\nIndependent fee payer: ${value.feePayer}\n` +
    `Maximum synthetic fee units: ${value.feeUnits}\nUSD cents: ${value.usdCents}\nRuns: ${value.runs}\n` + validity(value);
}

export function verifyConsent(key, text, signature) {
  requireCondition(signature instanceof Uint8Array && signature.byteLength === 64 &&
    verify('sha256', Buffer.from(text, 'utf8'), { key, dsaEncoding: 'ieee-p1363' }, signature),
    'Invalid local secp256k1 consent signature.');
}
