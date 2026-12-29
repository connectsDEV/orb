import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { openReleaseController, ReleaseError } from './index.mjs';
import { beaconPins } from './beacon-pins.mjs';
import { requireThat, sha256 } from '../../kit/release-policy.mjs';

const definition = { runtime: 'managed-js', entry: 'server.mjs', preview: 'index.html' };
const revisions = new Map([['1.0.0', 'L'], ['1.0.1', 'R']]);
const lifetime = 30 * 60_000;

function reviewed({ path, digest }) {
  const file = new URL(path, import.meta.url);
  let source;
  try { source = readFileSync(file, 'utf8'); }
  catch (error) {
    if (error.syscall !== 'open' && error.syscall !== 'read') throw error;
    throw new ReleaseError('fixture_changed');
  }
  source = source.replaceAll('\r\n', '\n');
  requireThat(sha256(source) === digest, 'fixture_changed');
  return source;
}

// Static packaging only. No game import, project path, loader or executable argument.
function candidate(version) {
  const seat = revisions.get(version);
  requireThat(seat, 'fixture_changed');
  const game = reviewed(beaconPins['beacon-game.mjs']);
  const protocol = reviewed(beaconPins['room-protocol.mjs']);
  const template = reviewed({ path: './trusted-beacon.html',
    digest: '7f62185a9d161eb03bd136cd696e9955ad9119d2a33a1b06811e23e30ab05c9d' });
  // Inline only the protocol export the pinned game imports. Keep the server closure inert.
  const rules = game.replace("import { ROOM_VERSION } from '@bagle/room';", protocol.slice(0, protocol.indexOf('\n')));
  const files = {
    'server.mjs': Buffer.from(game.replace("'@bagle/room'", "'./protocol.mjs'")),
    'protocol.mjs': Buffer.from(protocol),
    'index.html': Buffer.from(template.replace('// BEACON_RULES', () => rules)),
    'revision.json': Buffer.from(JSON.stringify({ version, seat })),
  };
  return {
    inputs: { files, dependencies: {} },
    manifest: { version, dependencies: [], files: Object.entries(files).map(([path, data]) => ({
      path, bytes: data.length, sha256: sha256(data), visibility: path.endsWith('.mjs') ? 'server' : 'public',
    })) },
  };
}

const pair = `<!doctype html><html lang="en"><meta charset="utf-8"><title>Pair Beacon</title>
<style>body{font:18px system-ui;margin:10vh auto;max-width:32rem;color-scheme:dark;background:#101a25;color:#eff8fb}input,button{font:inherit;padding:.5rem}</style>
<h1>Beacon · Local release</h1>
<form action="/open" method="post" autocomplete="off">
<label>Pairing code <input type="password" required name="code" pattern="[a-f0-9]{32}"></label>
<button>Play</button></form>
<script>document.querySelector('form').onsubmit = event => sessionStorage.setItem('pair', event.target.elements.code.value);</script></html>`;

// One ephemeral origin per admission. The browser never receives the controller ticket.
async function listen(releases, scope, ticket, pairing) {
  let origin, opened = false;
  const read = path => releases.invoke(ticket.token, scope, { origin: ticket.origin, op: 'read', path });
  const server = createServer({ requestTimeout: 5000, maxHeaderSize: 4096 }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'self'");
    const deny = () => res.writeHead(403, { Connection: 'close' }).end();
    const html = body => res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(body);
    if (`http://${req.headers.host}` !== origin) return deny();
    if (req.method === 'GET' && req.url === '/') return html(pair);
    if (req.method !== 'POST' || req.headers.origin !== origin || req.headers['content-length'] !== '37' ||
        !['/open', '/revision', '/end'].includes(req.url)) return deny();
    let body = '';
    try {
      for await (const bytes of req) body += bytes.toString('latin1');
    } catch (error) {
      if (req.aborted) return;
      throw error;
    }
    if (sha256(body) !== pairing) return deny();
    try {
      if (req.url === '/open') {
        if (opened) return deny();
        const page = read(definition.preview);
        opened = true;
        return html(page);
      }
      if (!opened) return deny();
      if (req.url === '/end') {
        releases.end(ticket.token, scope);
        return res.writeHead(204).end();
      }
      const revision = JSON.parse(Buffer.from(read('revision.json')).toString());
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        tenant: scope.tenantId, artifact: ticket.artifact, ...revision,
      }));
    } catch (error) {
      if (!(error instanceof ReleaseError)) throw error;
      deny();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = `http://127.0.0.1:${server.address().port}`;
  return { url: origin, close() { server.close(); server.closeAllConnections(); } };
}

