import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, closeSync, constants, createReadStream, fstatSync, openSync, readFileSync, readSync } from 'node:fs';
import { isAbsolute, normalize, resolve } from 'node:path';
import { StrKey } from '@stellar/stellar-sdk';
import { describeOtari } from '../sponsor/otari.mjs';
import { createChannelOps, deriveChannelInstance } from './channel-ops.mjs';

const SHA256 = /^[0-9a-f]{64}$/;
const REVISION = /^[0-9a-f]{40}$/;
const ID = /^[0-9a-f]{32}$/;
const SIGNATURE = /^[0-9a-f]{128}$/i;
const MAX_I128 = (1n << 127n) - 1n;
const MAX_U64 = (1n << 64n) - 1n;
const MAX_U32 = (1n << 32n) - 1n;
const MAX_CREDENTIAL = 16 * 1024;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const crew = new URL('../../games/ship/crew/crew.json', import.meta.url);
const checkout = new URL('../../', import.meta.url);
const matches = (value, pattern) => typeof value === 'string' && pattern.test(value);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const exact = (value, fields) => object(value) && Object.keys(value).length === fields.length &&
  fields.every(field => Object.hasOwn(value, field));

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function decimal(value, max, minimum = 1n) {
  if (typeof value !== 'string' || value.length > max.toString().length || !/^(0|[1-9][0-9]*)$/.test(value)) return false;
  const amount = BigInt(value);
  return amount >= minimum && amount <= max;
}

function parse(bytes) {
  const text = utf8.decode(bytes);
  const value = JSON.parse(text);
  // JSON.parse validates syntax but erases duplicate keys. Check decoded key names,
  // including escaped spellings, within each object before trusting the result.
  const objects = [];
  for (const [token, string, key] of text.matchAll(/("(?:[^"\\]|\\[\s\S])*")\s*(:)?|[{}]/g)) {
    if (token === '{') objects.push(new Set());
    else if (token === '}') objects.pop();
    else if (key) {
      const fields = objects.at(-1);
      const name = JSON.parse(string);
      if (fields.has(name)) throw new Error('Duplicate JSON field.');
      fields.add(name);
    }
  }
  return value;
}

function signerShape(value) {
  return exact(value, ['executable', 'sha256']) && typeof value.executable === 'string' &&
    !value.executable.includes('\0') && isAbsolute(value.executable) &&
    normalize(value.executable) === resolve(value.executable) && matches(value.sha256, SHA256);
}

