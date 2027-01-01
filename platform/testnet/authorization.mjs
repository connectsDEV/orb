import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { exact, isHash, token } from '../offline-dispatch.mjs';

export const digest = bytes => createHash('sha256').update(bytes).digest('hex');
export const pin = value => digest(JSON.stringify(value));
export function requireMatch(condition) {
  if (!condition) throw Object.assign(new Error('Conflicting evidence'), { code: 'conflict' });
}
export function requireReady(condition) {
  if (!condition) throw Object.assign(new Error('Evidence required'), { code: 'held' });
}
export function readBytes(path, maximum = 1024 * 1024) {
  const info = lstatSync(path);
  requireMatch(info.isFile() && info.nlink === 1 && info.size <= maximum && realpathSync.native(path) === resolve(path));
  const bytes = readFileSync(path);
  requireMatch(bytes.length === info.size);
  return bytes;
}
export function readJson(path, maximum) {
  const bytes = readBytes(path, maximum);
  const value = JSON.parse(bytes.toString('utf8'));
  requireMatch(bytes.equals(Buffer.from(JSON.stringify(value))));
  return value;
}
const source = fileURLToPath(new URL('../../', import.meta.url));
const inputs = [
  ...['authorization', 'operator', 'journal', 'signer', 'stellar', 'audit', 'sponsor-routes'].map(name => `platform/testnet/${name}.mjs`),
  'platform/testnet/identities.ps1', 'platform/offline-dispatch.mjs',
  'platform/routes/index.mjs', 'platform/routes/audit.mjs', 'platform/routes/rpc-audit.mjs',
  'tools/stellar/package.json', 'tools/stellar/package-lock.json', 'tools/stellar/routes-v2.mjs', 'tools/stellar/xdr.mjs',
  'contracts/receiver/Cargo.toml', 'contracts/receiver/Cargo.lock', 'contracts/receiver/src/lib.rs',
];
export function buildPins() {
  return Object.fromEntries(inputs.map(path => [path, digest(readFileSync(join(source, path)))]));
}
export function checkBuild(review) {
  const files = buildPins();
  requireMatch(exact(review.files, inputs) && inputs.every(path => files[path] === review.files[path]) &&
    review.signerHash === files['platform/testnet/signer.mjs'] && review.bootstrapHash === files['platform/testnet/identities.ps1'] &&
    review.executableHash === digest(readFileSync(process.execPath)) && review.lockHash === files['tools/stellar/package-lock.json'] &&
    isAbsolute(review.wasmPath));
  const wasm = readBytes(review.wasmPath, 2 ** 20);
  requireMatch(digest(wasm) === review.wasmHash);
  return wasm;
}
const decimal = value => typeof value === 'string' && /^(0|[1-9][0-9]{0,37})$/.test(value);
const instant = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const text = value => typeof value === 'string' && value.trim().length > 0 && value.length <= 2048;
const ownerDecision = /^https:\/\/github\.com\/brianzilla\/orbit\/issues\/140#issuecomment-[1-9][0-9]*$/;
export function checkScope(review) {
  requireMatch(review.operator === 'Shipyard' && review.network === 'Test SDF Network ; September 2015' &&
    review.rpc === 'https://soroban-testnet.stellar.org' && review.friendbot === 'https://friendbot.stellar.org' &&
    review.protocol === 30 && /^[a-f0-9]{40}$/.test(review.revision) && token(review.projectId) &&
    decimal(review.resetAnchor.ledger) && BigInt(review.resetAnchor.ledger) > 0n && isHash(review.resetAnchor.ledgerHash) &&
    instant(review.issuedAt) && instant(review.expiresAt) && Date.parse(review.expiresAt) > Date.parse(review.issuedAt));
  for (const field of ['stop', 'recovery', 'retention', 'disposal', 'disclosure', 'rightsReview']) requireReady(text(review[field]));
  const { limits, actions } = review;
  requireMatch(Number.isSafeInteger(limits.runs) && limits.runs > 0 && limits.usdMicros === '0' && exact(limits.assets, ['XLM']) &&
    decimal(limits.assets.XLM) && decimal(limits.fees) && Array.isArray(actions) && actions.length > 0 &&
    pin(actions) === review.parameterHash && new Set(actions.map(a => a.obligation)).size === actions.length);
  let assets = 0n, fees = 0n;
  for (const a of actions) {
    requireMatch(token(a.obligation) && a.asset === 'XLM' && [a.amount, a.maxInclusionFee, a.maxResourceFee,
      a.minTime, a.maxTime, a.minLedger, a.maxLedger].every(decimal) && BigInt(a.minLedger) >= BigInt(review.resetAnchor.ledger) &&
      BigInt(a.maxLedger) > BigInt(a.minLedger) && BigInt(a.maxLedger) - BigInt(a.minLedger) <= 720n &&
      BigInt(a.maxLedger) - BigInt(review.resetAnchor.ledger) <= 1022n &&
      BigInt(a.minTime) * 1000n >= BigInt(Date.parse(review.issuedAt)) && BigInt(a.maxTime) * 1000n <= BigInt(Date.parse(review.expiresAt)) &&
      BigInt(a.maxTime) > BigInt(a.minTime) && BigInt(a.maxTime) - BigInt(a.minTime) <= 3600n);
    assets += BigInt(a.amount);
    fees += BigInt(a.maxInclusionFee) + BigInt(a.maxResourceFee);
  }
  requireMatch(assets <= BigInt(limits.assets.XLM) && fees <= BigInt(limits.fees));
}

