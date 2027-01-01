import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { dirname, isAbsolute, join, parse, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

const checkout = import.meta.url.startsWith('file:') && fileURLToPath(new URL('../../', import.meta.url));
const digest = /^[a-f0-9]{64}$/;
const address = /^G[A-Z2-7]{55}$/;
const roles = ['deployer', 'authority', 'sponsorA', 'sponsorB', 'treasury1', 'treasury2', 'treasury3'];
const network = 'Test SDF Network ; September 2015';
const requestLimit = 8 * 1024 * 1024;
const xdrLimit = 4 * 1024 * 1024;
const wasmLimit = 2 * 1024 * 1024;
const stellar = 'platform/testnet/stellar.mjs';
const authorization = 'platform/testnet/authorization.mjs';
const dispatch = 'platform/offline-dispatch.mjs';
const sdkPackage = 'tools/stellar/package.json';
const sdkLock = 'tools/stellar/package-lock.json';
const core = [stellar, authorization, dispatch, sdkPackage, sdkLock];
const refused = () => new Error('Private Testnet signer unavailable or refused the request.');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const text = (value, pattern) => typeof value === 'string' && pattern.test(value);
const b64 = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max &&
  value.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(value);
const contained = (root, path) => {
  const rest = relative(root, path);
  return rest !== '..' && !rest.startsWith('..\\') && !rest.startsWith('../') && !isAbsolute(rest);
};

function readBounded(path, max = 1024 * 1024) {
  const fd = openSync(path, 'r');
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size === 0 || stat.size > max) throw refused();
    const bytes = Buffer.allocUnsafe(stat.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length);
      if (!count) break;
      length += count;
    }
    if (length !== stat.size) throw refused();
    return bytes.subarray(0, length);
  } finally { closeSync(fd); }
}

function pin(path, expected, max) {
  if (!text(expected, digest)) throw refused();
  const bytes = readBounded(path, max);
  if (hash(bytes) !== expected) throw refused();
  return bytes;
}

function checkReview(review, reviewHash) {
  if (!text(reviewHash, digest) || !review || hash(JSON.stringify(review)) !== reviewHash ||
      review.exercise !== 'sponsor-routes' || review.network !== network || review.operator !== 'Shipyard' ||
      ![review.signerHash, review.bootstrapHash, review.executableHash].every(value => text(value, digest)) ||
      !Array.isArray(review.actions) || new Set(roles.map(name => review.roles?.[name])).size !== roles.length ||
      roles.some(name => !text(review.roles?.[name], address)) || Object.keys(review.roles).length !== roles.length) throw refused();
}
 

function identify(review, action) {
  if (typeof action?.obligation !== 'string') throw refused();
  const matches = review.actions.filter(candidate => candidate.obligation === action.obligation);
  if (matches.length !== 1 || JSON.stringify(matches[0]) !== JSON.stringify(action) ||
      !['upload', 'deploy', 'deposit', 'release'].includes(action.kind) || action.signer !== action.feePayer ||
      !text(action.signer, address)) throw refused();
  const role = roles.find(name => review.roles?.[name] === action.signer);
  if (!role) throw refused();
  return role;
}

function checkTime(review, action) {
  const now = Date.now();
  const issued = Date.parse(review.issuedAt);
  const expires = Date.parse(review.expiresAt);
  if (!Number.isFinite(issued) || !Number.isFinite(expires) || now < issued || now >= expires ||
      !text(action.minTime, /^\d{1,12}$/) || !text(action.maxTime, /^\d{1,12}$/) ||
      now < Number(action.minTime) * 1000 || now >= Number(action.maxTime) * 1000) throw refused();
}

export function projectRoot() {
  const system = process.env.SystemRoot;
  if (process.platform !== 'win32' || !text(system, /^[a-z]:[\\/]/i)) throw refused();
  return join(parse(system).root, 'Bagle-Orbit-W', 'testnet');
}

function privateLocation(path) {
  if (typeof path !== 'string' || !isAbsolute(path) || path.split(/[\\/]/).includes('..')) throw refused();
  const project = projectRoot();
  const full = resolve(path);
  if (!contained(project, full) || contained(checkout, full) || contained(full, checkout)) throw refused();
  return { full, project };
}