function validRpc(value) {
  if (typeof value !== 'string' || !/^https:\/\//i.test(value) || /[\s\u0000-\u001f\u007f\\?#]/u.test(value)) return false;
  const url = new URL(value);
  return url.protocol === 'https:' && !url.username && !url.password;
}

function readApprovedJson(path, digest) {
  if (!matches(digest, SHA256)) throw new Error();
  const { fd } = openRegular(path);
  let bytes;
  try { bytes = readFileSync(fd); }
  finally { closeSync(fd); }
  if (sha256(bytes) !== digest) throw new Error();
  return parse(bytes);
}

export function readConfig(path, digest) {
  try {
    const config = readApprovedJson(path, digest);
    if (!exact(config, ['purpose', 'candidateRevision', 'rpc', 'pins', 'routes', 'allowedSources', 'depositStroops', 'salt',
      'name', 'seatId', 'expiresAt', 'otari', 'signer'])) throw new Error();
    const { purpose, candidateRevision, rpc, pins, routes, allowedSources, depositStroops, salt, name, seatId,
      expiresAt, otari, signer } = config;
    if ((purpose !== 'meter' && purpose !== 'match') || !matches(candidateRevision, REVISION) || !validRpc(rpc) ||
        !matches(salt, SHA256) || !decimal(depositStroops, MAX_I128) || typeof name !== 'string' || !name.trim() ||
        name.length > 80 || /[\p{Cc}\p{Cf}]/u.test(name) || !Number.isSafeInteger(expiresAt) || expiresAt <= 0 ||
        !signerShape(signer)) throw new Error();
    if (!exact(pins, ['networkPassphrase', 'resetAnchor', 'xlmSac', 'receivingContract', 'authority', 'receiverCodeHash',
      'campaignId', 'routeId', 'releaseId', 'instance', 'codeHash', 'treasury', 'recipient', 'commitmentPublicKey',
      'refundDelay', 'capStroops']) || !exact(pins.resetAnchor, ['ledger', 'ledgerHash']) ||
      !decimal(pins.resetAnchor.ledger, MAX_U32) || !matches(pins.resetAnchor.ledgerHash, SHA256) ||
      !matches(pins.receiverCodeHash, SHA256) || !matches(pins.campaignId, ID)) throw new Error();
    createChannelOps(pins);
    if (BigInt(pins.capStroops) > BigInt(depositStroops) || deriveChannelInstance(pins, salt) !== pins.instance) throw new Error();
    if (!Array.isArray(routes) || routes.length !== 2 || !routes.every(route => exact(route, ['routeId', 'campaignId', 'treasury']) &&
      decimal(route.routeId, MAX_U64, 0n) && matches(route.campaignId, ID) && typeof route.treasury === 'string' &&
      StrKey.isValidEd25519PublicKey(route.treasury))) {
      throw new Error();
    }
    const [a, b] = routes;
    if (a.routeId !== pins.routeId || a.campaignId !== pins.campaignId || a.treasury !== pins.treasury ||
        b.routeId === a.routeId || b.campaignId === a.campaignId ||
        [a.treasury, pins.authority, pins.recipient, StrKey.encodeEd25519PublicKey(Buffer.from(pins.commitmentPublicKey, 'hex'))]
          .includes(b.treasury)) throw new Error();
    if (!Array.isArray(allowedSources) || !allowedSources.length || new Set(allowedSources).size !== allowedSources.length ||
        !allowedSources.every(source => typeof source === 'string' &&
          (StrKey.isValidEd25519PublicKey(source) || StrKey.isValidContract(source)))) throw new Error();
    if (!exact(otari, [Object.hasOwn(otari ?? {}, 'port') ? 'port' : 'origin', 'provider', 'model', 'servedModel',
      'maximumPromptTokens', 'maximumOutputTokens', 'framingTokens', 'timeoutMs'])) throw new Error();
    describeOtari(otari);
    if (!JSON.parse(readFileSync(crew, 'utf8')).cast.some(member => member.id === seatId)) throw new Error();
    return config;
  } catch {
    throw new Error('Invalid or unapproved operator configuration.');
  }
}

export function readRecovery(configDigest, releaseId) {
  try {
    if (!matches(configDigest, SHA256) || !matches(releaseId, ID)) throw new Error();
    const approval = readApprovedJson(process.env.BAGLE_RECOVERY_FILE, process.env.BAGLE_RECOVERY_SHA256);
    if (!exact(approval, ['purpose', 'configSha256', 'releaseId', 'expiresAt']) || approval.purpose !== 'recovery' ||
        approval.configSha256 !== configDigest || approval.releaseId !== releaseId ||
        !Number.isSafeInteger(approval.expiresAt) || approval.expiresAt <= Date.now()) throw new Error();
    return approval;
  } catch {
    throw new Error('Missing, invalid or expired recovery approval.');
  }
}

function processEnvironment() {
  const { SystemRoot, TEMP, TMP } = process.env;
  return { SystemRoot, TEMP, TMP };
}

export function reviewedCheckout(candidateRevision) {
  try {
    if (!matches(candidateRevision, REVISION)) throw new Error();
    const roots = ['games', 'src', 'tools', 'contracts'];
    const git = args => execFileSync('git', ['-c', 'core.fsmonitor=false', ...args], { cwd: checkout, encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, env: { ...processEnvironment(), PATH: process.env.PATH,
        GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' } });
    if (git(['rev-parse', '--verify', 'HEAD']).trim() !== candidateRevision || git(['status', '--porcelain=v1',
      '--untracked-files=no', '--ignore-submodules=none', '--', ...roots]) ||
      /^[a-zS] /m.test(git(['ls-files', '-v', '--', ...roots]))) throw new Error();
  } catch {
    throw new Error('Reviewed checkout is unavailable or changed.');
  }
}

function openRegular(path) {
  // A FIFO must not block the operator on an untrusted credential or executable path.
  const fd = openSync(path, constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NONBLOCK));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error();
    return { fd, size: stat.size };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

function openSigner(signer) {
  if (!signerShape(signer)) throw new Error();
  accessSync(signer.executable, constants.X_OK);
  const { fd, size } = openRegular(signer.executable);
  if (size > 0) return fd;
  closeSync(fd);
  throw new Error();
}

export function checkSigner(signer) {
  try {
    const fd = openSigner(signer);
    try {
      const hash = createHash('sha256');
      const buffer = Buffer.allocUnsafe(64 * 1024);
      let size;
      while ((size = readSync(fd, buffer)) > 0) hash.update(buffer.subarray(0, size));
      if (hash.digest('hex') !== signer.sha256) throw new Error();
    } finally {
      closeSync(fd);
    }
  } catch {
    throw new Error('Approved signer unavailable.');
  }
}

function credential(bytes) {
  const value = parse(bytes);
  if (!exact(value, ['challenge', 'payload']) || !exact(value.challenge, ['id', 'method', 'intent', 'request']) ||
      !exact(value.challenge.request, ['amount', 'channel', 'externalId', 'methodDetails']) ||
      !exact(value.challenge.request.methodDetails, ['reference', 'network', 'cumulativeAmount']) ||
      !exact(value.payload, ['action', 'amount', 'signature']) || value.payload.action !== 'voucher' ||
      !decimal(value.payload.amount, MAX_I128) || !matches(value.payload.signature, SIGNATURE)) throw new Error();
  return value;
}

export function readCredential(path) {
  try {
    const { fd, size } = openRegular(path);
    try {
      if (!size || size > MAX_CREDENTIAL) throw new Error();
      const bytes = Buffer.allocUnsafe(size + 1);
      let offset = 0;
      while (offset < bytes.length) {
        const count = readSync(fd, bytes, offset, bytes.length - offset);
        if (!count) break;
        offset += count;
      }
      if (offset !== size) throw new Error();
      return credential(bytes.subarray(0, size));
    } finally {
      closeSync(fd);
    }
  } catch {
    throw new Error('Invalid or unavailable signer credential.');
  }
}

export async function authorize(signer, request, signal) {
  const unresolved = () => new Error('Signer authorization unresolved.');
  if (!(signal instanceof AbortSignal) || signal.aborted) throw unresolved();
  // Recheck immediately before handoff, without blocking game or operator Stop
  // on an executable that takes time to read.
  try {
    const hash = createHash('sha256');
    const fd = openSigner(signer);
    for await (const chunk of createReadStream(null, { fd, signal })) hash.update(chunk);
    if (hash.digest('hex') !== signer.sha256) throw new Error();
  } catch {
    if (signal.aborted) throw unresolved();
    throw new Error('Approved signer unavailable.');
  }
  let child;
  let line;
  try {
    line = JSON.stringify(request) + '\n';
    if (signal.aborted) throw unresolved();
    child = spawn(signer.executable, [], { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
      env: processEnvironment() });
  } catch {
    throw unresolved();
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let length = 0;
    let done = false;
    function settle(value) {
      if (done) return;
      done = true;
      signal.removeEventListener('abort', fail);
      if (value === undefined) {
        child.stdin.destroy();
        child.stdout.destroy();
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        reject(unresolved());
      } else resolve(value);
    }
    const fail = () => settle(undefined);
    for (const emitter of [child, child.stdin, child.stdout]) emitter.on('error', fail);
    child.stdout.on('data', chunk => {
      length += chunk.length;
      if (length > MAX_CREDENTIAL) fail();
      else chunks.push(chunk);
    });
    child.once('close', code => {
      if (done) return;
      if (code !== 0 || signal.aborted) return fail();
      try {
        settle(credential(chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, length)));
      } catch {
        fail();
      }
    });
    signal.addEventListener('abort', fail, { once: true });
    if (signal.aborted) fail();
    else child.stdin.end(line, 'utf8');
  });
}
