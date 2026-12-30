import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { checkAll } from './check.mjs';
import { startPlay } from './play.mjs';

const native = process.argv[2] === '--proofs';
if (process.argv.length !== (native ? 3 : 2)) throw new Error('Usage: node entry/start.mjs [--proofs]');
const assets = new Map([['/', 'text/html'], ['/app.mjs', 'text/javascript'], ['/style.css', 'text/css']].map(([route, type]) =>
  [route, { type, bytes: readFileSync(new URL(route === '/' ? 'index.html' : route.slice(1), import.meta.url)) }]));
const play = await startPlay();
const reports = new Map();
let authority;
const server = createServer((req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
  if (req.method !== 'GET' || req.headers.host !== authority) return res.writeHead(403).end();
  if (req.url === '/session') {
    if (req.headers['x-bagle-view'] !== 'workspace') return res.writeHead(403).end();
    return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
      links: play.links, reports: [...reports.values()], finished,
    }));
  }
  const asset = assets.get(req.url);
  if (!asset) return res.writeHead(404).end();
  res.writeHead(200, { 'Content-Type': `${asset.type}; charset=utf-8` }).end(asset.bytes);
});
let finished = false;
const terminal = createInterface({ input: process.stdin });
const stop = () => terminal.close();
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
let checks;
try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  authority = `127.0.0.1:${server.address().port}`;
  console.log('Bagle Game Kit', new URL(`http://127.0.0.1:${server.address().port}`).href);
  console.log('allow <tab code> creator|operator|player|sponsor alpha [beta]  ·  export <project> <event>  ·  accounts <project>  ·  quit');
  checks = checkAll(report => reports.set(report.title, report), native).then(passed => {
    finished = true;
    console.log(passed ? 'All local checks passed.' : 'Incomplete checks. See workspace for details.');
  });
  for await (const line of terminal) {
    if (line.trim() === 'quit') break;
    await play.command(line);
  }
} finally {
  terminal.close();
  server.close();
  server.closeAllConnections();
  await Promise.all([checks, play.close()]);
}
