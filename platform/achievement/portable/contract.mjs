import { createHash } from 'node:crypto';
import { resolve } from 'node:path';

export const SOURCE_NETWORK = 'stellar:testnet';
export const TARGET_NETWORK = 'eip155:11155111';
export const CLAIM = 'completed-event-scorer';
export const MAX_CONSENT_MS = 300_000;
export const MAX_STATUS_MS = 30_000;
export const policyKeys = ['projectId', 'issuer', 'recipient', 'seasonId', 'eventId', 'contentVersion',
  'buildId', 'gameId', 'definitionVersion', 'stellarReset', 'sepoliaEpoch'];
const credentialKeys = ['schemaVersion', 'claim', 'sourceNetwork', 'targetNetwork', ...policyKeys,
  'credentialId', 'subject', 'expiresAtMs'];
const statusKeys = ['credentialDigest', 'observedAtMs', 'consentedAtMs', 'issuedAtMs', 'consent', 'issuance'];

export class PortableAchievementError extends Error {
  constructor(code) {
    super(code);
    this.name = 'PortableAchievementError';
    this.code = code;
  }
}

export function requireThat(ok, code = 'malformed') {
  if (!ok) throw new PortableAchievementError(code);
}

export function fields(value, keys) {
  requireThat(value && [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
    Reflect.ownKeys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)));
  return Object.fromEntries(keys.map(key => [key, value[key]]));
}

export const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value);
export const hex = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
export const time = value => Number.isSafeInteger(value) && value >= 0;
const key = value => typeof value === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(value);
const version = value => typeof value === 'string' && value.length > 0 && value.length <= 256;

export function pathOf(path) {
  requireThat(typeof path === 'string' && path.length && path !== ':memory:');
  return resolve(path);
}

export function now(clock) {
  const at = clock();
  requireThat(time(at), 'invalid_clock');
  return at;
}

export function readPolicy(input) {
  const policy = fields(input, policyKeys);
  requireThat(uuid(policy.projectId) && ['issuer', 'recipient', 'seasonId', 'eventId', 'contentVersion']
    .every(name => key(policy[name])) && ['buildId', 'gameId', 'definitionVersion'].every(name => version(policy[name])) &&
    hex(policy.stellarReset) && hex(policy.sepoliaEpoch));
  return Object.freeze(policy);
}

export function portableConsentScope(input) {
  return Object.freeze({ schemaVersion: 1, claim: CLAIM, sourceNetwork: SOURCE_NETWORK, targetNetwork: TARGET_NETWORK,
    ...readPolicy(input) });
}

export function credentialFor(scope, credentialId, subject, expiresAtMs) {
  return Object.freeze({ ...scope, credentialId, subject, expiresAtMs });
}

export function readCredential(input, policy) {
  const credential = fields(input, credentialKeys);
  requireThat(credential.schemaVersion === 1 && credential.claim === CLAIM && credential.sourceNetwork === SOURCE_NETWORK &&
    credential.targetNetwork === TARGET_NETWORK && policyKeys.every(key => credential[key] === policy[key]), 'wrong_scope');
  requireThat(uuid(credential.credentialId) && hex(credential.subject) && time(credential.expiresAtMs));
  return credential;
}

export function readCut(input, credential, at) {
  const cut = fields(input, statusKeys);
  requireThat(cut.credentialDigest === credentialDigest(credential), 'wrong_status');
  requireThat([cut.observedAtMs, cut.consentedAtMs, cut.issuedAtMs].every(time) &&
    cut.consentedAtMs <= cut.issuedAtMs && cut.issuedAtMs < credential.expiresAtMs &&
    credential.expiresAtMs - cut.consentedAtMs <= MAX_CONSENT_MS && cut.issuedAtMs <= cut.observedAtMs,
  'wrong_status');
  requireThat(cut.observedAtMs <= at && at - cut.observedAtMs < MAX_STATUS_MS, 'stale_status');
  requireThat(['active', 'withdrawn', 'unavailable'].includes(cut.consent) &&
    ['active', 'revoked', 'unavailable'].includes(cut.issuance), 'wrong_status');
  return cut;
}

export function digest(domain, values) {
  return createHash('sha256').update(JSON.stringify([domain, ...values])).digest('hex');
}

export const policyDigest = policy => digest('bagle/portable/policy/v1', policyKeys.map(key => policy[key]));
export const credentialDigest = credential => digest('bagle/portable/credential/v1', credentialKeys.map(key => credential[key]));
// Issuance, version pins, and reset provenance do not create another qualification.
export const obligation = ({ projectId, eventId, subject }) => digest('bagle/portable/credit/v1', [projectId, eventId, subject]);

export function atomic(db, action) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = action();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
