import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { lstat, mkdtemp, opendir, rename, rmdir, unlink } from 'node:fs/promises';
import { createServer as httpServer } from 'node:http';
import { createConnection, createServer as ipcServer } from 'node:net';
import { extname } from 'node:path';
import { capturePreview, ProjectError } from './project.mjs';
import { releaseDefaults, sha256 } from './release-policy.mjs';

const host = '127.0.0.1';
const types = new Map([
  ['.html', 'text/html; charset=utf-8'], ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'], ['.css', 'text/css; charset=utf-8'],
  ['.svg', 'image/svg+xml'], ['.png', 'image/png'], ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'], ['.webp', 'image/webp'], ['.woff2', 'font/woff2'],
]);
const headers = {
  'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin', 'Cross-Origin-Opener-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; connect-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; worker-src 'none'",
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
};

// Only exact validated manifest names reach the reader, never request paths.
export async function listenPreview(files, preview, read) {
  const routes = new Map();
  for (const file of files) {
    if (file.visibility === 'public' && types.has(extname(file.path))) routes.set(`/${file.path}`, file);
  }
  if (!routes.has(`/${preview}`) || !preview.endsWith('.html')) throw new ProjectError('Expected a public HTML preview.');
  const server = httpServer({ requestTimeout: 5000, headersTimeout: 5000 }, async (req, res) => {
    const refuse = code => res.writeHead(code, headers).end();
    const site = req.headers['sec-fetch-site'];
    if (req.headers.host !== authority || (req.headers.origin !== undefined && req.headers.origin !== origin) ||
        (site !== undefined && site !== 'none' && site !== 'same-origin')) return refuse(403);
    if (req.method !== 'GET' && req.method !== 'HEAD') return refuse(405);
    const file = routes.get(req.url);
    if (!file) return refuse(404);
    let bytes;
    try {
      bytes = await read(file.path);
      if (!(bytes instanceof Uint8Array) || bytes.length !== file.bytes || sha256(bytes) !== file.sha256) return refuse(503);
    } catch {
      return refuse(503);
    }
    res.writeHead(200, { ...headers, 'Content-Type': types.get(extname(file.path)), 'Content-Length': bytes.length });
    res.end(req.method === 'HEAD' ? undefined : bytes);
  });
  server.maxConnections = releaseDefaults.concurrent;
  server.setTimeout(10_000);
  await once(server.listen(0, host), 'listening');
  const authority = `${host}:${server.address().port}`;
  const origin = `http://${host}:${server.address().port}`;
  return {
    url: `${origin}/${preview}`,
    close: () => new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    }),
  };
}

// Local IPC only. No address from the project or tool arguments, no request
// payload and no persisted URLs, credentials or project files.
const filesystemIPC = !['linux', 'win32'].includes(process.platform);
const unavailable = 'Preview status unavailable. Stop any existing preview for this directory and retry.';

function endpoint(channel) {
  const name = `bagle-preview-${channel}`;
  if (process.platform === 'win32') return `\\\\.\\pipe\\${name}`;
  if (process.platform === 'linux') return `\0${name}`;
  // Keep the directory plus a per-run UUID below Unix socket path limits.
  return `/tmp/bagle-${channel.slice(0, 40)}`;
}

async function publishedSocket(directory) {
  const info = await lstat(directory);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077)) throw new ProjectError(unavailable);
  const entries = await opendir(directory);
  try {
    const entry = await entries.read();
    if (!entry) return null;
    const match = /^([1-9]\d{0,9})-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.exec(entry.name);
    if (!match || Number(match[1]) > 0x7fffffff || await entries.read()) throw new ProjectError(unavailable);
    const path = `${directory}/${entry.name}`;
    const socket = await lstat(path);
    if (!socket.isSocket() || socket.uid !== info.uid || socket.nlink !== 1) throw new ProjectError(unavailable);
    return { path, pid: Number(match[1]) };
  } finally {
    await entries.close();
  }
}

async function observe(path, reviewId, signal) {
  const socket = createConnection({ path, signal });
  const timeout = setTimeout(() => socket.destroy(new Error('Timeout')), 1000);
  let digest = '';
  try {
    for await (const part of socket) {
      if (part.length + digest.length > 64) return { status: 'unavailable' };
      digest += part.toString('latin1');
    }
    if (!/^[0-9a-f]{64}$/.test(digest)) return { status: 'unavailable' };
    return { status: digest === reviewId ? 'running' : 'stale' };
  } catch (error) {
    if (signal?.aborted) throw new ProjectError('Project inspection cancelled.');
    if (error.code === 'ECONNREFUSED') return { status: 'stopped' };
    throw error;
  } finally {
    clearTimeout(timeout);
    socket.destroy();
  }
}

