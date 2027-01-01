import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { join } from 'node:path';
import { artifactRoot, requirePlainPath } from '../../local-artifacts.mjs';
import { CIRCUIT_DIGESTS, SDK_COMMIT } from '../policy.mjs';

const digest = (data, encoding = 'hex') => createHash('sha256').update(data).digest(encoding);
const files = ['client.mjs', 'capture.mjs', 'policy.mjs', 'snapshot-events.mjs', 'lab/identity.mjs', 'lab/shell.mjs',
  'lab/document.mjs', 'lab/profile.mjs', 'lab/prove.mjs', 'lab/style.css'];
const check = ok => { if (!ok) throw new Error('Unreviewed local wallet inputs.'); };

async function read(root, name, pin) {
  const parts = name.split('/');
  let path = root;
  for (const [i, part] of parts.entries()) {
    check(/^[a-zA-Z0-9_.@-]+$/.test(part) && part !== '.' && part !== '..');
    path = join(path, part);
    await requirePlainPath(path, i !== parts.length - 1);
  }
  const data = readFileSync(path);
  check(digest(data) === pin);
  return data;
}

function shell(role) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Bagle · Private wallet</title>
    <meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/wallet/lab/style.css"></head>
    <body data-role="${role}" data-phase="opening"><main><header>Bagle Game Kit <span>Unaudited · Local experiment</span></header>
    <h1>Wallet</h1><p>One test token · Two holders · One read-only auditor</p>
    <section><output>Waiting for approved wallet history</output><p role="status">Opening isolated profile…</p>
    <button disabled>Waiting for the operator</button></section>
    <p>Synthetic test units only. The auditor can inspect both holders’ activity. Identities, metadata, deposits and withdrawals are visible.</p>
    <blockquote></blockquote></main><iframe title="Local SDK" hidden src="/document"></iframe>
    <script type="module" src="/wallet/lab/shell.mjs"></script></body></html>`;
}

// Hooks must decide synchronously. A late or rejected promise must neither
// authorize a request nor leak controller arguments through an unhandled error.
function approved(hook, path) {
  try {
    const decision = hook(path);
    if (decision === true) return true;
    if (decision instanceof Promise) decision.catch(() => {});
    return false;
  } catch {
    return false;
  }
}

// No server-side wallet state and no operation endpoints. The operator supplies
// an independently reviewed bundle, not a URL or an installed browser extension.
export async function openLabSite({ directory, reviewSha256, circuits, role, sourceSha256, admit, stop }) {
  check(typeof admit === 'function' && typeof stop === 'function');
  check(['a','b','auditor','control'].includes(role));
  const holder = role === 'a' || role === 'b';
  const root = await artifactRoot(directory);
  const metadata = JSON.parse(await read(root, 'review.json', reviewSha256));
  check(metadata.schema === 5 && metadata.sdkCommit === SDK_COMMIT && metadata.purpose === 'one-offline-register-test');
  const assets = new Map();
  const add = (path, bytes) => {
    check(!assets.has(path));
    assets.set(path, bytes);
  };
  for (const [name, entry] of Object.entries(metadata.files)) {
    if (!entry.served || !/^(?:sdk\/|vendor\/|crs\/|stellar-facade\.mjs$)/.test(name)) continue;
    if (!holder && /^(?:crs\/|vendor\/bb(?:-wasm)?\/)/.test(name)) continue;
    add('/' + name, await read(root, name, entry.sha256));
  }
  if (holder) {
    const base = await artifactRoot(circuits);
    for (const name of ['register','transfer','withdraw']) {
      for (const file of [`${name}.json`, `vks/${name}.vk.bin`]) {
        add('/circuits/' + file, await read(base, file, CIRCUIT_DIGESTS[file]));
      }
    }
  }
  const sources = files.map(name => [name, readFileSync(new URL('../' + name, import.meta.url))]);
  check(digest(JSON.stringify(sources.map(([name, bytes]) => [name, digest(bytes)]))) === sourceSha256);
  for (const [name, bytes] of sources) {
    if (holder || name !== 'lab/prove.mjs') add('/wallet/' + name, bytes);
  }
  const imports = JSON.stringify({ imports: metadata.importMap });
  const stellar = '/vendor/stellar--stellar-sdk/dist/stellar-sdk.min.js';
  check(!imports.includes('<') && metadata.controllerClassicScript === stellar && assets.has(stellar));
  add('/', shell(role));
  add('/document', `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Private SDK</title>
    <script type="importmap">${imports}</script><script src="${stellar}"></script></head>
    <body data-role="${role}"><script type="module" src="/wallet/lab/document.mjs"></script></body></html>`);
  const common = { 'Cache-Control': 'no-store', 'Cross-Origin-Embedder-Policy': 'require-corp',
    'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Resource-Policy': 'same-origin',
    'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };
  const policy = `default-src 'none'; style-src 'self'; script-src 'self' 'sha256-${digest(imports, 'base64')}' 'wasm-unsafe-eval'; ` +
    `connect-src 'self'; worker-src ${holder ? "'self'" : "'none'"}; frame-src 'self'; base-uri 'none'; form-action 'none'; `;
  let refused = false, requests = 0;
  const origin = () => `http://127.0.0.1:${server.address().port}`;
  const server = createServer({ requestTimeout: 10_000 }, (req, res) => {
    const hostname = `127.0.0.1:${server.address().port}`;
    const path = req.url;
    if (req.socket.remoteAddress !== '127.0.0.1' || req.headers.host !== hostname || req.method !== 'GET' ||
        (req.headers.origin && req.headers.origin !== origin()) || req.headers.cookie || req.headers.authorization ||
        req.headers['proxy-authorization'] || refused || (!assets.has(path) && path !== '/favicon.ico') || !approved(admit, path)) {
      res.writeHead(403, common).end();
      if (!refused) {
        refused = true;
        approved(stop);
      }
      return;
    }
    if (path === '/favicon.ico') return res.writeHead(204, common).end();
    requests++;
    const html = path === '/' || path === '/document';
    const type = html ? 'text/html; charset=utf-8' : path.endsWith('.css') ? 'text/css' : /\.m?js$/.test(path) ? 'text/javascript' :
      path.endsWith('.wasm') ? 'application/wasm' : path.endsWith('.json') ? 'application/json' : 'application/octet-stream';
    res.writeHead(200, { ...common, 'Content-Type': type,
      'Content-Security-Policy': policy + `frame-ancestors ${path === '/document' ? "'self'" : "'none'"}` }).end(assets.get(path));
  });
  server.listen({ host: '127.0.0.1', port: 0, exclusive: true });
  await once(server, 'listening');
  return { url: origin() + '/', paths: [...assets.keys()],
    close: async () => {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
      return { requests, refused };
    } };
}
