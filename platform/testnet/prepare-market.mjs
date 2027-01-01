import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { predictContract } from './stellar.mjs';

export const testnet = 'Test SDF Network ; September 2015';
const networkId = createHash('sha256').update(testnet).digest();
const root = new URL('../../', import.meta.url);
const source = new URL('contracts/market/', root);
const offlineJournal = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4';
const inputs = {
  'Cargo.toml': '50896dd3583ef51d723e73706783d131c45ae20e35347fba52ec07deafc5312b',
  'Cargo.lock': '334361305a246bfb6d4f61f6ec0493dde0543206f244cb445c92a9e2a2d7b912',
  'rust-toolchain.toml': '3003a09987459e5921dcddde94f8ea929b2d5e66efbbc30160e9d78de7ff010a',
  'src/clearing.rs': 'c18e297e5424f7a313c4b9583b5d41bf192fb38d3aeb02736316e3de07bb65b6',
  'src/delivery.rs': '18783816227e7a1094af41df821f53003dccc7f422ca78dd2f428bb95cf96d74',
  'src/lib.rs': '441d1c3397b11799f6c7e02b449e41bb9e0045335360847029f6c712615a1f24',
  'src/project.rs': '4e8bc0a3d4ba8591e5ab317ada90f6fc39a6148a1e4dc1efbf8a499a885c25f4',
  'src/types.rs': 'e0f194d53902355820318d56f853e6c2b850d1cc56387cbacc68eb905cb73928',
};
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
export const isHash = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const roles = ['journal', 'compute', 'qualified'];
const exists = path => !!lstatSync(path, { throwIfNoEntry: false });

function check(ok, reason) {
  if (!ok) throw new Error(`Market candidate: ${reason}`);
}

export function deployment(review) {
  const market = review?.guardedMarkets;
  check(review?.exercise === 'guarded-markets' && review.network === testnet && review.operator === 'Shipyard' &&
    [market?.scope, review.resetAnchor?.ledgerHash].every(isHash) &&
    market.scope !== '00'.repeat(32) && market.scope !== '15'.repeat(32), 'wrong network, operator or project scope');
  const distinctSalts = new Set();
  const distinctContracts = new Set([offlineJournal]);
  const targets = {};
  for (const role of roles) {
    const target = market.targets?.[role];
    check(target && isHash(target.salt) && target.salt !== '00'.repeat(32) && !distinctSalts.has(target.salt), 'invalid or reused deployment salt');
    distinctSalts.add(target.salt);
    const contract = predictContract(review.roles?.owner, target.salt);
    check(contract === target.contract && !distinctContracts.has(contract), 'wrong predicted contract');
    distinctContracts.add(contract);
    targets[role] = { salt: target.salt, contract };
  }
  check(review.contract === targets.journal.contract, 'wrong project journal');
  return { scope: market.scope, networkId: networkId.toString('hex'), targets };
}

function replaceOnce(bytes, before, after) {
  const text = bytes.toString('utf8');
  const offset = text.indexOf(before);
  check(offset !== -1 && offset === text.lastIndexOf(before), 'candidate source patch preimage differs');
  return Buffer.from(text.slice(0, offset) + after + text.slice(offset + before.length));
}

function sources(candidate) {
  const files = new Map(Object.entries(inputs).map(([name, pin]) => {
    const bytes = readFileSync(new URL(name, source));
    check(sha256(bytes) === pin, `reviewed input differs: ${name}`);
    return [name, bytes];
  }));
  const rustBytes = hex => `[${Array.from(Buffer.from(hex, 'hex')).join(', ')}]`;
  let types = replaceOnce(files.get('src/types.rs'), '*b"Bagle capacity local fixture v01"', rustBytes(candidate.networkId));
  types = replaceOnce(types, 'const OFFLINE_SCOPE: [u8; 32] = [21; 32];',
    `const OFFLINE_SCOPE: [u8; 32] = ${rustBytes(candidate.scope)};`);
  files.set('src/types.rs', types);
  files.set('src/project.rs', replaceOnce(files.get('src/project.rs'), `"${offlineJournal}"`, `"${candidate.targets.journal.contract}"`));
  return files;
}

