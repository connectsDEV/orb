import { execFile } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { requireThat, sha256 } from '../../kit/release-policy.mjs';

const openssl = 'C:/Program Files/Git/ucrt64/bin/openssl.exe';
const kit = new URL('../../kit/', import.meta.url);
const require = createRequire(new URL('package.json', kit));

export async function pinnedWs() {
  const lock = JSON.parse(await readFile(new URL('package-lock.json', kit), 'utf8'));
  const pin = lock.packages['node_modules/ws'];
  requireThat(pin.version === '8.23.4' && pin.integrity ===
    'sha512-fCvBW950sCPQdxt9hnxMvBNfEuoVX+yoX47AfFV1lrNkH2UVa51ek9M44MbNYqJ8yL6akB3JNdzSYGjeDv3DMw==' &&
    await realpath(require.resolve('ws/package.json')) === await realpath(new URL('node_modules/ws/package.json', kit)) &&
    require('ws/package.json').version === pin.version, 'ws_pin_changed');
  return require('ws');
}

async function checkPins() {
  requireThat(process.env.BAGLE_DEPLOY_TLS_TEST === '1' && process.version === 'v26.13.1' &&
    sha256(await readFile(process.execPath)) === 'f5109dc868ec38703ad8f305e0aceece717cb60d4889873f434017af4e96cccb' &&
    sha256(await readFile(openssl)) === '7ac505eb2e164fabcc9a7dd9acd1e1baba80e6c805167483adefc771430b6f15', 'trial_held');
  return pinnedWs();
}

export async function withPinnedTrial(work) {
  const { WebSocketServer } = await checkPins();
  const directory = await mkdtemp(join(tmpdir(), 'bagle-deploy-'));
  let tls;
  try {
    return await work(directory, WebSocketServer, async () => {
      requireThat(!tls, 'trial_held');
      tls = await ephemeralTLS(directory);
      return tls;
    });
  } finally {
    tls?.key.fill(0);
    await rm(directory, { recursive: true, force: true });
  }
}

async function ephemeralTLS(directory) {
  await promisify(execFile)(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', 'key.pem', '-out', 'cert.pem'], {
    cwd: directory, env: { SystemRoot: process.env.SystemRoot }, shell: false, windowsHide: true, timeout: 10000,
  });
  const keyPath = join(directory, 'key.pem'), certPath = join(directory, 'cert.pem');
  const key = await readFile(keyPath);
  try {
    const cert = await readFile(certPath, 'ascii');
    await unlink(keyPath);
    await unlink(certPath);
    return { key, cert };
  } catch (error) { key.fill(0); throw error; }
}