// Execute verified bytes instead of reopening a path after the pin check.
const loader = Buffer.from(`
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false, $true)
try {
  $path = [Console]::ReadLine()
  $expected = [Console]::ReadLine()
  if ([IO.FileInfo]::new($path).Length -gt 1048576) { throw 'Oversize script' }
  $bytes = [IO.File]::ReadAllBytes($path)
  $sha = [Security.Cryptography.SHA256]::Create()
  try { $actual = [BitConverter]::ToString($sha.ComputeHash($bytes)).Replace('-', '').ToLowerInvariant() } finally { $sha.Dispose() }
  if ($actual -cne $expected) { throw 'Script drift' }
  $script = [ScriptBlock]::Create([Text.UTF8Encoding]::new($false, $true).GetString($bytes))
  & $script -Mode Pipe -BootstrapHash $expected -SourceDirectory ([IO.Path]::GetDirectoryName($path))
} catch { exit 1 }
`, 'utf16le').toString('base64');

async function bridge(bootstrapHash, request, maxOutput) {
  const { SystemRoot } = process.env;
  projectRoot();
  const script = join(checkout, 'platform', 'testnet', 'identities.ps1');
  pin(script, bootstrapHash);
  const input = `${script}\n${bootstrapHash}\n${JSON.stringify(request)}\n`;
  if (Buffer.byteLength(input) > requestLimit) throw refused();
  const executable = join(SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const child = spawn(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', loader], {
    shell: false, windowsHide: true, cwd: SystemRoot, env: { SystemRoot },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  return new Promise((done, fail) => {
    const chunks = [];
    let length = 0;
    const abort = () => {
      clearTimeout(timeout);
      child.stdin.destroy();
      child.stdout.destroy();
      if (child.exitCode === null && child.signalCode === null) child.kill();
      fail(refused());
    };
    const timeout = setTimeout(abort, 30_000);
    child.once('error', abort);
    child.stdin.once('error', abort);
    child.stdout.once('error', abort);
    child.stdout.on('data', chunk => {
      if (length + chunk.length > maxOutput) abort();
      else { length += chunk.length; chunks.push(chunk); }
    });
    child.once('close', code => {
      clearTimeout(timeout);
      if (code !== 0) fail(refused());
      else done(Buffer.concat(chunks, length).toString('utf8'));
    });
    child.stdin.end(input, 'utf8');
  });
}

export async function assertPrivate(path, bootstrapHash) {
  const { full } = privateLocation(path);
  const expected = bootstrapHash ?? hash(readBounded(join(checkout, 'platform', 'testnet', 'identities.ps1')));
  if (await bridge(expected, { mode: 'check', directory: full }, 32) !== 'private\n') throw refused();
}

function assertClaim(project, review, action, reviewHash, txHash) {
  using db = new DatabaseSync(join(project, 'project.sqlite'), { readOnly: true });
  const matches = db.prepare(`
    SELECT op.action, op.claimed_at, run.grant_id, run.prepared_hash, run.expires_at, run.started_at
    FROM testnet_operation op JOIN testnet_run run ON op.grant_id = run.grant_id
    CROSS JOIN testnet_project project
    WHERE run.review_hash = ? AND run.network = ? AND run.anchor = ?
      AND project.singleton = 1 AND project.project_id = ? AND project.stopped = 0
      AND op.obligation = ? AND op.tx_hash = ? AND op.state = 'unknown' AND op.send_at IS NULL
  `).all(reviewHash, review.network, JSON.stringify(review.resetAnchor), review.projectId, action.obligation, txHash);
  const claim = matches[0];
  const now = Date.now();
  if (matches.length !== 1 || claim.action !== JSON.stringify(action) || !text(claim.prepared_hash, digest) ||
      !Number.isSafeInteger(claim.claimed_at) || !Number.isSafeInteger(claim.started_at) ||
      claim.started_at > claim.claimed_at || claim.claimed_at > now) throw refused();
  const claimExpires = Math.min(claim.expires_at, claim.started_at + 3_600_000);
  if (!Number.isSafeInteger(claimExpires) || claimExpires <= now) throw refused();
  return { grantId: claim.grant_id, preparedHash: claim.prepared_hash, claimExpires };
}

function signerInputs(review, reviewHash) {
  checkReview(review, reviewHash);
  const { full, project } = privateLocation(review.identityDir);
  const run = privateLocation(review.runDir).full;
  if (dirname(full) !== project || dirname(run) !== project || full === run ||
      [full, run].includes(join(project, 'decisions'))) throw refused();
  pin(fileURLToPath(import.meta.url), review.signerHash);
  for (const path of core) pin(join(checkout, path), review.files?.[path]);
  if (review.lockHash !== review.files[sdkLock]) throw refused();
  return { directory: full, run, node: process.execPath, signerHash: review.signerHash,
    nodeHash: review.executableHash };
}

export async function signerReady(review, reviewHash) {
  try {
    const inputs = signerInputs(review, reviewHash);
    const response = await bridge(review.bootstrapHash, {
      ...inputs, mode: 'ready', request: { review: JSON.stringify(review), reviewHash },
    }, 32);
    if (response !== 'ready\n') throw refused();
  } catch { throw refused(); }
}

export async function signTransaction(review, action, xdr, identityDir, reviewHash) {
  try {
    const inputs = signerInputs(review, reviewHash);
    const role = identify(review, action);
    const { full, project } = privateLocation(identityDir);
    if (full !== inputs.directory || !b64(xdr, xdrLimit)) throw refused();
    const bytes = action.kind === 'upload' ? pin(resolve(checkout, review.wasmPath), review.wasmHash, wasmLimit) : undefined;
    const { inspectUnsigned } = await import('./stellar.mjs');
    const txHash = await inspectUnsigned(review, action, xdr, bytes);
    if (!text(txHash, digest)) throw refused();
    await assertPrivate(project, review.bootstrapHash);
    checkTime(review, action);
    const claim = assertClaim(project, review, action, reviewHash, txHash);
    const response = await bridge(review.bootstrapHash, {
      ...inputs, mode: 'sign', role,
      request: { review: JSON.stringify(review), action: JSON.stringify(action), xdr, wasm: bytes?.toString('base64') ?? null,
        reviewHash, txHash, ...claim },
    }, xdrLimit + 1);
    const signed = response.slice(0, -1);
    if (!response.endsWith('\n') || !b64(signed, xdrLimit)) throw refused();
    return signed;
  } catch { throw refused(); }
}

function sdk(root, packageHash, lockHash) {
  pin(join(root, sdkPackage), packageHash);
  const lock = JSON.parse(pin(join(root, sdkLock), lockHash));
  if (lock.packages?.['node_modules/@stellar/stellar-sdk']?.version !== '17.4.0') throw refused();
  const modules = join(root, 'tools', 'stellar', 'node_modules');
  const require = createRequire(pathToFileURL(join(root, sdkPackage)));
  const entry = require.resolve('@stellar/stellar-sdk');
  if (realpathSync.native(modules) !== modules || !contained(join(modules, '@stellar', 'stellar-sdk'), entry) ||
      realpathSync.native(entry) !== entry) throw refused();
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const result = nextResolve(specifier, context);
      if (context.parentURL?.startsWith('file:') && contained(modules, fileURLToPath(context.parentURL)) &&
          !result.url.startsWith('node:')) {
        const path = fileURLToPath(result.url);
        if (!contained(modules, path) || realpathSync.native(path) !== path) throw refused();
      }
      return result;
    },
  });
  return require(entry);
}

