import { once } from 'node:events';
import { createServer } from 'node:http';
 import { existsSync, lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { createKit } from '@bagle/game-kit/server';
import { available } from './proof.mjs';

const types = { '.html': 'text/html; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.woff2': 'font/woff2' };
const council = resolve(import.meta.dirname, 'examples/council');
 const school = resolve(import.meta.dirname, '../examples/detention/school');
 const schoolFiles = [
   'index.html', 'arrival.css', 'style.css', 'chores.css', 'arrival.js', 'plan.js', 'walk.js', 'props.js',
   'stations.js', 'scenery.js', 'cast.js', 'chores.js', 'workshop.js', 'art.js', 'lab.js', 'greenhouse.js',
   'library.js', 'music.js', 'bell.js', 'foley.js', 'view.js', 'moves.js', 'notebook.js', 'play.js', 'guest.js',
   'fonts/atkinson-400.woff2', 'fonts/atkinson-700.woff2', 'fonts/bricolage-800.woff2',
   'licenses/atkinson-OFL.txt', 'licenses/bricolage-OFL.txt',
 ];
 
 async function bundleWallet() {
   const { build } = await import('esbuild');
   const result = await build({ entryPoints: [resolve(import.meta.dirname, 'wallet.mjs')],
     bundle: true, write: false, platform: 'browser', format: 'esm', minify: true, logLevel: 'silent' });
   return result.outputFiles[0].contents;
 }

function mount(assets, prefix, directory, files) {
  for (const name of files) {
    const path = resolve(directory, name);
    if (!lstatSync(path).isFile()) throw new Error(`Expected a regular file: ${name}`);
     const resource = { type: types[extname(name)] ?? 'text/plain; charset=utf-8', bytes: readFileSync(path) };
    assets.set(prefix + name, resource);
    if (name === 'index.html') assets.set(prefix, resource);
  }
}

export function demo({ directory, checkout, storePath } = {}) {
  const assets = new Map();
   const detention = !directory && existsSync(resolve(school, 'index.html')) && existsSync(resolve(import.meta.dirname, 'index.html'));
   mount(assets, detention ? '/council/' : '/', directory ? resolve(directory) : council,
     ['index.html', 'client.mjs', 'game.mjs', 'council.css']);
   if (detention) {
     mount(assets, '/', import.meta.dirname, ['index.html', 'index.css']);
     mount(assets, '/detention/', school, schoolFiles);
   }
   const local = available();
   const capabilities = { local, testnet: Boolean(checkout && local), detention };
   let wallet;
   if (checkout) {
     mount(assets, '/bagle/', import.meta.dirname, ['sign.html', 'sign.css', 'sign.mjs']);
     assets.set('/bagle/sign', assets.get('/bagle/sign.html'));
   }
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
         if (checkout && req.url === '/bagle/wallet.mjs') {
           wallet ??= bundleWallet();
           const body = await wallet;
           return res.writeHead(200, { 'Content-Type': types['.mjs'] }).end(body);
         }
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
  let closing;
  function close() {
    return closing ??= (async () => {
      const stopped = server.listening && new Promise((resolve, reject) =>
        server.close(error => error ? reject(error) : resolve()));
      if (stopped) server.closeAllConnections();
      await Promise.all([stopped, kit.close()]);
    })();
  }
  return { server, capabilities, close };
}

export async function listenDemo({ port = 0, ...options } = {}) {
  let app;
  try {
    app = demo(options);
    app.server.listen(port, '127.0.0.1');
    await once(app.server, 'listening');
    const origin = new URL('http://127.0.0.1');
    origin.port = app.server.address().port;
    return { ...app, url: origin.origin };
  } catch (error) {
    if (app) await app.close();
    else await options.checkout?.close?.();
    throw error;
  }
}

 async function configuredCheckout() {
   const { BAGLE_CONTRACT_ID: id, BAGLE_MAX_FEE_STROOPS: maxFeeStroops, BAGLE_RPC_URL: rpcUrl,
     BAGLE_EXPIRES_AT: expires, BAGLE_RELEASE_CONFIG: config } = process.env;
   if (!id) return;
   if (!config || !/^[1-9][0-9]*$/.test(maxFeeStroops) || !/^[1-9][0-9]{0,10}$/.test(expires))
     throw new Error('Testnet needs BAGLE_RELEASE_CONFIG, BAGLE_MAX_FEE_STROOPS and BAGLE_EXPIRES_AT.');
   const { loadRelease } = await import('./ledger.mjs');
   const pins = loadRelease(config);
   if (id !== pins?.contractId) throw new Error('Contract does not match the approved deployment.');
   const { createCheckout } = await import('@bagle/game-kit/checkout');
   mkdirSync('.bagle', { recursive: true, mode: 0o700 });
   return createCheckout({ storePath: resolve('.bagle/checkout.sqlite'), pins, rpcUrl, maxFeeStroops, expiresAt: Number(expires) });
 }
 
export async function launch({ directory } = {}) {
  const checkout = await configuredCheckout();
  const { server, capabilities, url } = await listenDemo({ port: 48373, directory, checkout });
  console.log(`${url}/ · Free guest play (this computer only)`);
  if (capabilities.detention) console.log('Detention: /detention/ · Night Council: /council/');
  console.log(`Local proof: ${capabilities.local ? 'available' : 'needs prover and parameters'} · Testnet: ${capabilities.testnet ? 'configured' : 'disabled'}`);
  return server;
}

 if (import.meta.main) await launch({ directory: process.argv[2] });
