import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { connectLocal, createRoomHost, listenLoopback } from '@bagle/room/node';

const selection = { gameId: 'input-courier', definitionVersion: '1' };
const project = { projectId: 'input-courier', buildId: 'local-1' };
const axis = { type: 'number', minimum: -1, maximum: 1 };
const position = { type: 'number', minimum: -6, maximum: 6 };
const object = properties => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const clampPosition = value => Math.max(-6, Math.min(6, value));

function courierGame(reconcile) {
  let controller = null;
  let x = 0, z = 0, crates = 0;
  let lastAdvance;
  const orders = new Map();
  const ownsSeat = ({ seatId, generation }) => controller !== null && controller.seatId === seatId && controller.generation === generation;
  const owns = binding => ownsSeat(binding) && controller.memberId === binding.memberId;
  return ({ version, scope, messageId, op, data }) => {
    let result;
    switch (op) {
      case 'membership':
        if (data.change === 'claim') controller = { memberId: data.memberId, ...data.authority };
        if (data.change === 'revoke') controller = null;
        result = { accepted: true };
        break;
      case 'project': {
        const canCollect = data.authority && owns({ memberId: data.memberId, ...data.authority });
        result = { public: { x, z, crates }, private: null, choices: canCollect && !crates ? ['collect'] : [],
          deadlineMs: null, decisionId: canCollect ? 'cargo' : null };
        break;
      }
      case 'submit':
        if (!owns(data) || crates) result = { status: 'rejected' };
        else {
          orders.set(data.submissionId, { data, status: 'proposed' });
          result = { status: 'proposed' };
        }
        break;
      case 'advance': {
        const distance = Math.min(100, data.serverTimeMs - (lastAdvance ?? data.serverTimeMs)) * 0.005;
        lastAdvance = data.serverTimeMs;
        for (const frame of data.frames) {
          if (!ownsSeat(frame) || frame.expiresAtMs <= data.serverTimeMs) continue;
          const { x: dx, z: dz } = frame.value;
          if (Math.hypot(dx, dz) > 1 + 1e-12) continue;
          x = clampPosition(x + dx * distance);
          z = clampPosition(z + dz * distance);
        }
        for (const [id, order] of orders) {
          if (order.status !== 'proposed') continue;
          if (owns(order.data) && !crates) {
            crates++;
            order.status = 'applied';
          } else order.status = 'rejected';
          setImmediate(() => void reconcile(scope, id).catch(console.error));
        }
        result = { events: [] };
        break;
      }
      case 'lookup': result = { status: orders.get(data.submissionId)?.status ?? 'unknown' }; break;
      case 'checkpoint': result = { checkpointId: `courier-${data.tick}`, tick: data.tick }; break;
      default: throw new Error(`Unexpected courier operation: ${op}`);
    }
    return { version, scope, messageId, result };
  };
}

async function readAssets(nonce) {
  const clientModule = import.meta.resolve('@bagle/room');
  const javascript = 'text/javascript; charset=utf-8';
  return new Map(await Promise.all([
    ['/', new URL('./input-browser.html', import.meta.url), 'text/html; charset=utf-8'],
    ['/game.mjs', new URL('./input-browser.mjs', import.meta.url), javascript],
    ['/input.mjs', new URL(import.meta.resolve('@bagle/room/input')), javascript],
    ['/client.mjs', new URL(clientModule), javascript],
    ['/protocol.mjs', new URL('./protocol.mjs', clientModule), javascript],
  ].map(async ([route, file, type]) => {
    const content = await readFile(file, 'utf8');
    return [route, { type, content: route === '/' ? content.replace('PAGE_NONCE', nonce) : content }];
  })));
}

export async function serveInputBrowser({ clock = Date.now } = {}) {
  const nonce = randomUUID();
  const assets = await readAssets(nonce);
  const host = createRoomHost({ clock, games: [{ ...selection, ...project, maxInputAgeMs: 200,
    schemas: {
      public: object({ x: position, z: position, crates: { type: 'integer', minimum: 0, maximum: 1 } }),
      private: { type: 'null' }, choice: { enum: ['collect'] }, input: object({ x: axis, z: axis }), events: {},
    }, exchange: () => courierGame((scope, id) => host.reconcile(scope, id)) }],
  });
  const transport = await listenLoopback(host, { includeProjection: true });

  async function session() {
    const creator = connectLocal(host, { role: 'host', principal: randomUUID(), ...project });
    const { scope } = await creator.request('create', selection);
    const context = { role: 'participant', principal: randomUUID(), ...project, scope };
    const seed = connectLocal(host, context);
    const expiresAtMs = clock() + 10_000;
    const admission = host.admit(scope, context.principal, expiresAtMs);
    await seed.request('join', { ...selection, admission }, scope);
    const { result: { offerId } } = await creator.request('offer', { seatId: 'courier', memberId: seed.memberId, expiresAtMs });
    await seed.request('claim', { offerId });
    await seed.disconnect();
    return { ...selection, url: transport.url, token: transport.credential(context), scope, memberId: seed.memberId, after: seed.cursor };
  }

  const server = createServer(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Content-Security-Policy', `default-src 'none'; script-src 'self' 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'self' ${transport.url}; base-uri 'none'; frame-ancestors 'none'`);
    if (request.headers.host !== address) return response.writeHead(403).end();
    const asset = request.method === 'GET' && assets.get(request.url);
    if (asset) return response.writeHead(200, { 'Content-Type': asset.type }).end(asset.content);
    if (request.method !== 'POST' || request.url !== '/session') return response.writeHead(404).end();
    if (request.headers.origin !== origin) return response.writeHead(403).end();
    try {
      const credentials = await session();
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(credentials));
    } catch (error) {
      console.error(error);
      response.writeHead(500).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = `127.0.0.1:${server.address().port}`;
  const origin = `http://${address}`;
  return {
    url: `${origin}/`,
    async close() {
      await new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
        server.closeAllConnections();
      });
      await transport.close();
      await host.shutdown();
    },
  };
}

if (import.meta.main) console.log(`Open ${(await serveInputBrowser()).url} in your existing browser.`);