function sourcePins(files) {
  return Object.fromEntries([...files].map(([name, bytes]) => [name, sha256(bytes)]));
}

export function expectedSourcePins(review) {
  return sourcePins(sources(deployment(review)));
}

function reserveSalts(path, candidate) {
  if (exists(path)) {
    const file = lstatSync(path);
    check(file.isFile() && file.nlink === 1 && realpathSync.native(path) === path, 'unsafe salt registry');
  }
  const db = new DatabaseSync(path);
  try {
    db.exec(`PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS market_scopes (scope TEXT PRIMARY KEY) STRICT;
      CREATE TABLE IF NOT EXISTS market_salts (salt TEXT PRIMARY KEY, contract TEXT NOT NULL UNIQUE, scope TEXT NOT NULL) STRICT;
      BEGIN IMMEDIATE;`);
    db.prepare('INSERT INTO market_scopes VALUES (?)').run(candidate.scope);
    const insert = db.prepare('INSERT INTO market_salts VALUES (?, ?, ?)');
    for (const { salt, contract } of Object.values(candidate.targets)) insert.run(salt, contract, candidate.scope);
    db.exec('COMMIT');
  } catch (error) {
    if (error.code === 'ERR_SQLITE_ERROR' && [1555, 2067].includes(error.errcode)) {
      throw new Error('Market candidate: project scope, contract or deployment salt already reserved');
    }
    throw error;
  } finally {
    db.close(); // An interrupted transaction rolls back; committed salts never become reusable.
  }
}

/** Caller supplies the one protected project root, already ACL-checked by the private operator. */
export function materializeMarket(review, project, output) {
  check(isAbsolute(project) && isAbsolute(output), 'private absolute paths required');
  project = resolve(project);
  output = resolve(output);
  check(realpathSync.native(project) === project && lstatSync(project).isDirectory() &&
    dirname(output) === project && !exists(output), 'output must be a fresh child of the protected project root');
  const checkout = realpathSync.native(fileURLToPath(root));
  const rel = relative(checkout, project);
  check(rel === '..' || rel.startsWith(process.platform === 'win32' ? '..\\' : '../') || isAbsolute(rel), 'project root is inside the checkout');
  const candidate = deployment(review);
  const files = sources(candidate);
  const sourceSha256 = sourcePins(files);
  const expected = review.guardedMarkets.sourceSha256;
  check(expected && Object.keys(expected).length === files.size && Object.entries(sourceSha256).every(([path, pin]) => expected[path] === pin),
    'reviewed candidate source pins differ');
  reserveSalts(join(project, 'market-salts.sqlite'), candidate);
  mkdirSync(output);
  mkdirSync(join(output, 'src'));
  for (const [name, bytes] of files) writeFileSync(join(output, name), bytes, { flag: 'wx', flush: true });
  return { ...candidate, sourceSha256 };
}

if (import.meta.main) {
  // The production project root is not a user-selectable per-run registry.
  const [phase, reviewPath, output, ...extra] = process.argv.slice(2);
  check(!extra.length && isAbsolute(reviewPath ?? '') && ((phase === 'pins' && output === undefined) ||
    (phase === 'materialize' && isAbsolute(output ?? ''))), 'usage: prepare-market.mjs pins REVIEW | materialize REVIEW NEW_OUTPUT');
  const { projectRoot, assertPrivate } = await import('./signer.mjs');
  const project = projectRoot();
  const reviewDir = dirname(reviewPath);
  check(dirname(reviewDir) === project, 'review must be in a private run directory');
  await assertPrivate(project);
  await assertPrivate(reviewDir);
  const { readJson } = await import('./authorization.mjs');
  const review = readJson(reviewPath);
  const result = phase === 'pins' ? { ...deployment(review), sourceSha256: expectedSourcePins(review) } : materializeMarket(review, project, output);
  console.log(JSON.stringify(result));
}