export async function previewStatus(project, { signal }) {
  const identity = await project.previewIdentity({ signal });
  if (!identity) return { status: 'unconfigured' };
  const address = endpoint(identity.channel);
  try {
    const path = filesystemIPC ? (await publishedSocket(address))?.path : address;
    return path ? await observe(path, identity.reviewId, signal) : { status: 'stopped' };
  } catch (error) {
    if (signal?.aborted) throw new ProjectError('Project inspection cancelled.');
    return { status: error.code === 'ENOENT' ? 'stopped' : 'unavailable' };
  }
}

async function publish(channel, reviewId) {
  const server = ipcServer(socket => {
    socket.on('error', () => socket.destroy());
    socket.setTimeout(1000, () => socket.destroy());
    socket.end(reviewId);
  });
  server.maxConnections = releaseDefaults.concurrent;
  const address = endpoint(channel);
  let staging, published;
  async function close() {
    if (server.listening) await new Promise(resolve => server.close(resolve));
    if (published) {
      await unlink(published);
      // A competing start can already have replaced the now-empty directory.
      try {
        await rmdir(address);
      } catch (error) {
        if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
      }
    }
    if (staging) await rmdir(staging);
  }
  try {
    if (filesystemIPC) {
      // Publish only *after* listen succeeds. A refused connection then means
      // an interrupted run, not a live socket between bind and listen. Only
      // that run's unique name may be removed; rename cannot replace a
      // non-empty directory even if two developers race to recover it.
      staging = await mkdtemp('/tmp/bagle-preview-');
      const id = `${process.pid}-${randomUUID()}`;
      await once(server.listen(`${staging}/${id}`), 'listening');
      let previous;
      try {
        previous = await publishedSocket(address);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      if (previous) {
        // A live or ambiguous owner (including PID reuse) wins even if the
        // socket refused a connection under load. Signal 0 only checks existence.
        try {
          process.kill(previous.pid, 0);
          throw new ProjectError(unavailable);
        } catch (error) {
          if (error.code !== 'ESRCH') throw error;
        }
        if ((await observe(previous.path, reviewId)).status !== 'stopped') throw new ProjectError(unavailable);
        await unlink(previous.path);
      }
      await rename(staging, address);
      published = `${address}/${id}`;
      staging = undefined;
    } else {
      await once(server.listen(address), 'listening');
    }
    return close;
  } catch {
    await close();
    throw new ProjectError(unavailable);
  }
}

export async function preview(directory) {
  const { channel, reviewId, scope, preview, files, assets } = await capturePreview(directory);
  console.log(JSON.stringify({ status: 'review', scope, preview, files, reviewId }));
  const approval = `preview ${reviewId}`;
  console.error(`Review the trusted public files. To serve this snapshot on loopback, type: ${approval}`);
  let line = '';
  let listener;
  let closeStatus;
  let stopping = false;
  const stop = () => {
    stopping = true;
    process.stdin.destroy();
  };
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const signal of signals) process.on(signal, stop);
  try {
    for await (const chunk of process.stdin) {
      if (listener) return;
      if (line.length + chunk.length > approval.length + 2) break;
      line += chunk.toString('latin1');
      if (!line.includes('\n')) continue;
      if (line !== `${approval}\n` && line !== `${approval}\r\n`) break;
      listener = await listenPreview(files, preview, path => assets[path]);
      closeStatus = await publish(channel, reviewId);
      if (stopping) return;
      console.log(JSON.stringify({ status: 'running', reviewId, url: listener.url }));
      console.error('Open the URL locally. Press Enter to stop.');
    }
    if (!listener) throw new ProjectError('Preview cancelled. Review the snapshot and enter the exact approval line.');
  } catch (error) {
    if (!stopping || error.code !== 'ERR_STREAM_PREMATURE_CLOSE') throw error;
  } finally {
    try {
      await Promise.all([listener?.close(), closeStatus?.()]);
    } finally {
      for (const signal of signals) process.off(signal, stop);
    }
  }
}
