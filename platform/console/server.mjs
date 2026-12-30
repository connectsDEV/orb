import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { check, decode, fields, record } from '../room/protocol.mjs';
import { openStudio } from '../releases/trusted-preview.mjs';
import { openProject } from './project.mjs';

const assets = new Map([['/', 'text/html'], ['/desk.css', 'text/css'], ['/desk.mjs', 'text/javascript']].map(([route, mime]) =>
  [route, { mime, body: readFileSync(new URL(route === '/' ? 'index.html' : route.slice(1), import.meta.url)) }]));
const lifetime = 15 * 60_000;
const reasons = new Map([
  ['malformed', 400], ['forbidden', 403], ['expired', 403], ['restart_required', 410], ['closed', 409], ['conflict', 409], ['stale', 409],
  ['unavailable', 409], ['invalid_transition', 409], ['draining', 409], ['pending_effect', 409], ['not_found', 404],
]);

// The terminal approves the opaque challenge visible in a specific tab. Neither a
// project name nor the challenge is an HTTP credential. No cookies span local ports.
export async function listenConsole() {
  const directory = mkdtempSync(join(tmpdir(), 'bagle-desk-'));
  const studio = openStudio();
  // Stop accepting work before the first controller grant expires. The same
  // boundary applies to freshly paired tabs and requests queued on a project.
  const restartAt = studio.expiresAtMs - 5000;
  let expired = false;
  function requireStudio() {
    expired ||= Date.now() >= restartAt;
    check(!expired, 'restart_required');
  }
  const projects = new Map(), pending = new Map(), sessions = new Map();
  let url;
  function allow(code, role, names) {
    requireStudio();
    const request = pending.get(code);
    check(request && request.until > Date.now() && ['creator', 'operator', 'player', 'sponsor'].includes(role) &&
      names.length && new Set(names).size === names.length && names.every(name => projects.has(name)), 'forbidden');
    pending.delete(code);
    const until = Math.min(Date.now() + lifetime, restartAt);
    sessions.set(request.digest, { role, projects: [...names], until });
    return until;
  }

  async function handle(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    const json = (status, data) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
    try {
      check(`http://${req.headers.host}` === url, 'forbidden');
      const asset = assets.get(req.url);
      if (req.method === 'GET' && asset) return res.writeHead(200, { 'Content-Type': `${asset.mime}; charset=utf-8` }).end(asset.body);
      const credential = req.headers.authorization;
      check(req.method === 'POST' && ['/api', '/request'].includes(req.url) && req.headers.origin === url &&
        req.headers['content-type'] === 'application/json' && /^Bearer [a-f0-9]{64}$/.test(credential), 'forbidden');
      check(Number(req.headers['content-length']) <= 4096);
      let text = '';
      req.setEncoding('utf8');
      for await (const chunk of req) text += chunk;
      const body = decode(text);
      const digest = createHash('sha256').update(credential).digest('hex');
      requireStudio();
      const now = Date.now();
      if (req.url === '/request') {
        check(fields(body, []));
        for (const pool of [pending, sessions]) for (const [key, entry] of pool) if (entry.until <= now) pool.delete(key);
        check(pending.size < 32 && !sessions.has(digest), 'forbidden');
        for (const [code, entry] of pending) if (entry.digest === digest) return json(200, { code });
        const code = randomBytes(8).toString('hex');
        pending.set(code, { digest, until: now + 120_000 });
        return json(200, { code });
      }
      const session = sessions.get(digest);
      check(session && now < session.until && record(body), 'forbidden');
      const { project = session.projects[0], action, ...input } = body;
      check(session.projects.includes(project), 'forbidden');
      const result = await projects.get(project).run(session, action, input);
      json(200, { ...result, restartAt });
    } catch (error) {
      if (req.aborted) return;
      // Never reflect private adapter diagnostics, input or filesystem names.
      const code = reasons.has(error.code) ? error.code : 'operation_failed';
      json(reasons.get(code) ?? 503, { error: code });
    }
  }
  const server = createServer({ requestTimeout: 5000, maxHeaderSize: 4096 }, handle);
  async function close() {
    if (server.listening) {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    }
    try { await Promise.all([...projects.values()].map(project => project.close())); }
    finally { studio.close(); rmSync(directory, { recursive: true, force: true }); }
  }
  try {
    for (const name of ['alpha', 'beta']) projects.set(name, await openProject(name, studio, join(directory, `${name}.sqlite`), requireStudio));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    url = `http://127.0.0.1:${server.address().port}`;
  } catch (error) { await close(); throw error; }
  return { url, allow, close,
    async exportAccounts(name) {
      check(projects.has(name));
      const bytes = JSON.stringify(await projects.get(name).accounts());
      const path = join(mkdtempSync(join(directory, 'accounts-')), 'accounts.json');
      writeFileSync(path, bytes, { mode: 0o600, flag: 'wx', flush: true });
      return { path, sha256: createHash('sha256').update(bytes).digest('hex') };
    },
    async exportCut(name, eventId) {
      check(projects.has(name));
      const cut = await projects.get(name).cut(eventId);
      const root = mkdtempSync(join(directory, 'cut-'));
      const paths = {};
      for (const [part, data] of Object.entries(cut)) {
        const path = join(root, `${part}.json`);
        writeFileSync(path, JSON.stringify(data), { mode: 0o600, flag: 'wx' });
        paths[part] = path;
      }
      return paths;
    },
  };
}

export async function runConsoleCommand(app, line) {
  const [verb, first, second, ...rest] = line.trim().split(/\s+/);
  try {
    if (verb === 'allow') console.log(`Approved until ${new Date(app.allow(first, second, rest)).toISOString()}.`);
    else if (verb === 'export' && !rest.length) console.log(JSON.stringify(await app.exportCut(first, second)));
    else if (verb === 'accounts' && !second) console.log(JSON.stringify(await app.exportAccounts(first)));
    else console.error('Unknown command.');
  } catch (error) {
    console.error(error.code === 'restart_required' ? 'Studio expired. Export evidence, quit and restart.' :
      'Refused. Check tab, role, project and event.');
  }
}

if (import.meta.main) {
  const app = await listenConsole();
  console.log(`${app.url}\nallow <tab code> creator|operator|player|sponsor alpha [beta]  ·  export <project> <event>  ·  accounts <project>  ·  quit`);
  const terminal = createInterface({ input: process.stdin });
  try {
    for await (const line of terminal) {
      if (/^\s*quit(?:\s|$)/.test(line)) break;
      await runConsoleCommand(app, line);
    }
  } finally { terminal.close(); await app.close(); }
}