async function readRequest() {
  const chunks = [];
  let length = 0;
  for await (const chunk of process.stdin) {
    length += chunk.length;
    if (length > requestLimit) throw refused();
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks, length);
  for (const chunk of chunks) chunk.fill(0);
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  finally { bytes.fill(0); }
}

async function pinnedImports(root, files, entry, dependencies = []) {
  const pinned = new Map([entry, ...dependencies].map(path => {
    const absolute = join(root, path);
    return [pathToFileURL(absolute).href, pin(absolute, files?.[path])];
  }));
  const loader = registerHooks({
    load(url, context, nextLoad) {
      const source = pinned.get(url);
      return source ? { format: 'module', source, shortCircuit: true } : nextLoad(url, context);
    },
  });
  try { return await import(pathToFileURL(join(root, entry)).href); }
  finally { loader.deregister(); }
}

function authorizeCurrent(authority, review, reviewHash, stop) {
  const project = projectRoot();
  const run = resolve(review.runDir);
  if (stop !== join(project, 'STOP') || dirname(run) !== project || run !== review.runDir ||
      lstatSync(stop, { throwIfNoEntry: false })) throw refused();
  const decisions = join(project, 'decisions');
  if (authority.readBytes(join(decisions, `${reviewHash}.signer.sha256`), 64).toString('ascii') !== reviewHash) throw refused();
  const trusted = authority.readBytes(join(decisions, `${reviewHash}.owner.sha256`), 64).toString('ascii');
  return authority.authorize(review, authority.readJson(join(run, 'prepared.json')), authority.readJson(join(run, 'grant.json')),
    authority.readJson(join(run, 'decision.json')), trusted, 'dispatch', Date.now());
}