export function preparationGaps(review) {
  const missing = [];
  for (const field of ['stop', 'recovery', 'retention', 'disposal', 'disclosure', 'rightsReview']) {
    if (!text(review[field])) missing.push(field);
  }
  if (review.operator !== 'Shipyard' || !/^[0-9a-f]{40}$/.test(review.revision)) missing.push('operator or revision');
  if (!instant(review.issuedAt) || !instant(review.expiresAt) || review.issuedAt >= review.expiresAt) missing.push('validity interval');
  if (review.network !== 'Test SDF Network ; September 2015' || review.protocol !== 30 ||
      review.rpc !== 'https://soroban-testnet.stellar.org' || !decimal(review.resetAnchor?.ledger) ||
      !isHash(review.resetAnchor?.ledgerHash)) missing.push('reviewed Stellar endpoint, protocol and epoch');
  const roles = Object.entries(review.roles ?? {});
  if (!roles.length || new Set(roles.map(([, id]) => id)).size !== roles.length ||
      !roles.every(([role, id]) => text(id) && review.consents?.[role]?.account === id &&
        isHash(review.consents[role].evidenceHash))) missing.push('role identities and independent consent pins');
  const limits = review.limits;
  if (!Number.isSafeInteger(limits?.runs) || limits.runs < 1 || limits.usdMicros !== '0' ||
      !decimal(limits.fees) || !Object.keys(limits.assets ?? {}).length || !Object.values(limits.assets).every(decimal)) {
    missing.push('project run, asset, fee and USD limits');
  } else {
    let fees = 0n;
    const totals = new Map();
    for (const action of review.actions ?? []) {
      if (![action.amount, action.maxInclusionFee, action.maxResourceFee].every(decimal) ||
          !Object.hasOwn(limits.assets, action.asset)) {
        missing.push('action amount or fee bounds');
        break;
      }
      fees += BigInt(action.maxInclusionFee) + BigInt(action.maxResourceFee);
      totals.set(action.asset, (totals.get(action.asset) ?? 0n) + BigInt(action.amount));
    }
    requireMatch(fees <= BigInt(limits.fees) && [...totals].every(([asset, amount]) => amount <= BigInt(limits.assets[asset])));
  }
  if (!Array.isArray(review.actions) || !review.actions.length || pin(review.actions) !== review.parameterHash ||
      !review.actions.every(a => token(a.obligation)) || new Set(review.actions.map(a => a.obligation)).size !== review.actions.length) {
    missing.push('ordered obligation and parameter pins');
  }
  if (!isHash(review.executableHash) || !isHash(review.lockHash) || !isHash(review.wasmHash)) {
    missing.push('executable, lock and contract pins');
  } else {
    requireMatch(review.executableHash === digest(readFileSync(process.execPath)) &&
      review.lockHash === digest(readFileSync(join(source, 'tools/stellar/package-lock.json'))));
    if (!review.wasmPath) missing.push('reviewed Wasm');
    else requireMatch(isAbsolute(review.wasmPath) && digest(readBytes(review.wasmPath, 16 * 1024 * 1024)) === review.wasmHash);
  }
  return missing;
}