/** Disposable trusted operator console. Its commands are never exposed over HTTP. */
export function openStudio() {
  const host = openReleaseController({ database: ':memory:', gameDomain: 'beacon.test', limits: { ticketMs: lifetime },
    controlOrigins: { console: 'https://console.studio.test', identity: 'https://identity.studio.test',
      operator: 'https://operator.studio.test', signer: 'https://signer.studio.test' } });
  const { authority, releases } = host;
  const projects = new Map();
  const listeners = new Map();
  let expiresAtMs = Infinity;
  for (const tenantId of ['alpha', 'beta']) {
    const scope = { tenantId, gameId: 'beacon' };
    authority.register(scope, definition);
    const role = name => {
      const grant = authority.issue(scope, name, lifetime);
      expiresAtMs = Math.min(expiresAtMs, grant.expiresAtMs);
      return grant.token;
    };
    projects.set(tenantId, { scope, creator: role('creator'), reviewer: role('reviewer'),
      operator: role('operator'), player: role('player') });
  }

  async function command(line) {
    const [tenant, op, value, extra] = line.trim().split(/\s+/);
    const project = projects.get(tenant);
    requireThat(project && !extra && (value !== undefined) === ['plan', 'build', 'select', 'preview', 'admit'].includes(op));
    const { scope, creator, reviewer, operator, player, pending, artifact } = project;
    const status = () => releases.status(operator, scope);
    switch (op) {
      case 'plan': {
        const { manifest } = candidate(value);
        const plan = releases.plan(creator, scope, manifest);
        project.pending = manifest;
        return plan;
      }
      case 'build': {
        requireThat(pending, 'review_required');
        const { inputs } = candidate(pending.version);
        releases.approve(reviewer, scope, pending, value);
        const result = releases.build(creator, scope, pending, inputs);
        project.artifact = result.artifact;
        project.pending = null;
        return result;
      }
      case 'select': {
        const current = status();
        requireThat(current.artifacts.some(item => item.id === value), 'unavailable');
        project.artifact = value;
        return { ...current, selected: value };
      }
      case 'preview': case 'admit': {
        const pairing = sha256(`code=${value}`);
        requireThat(/^[a-f0-9]{32}$/.test(value) && !listeners.has(pairing));
        const ticket = op === 'preview' ? releases.preview(creator, scope, artifact) : releases.admit(player, scope);
        const listener = await listen(releases, scope, ticket, pairing);
        listeners.set(pairing, listener);
        return { tenant, url: listener.url, artifact: ticket.artifact, expiresAtMs: ticket.expiresAtMs };
      }
      case 'stage': releases.stage(operator, scope, artifact); break;
      case 'promote': releases.promote(operator, scope, artifact); break;
      case 'rollback': releases.rollback(operator, scope, artifact); break;
      case 'drain': releases.finishDrain(operator, scope, artifact); break;
      case 'fail': {
        const { staged, active } = status();
        releases.fail(operator, scope, staged ?? active);
        break;
      }
      case 'status': break;
      default: throw new ReleaseError('invalid_input');
    }
    return status();
  }
  return { command, expiresAtMs, revisions: new Map(revisions), close() {
    for (const listener of listeners.values()) listener.close();
    host.close();
  } };
}

if (import.meta.main) {
  const studio = openStudio();
  try {
    for await (const line of createInterface({ input: process.stdin })) {
      if (line === 'quit') break;
      const start = performance.now();
      try {
        const result = await studio.command(line);
        console.log(JSON.stringify({ result, elapsedMs: performance.now() - start }));
      } catch (error) {
        if (!(error instanceof ReleaseError)) throw error;
        console.log(JSON.stringify({ error: error.code, elapsedMs: performance.now() - start }));
      }
    }
  } finally {
    studio.close();
  }
}
