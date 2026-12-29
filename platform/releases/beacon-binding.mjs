import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomInt } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { beaconPins } from './beacon-pins.mjs';
import { requireThat, sha256 } from '../../kit/release-policy.mjs';

const executableSha256 = 'b1dd7d6ca3360af0a00dd9a87c4ae027abdeb786e0ce90c01007d534d79dd12c';
const trusted = new WeakMap();
const entry = 'beacon-entry.mjs';
const preview = 'beacon-preview.html';
const definition = Object.freeze({ runtime: 'managed-js', entry, preview });
const fixtureFiles = [entry, preview, 'beacon-game.mjs', 'room-protocol.mjs'];
const revisions = new Map([['1.0.0', 'beacon-v1.mjs'], ['1.0.1', 'beacon-v2.mjs']]);
const actions = new Set(['board', 'turn', 'denied', 'work', 'capacity', 'canary']);
const tenants = new Set(['alpha', 'beta']);
const responseLimit = 8192;

// A trial's in-memory storage has exactly one controller cursor table.
export function claimBeaconBinding(trial) {
  if (trial === undefined) return null;
  const binding = trusted.get(trial);
  requireThat(binding, 'isolation_unavailable');
  trusted.delete(trial);
  return binding;
}

async function executableDigest(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

function loopback(port, path, headers) {
  return new Promise((resolve, reject) => {
    const outgoing = request({ hostname: '127.0.0.1', port, path, method: 'GET', family: 4,
      agent: false, signal: AbortSignal.timeout(2000), headers });
    outgoing.once('error', reject);
    outgoing.once('response', async incoming => {
      try {
        let body = '';
        incoming.setEncoding('utf8');
        for await (const chunk of incoming) {
          body += chunk;
          if (Buffer.byteLength(body) > responseLimit) throw new Error('Beacon loopback response exceeded its bound');
        }
        resolve({ status: incoming.statusCode, body });
      } catch (error) {
        reject(error);
      }
    });
    outgoing.end();
  });
}

/** Start only the owner-approved Windows x64 standalone trial, using the retained binary. */
export async function startBeaconTrial(executable) {
  requireThat(process.platform === 'win32' && process.arch === 'x64', 'isolation_unavailable');
  requireThat(typeof executable === 'string' && isAbsolute(executable), 'isolation_unavailable');
  requireThat(await executableDigest(executable) === executableSha256, 'runtime_changed');

  const sources = new Map();
  for (const [name, { path, digest }] of Object.entries(beaconPins)) {
    // Match reviewed Git text bytes regardless of the Windows checkout's line-ending policy.
    const bytes = Buffer.from((await readFile(new URL(path, import.meta.url), 'utf8')).replaceAll('\r\n', '\n'));
    requireThat(sha256(bytes) === digest, 'fixture_changed');
    sources.set(name, bytes);
  }
  const candidates = new Map();
  for (const [version, revision] of revisions) {
    const files = [...fixtureFiles, revision].sort().map(path => ({
      bytes: sources.get(path).length, sha256: beaconPins[path].digest, path, visibility: path === preview ? 'public' : 'server',
    }));
    const manifest = { version, files, dependencies: [] };
    candidates.set(version, { manifest, json: JSON.stringify(manifest) });
  }

  const directory = await mkdtemp(join(tmpdir(), 'bagle-beacon-release-'));
  const nonce = randomBytes(24).toString('hex');
  const ready = randomBytes(24).toString('hex');
  const port = randomInt(49_152, 65_536);
  let child, closed, fault, stderr = '', closing;
  function close() {
    closing ??= (async () => {
      if (child) {
        child.kill();
        await closed;
      }
      await rm(directory, { recursive: true, force: true });
    })();
    return closing;
  }
  function runtimeError(message, cause) {
    return new Error(`Beacon workerd: ${message}${stderr ? `\n${stderr.replaceAll(nonce, '[trial nonce]')}` : ''}`, { cause });
  }
  try {
    const template = sources.get('beacon.capnp.in').toString();
    for (const [name, bytes] of sources) {
      if (name !== 'beacon.capnp.in' && name !== preview) await writeFile(join(directory, name), bytes, { flag: 'wx' });
    }
    await writeFile(join(directory, 'beacon.capnp'), template.replace('"127.0.0.1:PORT"', `"127.0.0.1:${port}"`)
      .replace('"NONCE"', `"${nonce}"`).replace('"READY"', `"${ready}"`), { flag: 'wx' });
    // SystemRoot is required by the Windows runtime; do not inherit application or proxy environment.
    child = spawn(executable, ['serve', '--experimental', 'beacon.capnp', 'beaconTrial'], {
      cwd: directory, env: { SystemRoot: process.env.SystemRoot }, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true, shell: false,
    });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
    child.once('error', error => { fault = error; });
    child.once('exit', (code, signal) => { fault = new Error(`exit ${code ?? signal}`); });
    closed = new Promise(resolve => child.once('close', resolve));

    const deadline = performance.now() + 5000;
    for (;;) {
      if (fault) throw runtimeError('did not start', fault);
      try {
        const { status, body } = await loopback(port, '/ready');
        if (status !== 200 || body !== ready) throw runtimeError('unexpected responder on the trial port');
        break;
      } catch (error) {
        if (error.code !== 'ECONNREFUSED') throw error;
        if (performance.now() >= deadline) throw runtimeError('did not listen on loopback', error);
        await delay(50);
      }
    }
  } catch (error) {
    await close();
    throw error;
  }

  const pending = new Set();
  const trial = Object.freeze({
    definition,
    candidate(version) {
      const candidate = candidates.get(version);
      requireThat(candidate, 'fixture_not_reviewed');
      const manifest = structuredClone(candidate.manifest);
      return { manifest, inputs: { files: Object.fromEntries(manifest.files.map(({ path }) => [path, Buffer.from(sources.get(path))])),
        dependencies: {} } };
    },
    close,
  });
  trusted.set(trial, Object.freeze({
    check(scope, project, manifest, json) {
      requireThat(scope.gameId === 'beacon' && tenants.has(scope.tenantId) && project.runtime === definition.runtime &&
        project.entry === entry && project.preview === preview && candidates.get(manifest.version)?.json === json, 'fixture_not_reviewed');
    },
    checkAction(action) { requireThat(actions.has(action), 'capability_denied'); },
    async invoke({ tenantId }, version, action, cursor, publish) {
      requireThat(!closing && !fault, 'isolation_unavailable');
      requireThat(!pending.has(tenantId), 'request_quota');
      pending.add(tenantId);
      try {
        const start = performance.now();
        const headers = { 'x-beacon-trial': nonce };
        if (cursor !== undefined) headers['x-beacon-cursor'] = cursor;
        const { status, body } = await loopback(port, `/beacon/${tenantId}/${version}/${action}`, headers);
        const elapsedMs = performance.now() - start;
        if (status !== 200 && !(action === 'capacity' && status === 413) && !(action === 'canary' && status === 503)) {
          throw runtimeError(`unexpected HTTP ${status} for ${tenantId}/${version}/${action}`);
        }
        const { proposed, ...reply } = JSON.parse(body);
        requireThat(proposed === undefined || (action === 'turn' && status === 200 && cursor === undefined &&
          typeof proposed === 'string' && /^[0-9a-f-]{36}$/.test(proposed)), 'artifact_changed');
        return publish({ ...reply, status, elapsedMs }, proposed);
      } finally {
        pending.delete(tenantId);
      }
    },
  }));
  return trial;
}