// The decision digest is delivered by the independent reviewer outside the run
// directory. Neither a prepared intent nor a grant can nominate its own pin.
export function authorize(review, prepared, grant, decision, trustedPin, phase, now) {
  requireReady(isHash(trustedPin) && grant && decision);
  requireMatch(pin(decision) === trustedPin && grant.decisionHash === trustedPin && ownerDecision.test(decision.url) &&
    grant.decisionUrl === decision.url && decision.owner === 'brianzilla' && decision.operator === review.operator &&
    decision.exercise === review.exercise && decision.revision === review.revision && decision.reviewHash === pin(review) &&
    decision.preparedHash === pin(prepared) && decision.id === grant.id && token(grant.id) &&
    grant.reviewHash === decision.reviewHash && grant.preparedHash === decision.preparedHash && grant.operator === review.operator &&
    grant.expiresAt === decision.expiresAt && instant(decision.issuedAt) && instant(decision.expiresAt) &&
    Date.parse(decision.issuedAt) >= Date.parse(review.issuedAt) && decision.expiresAt === review.expiresAt &&
    pin(grant.limits) === pin(decision.limits) && decision.limits.runs === 1 && decision.limits.usdMicros === '0' &&
    exact(grant.limits.assets, ['XLM']) && decimal(grant.limits.assets.XLM) && decimal(grant.limits.fees) &&
    BigInt(grant.limits.assets.XLM) <= BigInt(review.limits.assets.XLM) && BigInt(grant.limits.fees) <= BigInt(review.limits.fees));
  requireReady(Date.parse(decision.issuedAt) <= now && now < Date.parse(grant.expiresAt) &&
    Array.isArray(decision.phases) && decision.phases.includes(phase) && prepared.blockers.length === 0 &&
    decision.phases.includes('observe') && Date.parse(decision.expiresAt) - Date.parse(decision.issuedAt) <= 3600000);
  const enabled = review.actions.map(a => a.obligation);
  requireMatch(pin(enabled) === pin(decision.enabled) && pin(grant.enabled) === pin(enabled));
  for (const [role, account] of Object.entries(review.roles)) {
    const consent = decision.consents?.[role];
    requireReady(consent && consent.account === account && consent.reviewHash === grant.reviewHash &&
      instant(consent.expiresAt) && Date.parse(consent.expiresAt) >= Date.parse(grant.expiresAt) &&
      ownerDecision.test(consent.source) && consent.principal === decision.owner);
  }
  return grant;
}

// A new read-only decision can recover an earlier unknown, never extend its send window.
export function authorizeRecovery(review, prepared, grant, read, trustedPin, now, phase = 'observe') {
  requireMatch(isHash(trustedPin) && pin(read) === trustedPin && read.owner === 'brianzilla' &&
    ownerDecision.test(read.url) && read.operator === review.operator && ['observe', 'audit'].includes(phase) && read.phase === phase &&
    read.grantId === grant.id && read.reviewHash === pin(review) && read.preparedHash === pin(prepared) &&
    grant.reviewHash === read.reviewHash && grant.preparedHash === read.preparedHash &&
    instant(read.issuedAt) && instant(read.expiresAt) && Date.parse(read.expiresAt) - Date.parse(read.issuedAt) <= 3600000);
  requireReady(Date.parse(read.issuedAt) <= now && now < Date.parse(read.expiresAt));
  return grant;
}
