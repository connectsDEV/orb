import { once } from 'node:events';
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
// payload and no persisted process IDs, URLs, credentials or project files.
function endpoint(channel) {
  const name = `bagle-preview-${channel}`;
  if (process.platform === 'win32') return `\\\\.\\pipe\\${name}`;
  return process.platform === 'linux' ? `\0${name}` : `/tmp/${name}`;
}

export async function previewStatus(project, { signal }) {
  const identity = await project.previewIdentity({ signal });
  if (!identity) return { status: 'unconfigured' };
  const socket = createConnection({ path: endpoint(identity.channel), signal });
  const timeout = setTimeout(() => socket.destroy(new Error('Timeout')), 1000);
  let digest = '';
  try {
    for await (const part of socket) {
      if (part.length + digest.length > 64) return { status: 'unavailable' };
      digest += part.toString('latin1');
    }
    if (!/^[0-9a-f]{64}$/.test(digest)) return { status: 'unavailable' };
    return { status: digest === identity.reviewId ? 'running' : 'stale' };
  } catch (error) {
    if (signal?.aborted) throw new ProjectError('Project inspection cancelled.');
    return { status: ['ENOENT', 'ECONNREFUSED'].includes(error.code) ? 'stopped' : 'unavailable' };
  } finally {
    clearTimeout(timeout);
    socket.destroy();
  }
}

export async function preview(directory) {
  const { channel, reviewId, scope, preview, files, assets } = await capturePreview(directory);
  console.log(JSON.stringify({ status: 'review', scope, preview, files, reviewId }));
  const approval = `preview ${reviewId}`;
  console.error(`Review the trusted public files. To serve this snapshot on loopback, type: ${approval}`);
  let line = '';
  let listener;
  let status;
  try {
    for await (const chunk of process.stdin) {
      if (listener) return;
      if (line.length + chunk.length > approval.length + 2) break;
      line += chunk.toString('latin1');
      if (!line.includes('\n')) continue;
      if (line !== `${approval}\n` && line !== `${approval}\r\n`) break;
      listener = await listenPreview(files, preview, path => assets[path]);
      status = ipcServer(socket => {
        socket.on('error', () => socket.destroy());
        socket.setTimeout(1000, () => socket.destroy());
        socket.end(reviewId);
      });
      status.maxConnections = releaseDefaults.concurrent;
      try {
        await once(status.listen(endpoint(channel)), 'listening');
      } catch {
        throw new ProjectError('Preview status unavailable. Stop any existing preview for this directory and retry.');
      }
      console.log(JSON.stringify({ status: 'running', reviewId, url: listener.url }));
      console.error('Open the URL locally. Press Enter to stop.');
    }
    if (!listener) throw new ProjectError('Preview cancelled. Review the snapshot and enter the exact approval line.');
  } finally {
    if (status?.listening) status.close();
    await listener?.close();
  }
}
