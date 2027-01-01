import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { artifactRoot, verifyArtifactBytes } from '../local-artifacts.mjs';
import { runtime, verifiedBundle } from './conditional-build.mjs';
import { openObjectFixture } from './conditional-store-fixture.mjs';
import { exerciseWorkers } from './conditional-worker-trial.mjs';

// Private, externally approved operator only. Each process gets its own
// short-lived grants, separate disposable scratch DB and one acquisition.
async function start({ executable, config, url, objectToken, expiresAtMs, stamp, children, directories, stop, failure }) {
  const cwd = await mkdtemp(join(tmpdir(), 'bagle-conditional-'));
  directories.push(cwd);
  await mkdir(join(cwd, 'scratch'));
  const token = randomUUID(), playerToken = randomUUID();
  const env = { SystemRoot: process.env.SystemRoot, TEMP: cwd, TMP: cwd, BAGLE_OBJECT: objectToken,
    BAGLE_PLAYER: playerToken, BAGLE_CONTROL: token, BAGLE_CUT_URL: url, BAGLE_STAMP: stamp, BAGLE_EXPIRES: String(expiresAtMs) };
  if (stop.aborted || Date.now() >= expiresAtMs) throw new Error('Local worker authority expired.');
  const child = spawn(executable, ['serve', '--control-fd=1', '--socket-addr', 'room=127.0.0.1:0',
    '--directory-path', 'scratch=' + join(cwd, 'scratch'), config, 'local'],
  { env, cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  // `exit` does not guarantee stderr has drained. The final gate also
  // observes failures while both owned processes are being stopped.
  const closed = new Promise(resolve => child.once('close', resolve));
  children.push({ child, closed });
  const abort = () => failure.abort();
  child.once('error', abort);
  child.stderr.once('error', abort);
  child.stderr.once('data', abort);
  child.stderr.resume();
  const messages = createInterface({ input: child.stdout });
  const [line] = await Promise.race([
    once(messages, 'line', { signal: AbortSignal.timeout(15_000) }),
    closed.then(() => { throw new Error('Local Worker exited before listening.'); }),
  ]);
  const ready = JSON.parse(line);
  if (stop.aborted || ready.event !== 'listen' || ready.socket !== 'room' || !Number.isInteger(ready.port) ||
      ready.port < 1 || ready.port > 65535) {
    throw new Error('Unexpected private listener.');
  }
  const endpoint = new URL(url);
  endpoint.port = String(ready.port);
  endpoint.pathname = '/';
  return { url: endpoint.origin, token, playerToken };
}

export async function rehearseConditionalWorkers({ tools, directory, stamp, expiresAtMs, signal }) {
  if (process.platform !== 'win32' || process.arch !== 'x64' || process.version !== 'v26.13.1' ||
      !Number.isSafeInteger(expiresAtMs) || expiresAtMs <= Date.now() || expiresAtMs - Date.now() > 180_000 ||
      !(signal instanceof AbortSignal) || signal.aborted) throw new Error('Unsupported or expired local rehearsal.');
  const binaries = await artifactRoot(tools);
  await verifyArtifactBytes(binaries, [runtime]);
  const executable = join(binaries, runtime.file);
  const config = join(await verifiedBundle(directory, stamp), 'conditional.capnp');
  const tokens = [randomUUID(), randomUUID()];
  const store = await openObjectFixture({ tokens, expiresAtMs });
  const children = [], directories = [], leaders = [];
  const timeout = AbortSignal.timeout(Math.max(1, expiresAtMs - Date.now()));
  const failure = new AbortController();
  const stop = AbortSignal.any([timeout, signal, failure.signal]);
  const terminate = () => {
    for (const { child } of children) {
      if (child.exitCode === null && child.signalCode === null && !child.killed) child.kill();
    }
  };
  stop.addEventListener('abort', terminate, { once: true });
  let result;
  try {
    for (const objectToken of tokens) {
      stop.throwIfAborted();
      leaders.push(await start({ executable, config, url: store.url, objectToken, expiresAtMs, stamp, children, directories, stop, failure }));
    }
    stop.throwIfAborted();
    result = await exerciseWorkers({ leaders, store, expiresAtMs });
    if (stop.aborted || Date.now() >= expiresAtMs || children.some(({ child }) =>
      child.exitCode !== null || child.signalCode !== null)) throw new Error('Uncertain process state.');
  } finally {
    terminate();
    try {
      await Promise.all([store.close(), ...children.map(({ closed }) => closed)]);
      for (const path of directories) await rm(path, { recursive: true, force: true, maxRetries: 3 });
    } finally {
      stop.removeEventListener('abort', terminate);
    }
  }
  if (failure.signal.aborted) throw new Error('Unexpected worker diagnostic.');
  if (stop.aborted || Date.now() >= expiresAtMs) throw new Error('Local rehearsal expired.');
  return { ...result, stamp, runtime: runtime.sha256, localOnly: true };
}
