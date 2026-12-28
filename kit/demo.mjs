import { createServer } from 'node:http';
 import { lstatSync, readFileSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { createKit } from '@bagle/game-kit/server';
import { available } from './proof.mjs';

const types = { '.html': 'text/html; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.woff2': 'font/woff2' };
const council = resolve(import.meta.dirname, 'examples/council');

function mount(assets, prefix, directory, files) {
  for (const name of files) {
    const path = resolve(directory, name);
    if (!lstatSync(path).isFile()) throw new Error(`Expected a regular file: ${name}`);
    const resource = { type: types[extname(name)], bytes: readFileSync(path) };
    assets.set(prefix + name, resource);
    if (name === 'index.html') assets.set(prefix, resource);
  }
}

export function demo({ directory, checkout, storePath } = {}) {
  const assets = new Map();
  mount(assets, '/', directory ? resolve(directory) : council, ['index.html', 'client.mjs', 'game.mjs', 'council.css']);
  const capabilities = { local: available(), testnet: Boolean(checkout && available()) };
  const kit = createKit({ checkout, storePath });
  const server = createServer(async (req, res) => {
    const host = `127.0.0.1:${req.socket.localPort}`;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; object-src 'none'; img-src 'self' data:");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== `http://${host}`))
      return res.writeHead(403).end();
    try {
      if (req.method === 'GET') {
        if (req.url === '/bagle/v1/capabilities')
          return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(capabilities));
        const file = assets.get(req.url);
        if (file) return res.writeHead(200, { 'Content-Type': file.type }).end(file.bytes);
      }
      if (!await kit.handle(req, res) && !res.writableEnded) res.writeHead(404).end();
    } catch {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
  server.once('close', () => kit.close());
  return { server, capabilities };
}

export function launch(options) {
  const { server, capabilities } = demo(options);
  server.listen(48373, '127.0.0.1', () => {
    console.log('http://127.0.0.1:48373/ · Free guest play (this computer only)');
    console.log(`Local proof: ${capabilities.local ? 'available' : 'needs prover and parameters'} · Testnet: ${capabilities.testnet ? 'configured' : 'disabled'}`);
  });
  return server;
}

if (import.meta.main) launch({ directory: process.argv[2] });