function checkClaim(stop, review, action, request, grant) {
  if (typeof stop !== 'string' || lstatSync(stop, { throwIfNoEntry: false })) throw refused();
  const current = assertClaim(dirname(stop), review, action, request.reviewHash, request.txHash);
  if (current.claimExpires !== request.claimExpires || current.preparedHash !== request.preparedHash ||
      current.grantId !== request.grantId || current.grantId !== grant.id || current.preparedHash !== grant.preparedHash ||
      Date.parse(grant.expiresAt) < current.claimExpires || request.claimExpires <= Date.now() ||
      lstatSync(stop, { throwIfNoEntry: false })) throw refused();
}

// Called only by the fixed loader in identities.ps1, which executes pinned module bytes.
export async function signerChild(root, stop) {
  if (process.platform !== 'win32' || process.versions.node !== '26.13.1' ||
      !process.allowedNodeEnvironmentFlags.has('--allow-net') || !process.execArgv.includes('--permission') ||
      process.execArgv.some(arg => /^--allow-(?!fs-read=)/.test(arg)) ||
      !process.permission || process.execArgv.includes('--permission-audit') || process.execArgv.includes('--no-permission') ||
      ['net', 'fs.write', 'child', 'worker', 'addons', 'wasi', 'inspector', 'ffi', 'openssl.store']
        .some(scope => process.permission.has(scope))) throw refused();
  const request = await readRequest();
  if (request.mode === 'bootstrap' || request.mode === 'preflight') {
    const { Keypair } = sdk(root, request.packageHash, request.lockHash);
    if (request.mode === 'preflight') {
      if (typeof Keypair.random !== 'function') throw refused();
      process.stdout.write(`${new Uint8Array(32).toBase64()}\n`);
      return;
    }
    const identity = Keypair.random();
    const seed = identity.rawSecretKey();
    try { process.stdout.write(`${JSON.stringify({ account: identity.publicKey(), seed: seed.toBase64() })}\n`); }
    finally { seed.fill(0); }
    return;
  }
  const { mode, role, reviewHash, xdr, wasm, claimExpires, preparedHash } = request;
  if (!['ready', 'identity', 'claim', 'sign'].includes(mode) ||
      typeof request.review !== 'string' || hash(request.review) !== reviewHash) throw refused();
  const review = JSON.parse(request.review);
  checkReview(review, reviewHash);
  const authority = await pinnedImports(root, review.files, authorization, [dispatch]);
  const grant = authorizeCurrent(authority, review, reviewHash, stop);
  if (mode === 'ready') {
    pin(join(root, stellar), review.files?.[stellar]);
    sdk(root, review.files?.[sdkPackage], review.files?.[sdkLock]);
    process.stdout.write('ready\n');
    return;
  }
  if (!roles.includes(role)) throw refused();
  const action = mode === 'identity' ? null : JSON.parse(request.action);
  if (mode !== 'identity') {
    if (!Number.isSafeInteger(claimExpires) || claimExpires <= Date.now() || !text(preparedHash, digest) ||
        identify(review, action) !== role || !text(request.txHash, digest)) throw refused();
    checkTime(review, action);
    checkClaim(stop, review, action, request, grant);
    if (mode === 'claim') {
      process.stdout.write('claimed\n');
      return;
    }
  }
  if (!text(request.seed, /^[A-Za-z0-9+/]{43}=$/)) throw refused();
  const { Keypair, TransactionBuilder } = sdk(root, review.files?.[sdkPackage], review.files?.[sdkLock]);
  const seed = Buffer.from(request.seed, 'base64');
  request.seed = undefined;
  let key;
  try { key = Keypair.fromRawEd25519Seed(seed); }
  finally { seed.fill(0); }
  if (key.publicKey() !== review.roles[role]) throw refused();
  if (mode === 'identity') {
    process.stdout.write('identity\n');
    return;
  }
  if (!b64(xdr, xdrLimit)) throw refused();
  const { inspectUnsigned } = await pinnedImports(root, review.files, stellar);
  let bytes;
  if (action.kind === 'upload') {
    if (!b64(wasm, Math.ceil(wasmLimit / 3) * 4)) throw refused();
    bytes = Buffer.from(wasm, 'base64');
    if (bytes.length > wasmLimit || hash(bytes) !== review.wasmHash) throw refused();
  } else if (wasm !== null) throw refused();
  const txHash = await inspectUnsigned(review, action, xdr, bytes);
  const tx = TransactionBuilder.fromXDR(xdr, network);
  if (!text(txHash, digest) || txHash !== request.txHash || tx.hash().toString('hex') !== txHash ||
      tx.signatures.length !== 0 || key.publicKey() !== action.signer) throw refused();
  checkTime(review, action);
  checkClaim(stop, review, action, request, authorizeCurrent(authority, review, reviewHash, stop));
  tx.sign(key);
  process.stdout.write(`${tx.toXDR()}\n`);
}
