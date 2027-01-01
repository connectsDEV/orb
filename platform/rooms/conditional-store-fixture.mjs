import { once } from 'node:events';
import { createServer } from 'node:http';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { maxObjectBytes, objectTokenValid, strongObjectVersion } from './conditional-object.mjs';
import { openLocalConditionalStorage } from './sqlite.mjs';

const etag = version => `"${version}"`;

async function readPut(request) {
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let bytes = 0, value = '';
  for await (const part of request.iterator({ destroyOnReturn: false })) {
    bytes += part.byteLength;
    if (bytes > maxObjectBytes) return null;
    value += decoder.decode(part, { stream: true });
  }
  return value + decoder.decode();
}

// A private loopback fixture, not a hosted object provider. The SQLite CAS is
// the only source of object state; both workers use the same HTTP endpoint.
export async function openObjectFixture({ tokens, expiresAtMs, clock = Date.now }) {
  if (!Number.isSafeInteger(expiresAtMs) || clock() >= expiresAtMs) throw new TypeError('Expired local fixture');
  if (!Array.isArray(tokens) || tokens.length !== 2 || !objectTokenValid(tokens[0]) || !objectTokenValid(tokens[1]) ||
      tokens[0].toLowerCase() === tokens[1].toLowerCase()) throw new TypeError('Expected two distinct object tokens');
  const grants = new Set(tokens.map(token => `Bearer ${token}`));
  const db = new DatabaseSync(':memory:');
  const object = openLocalConditionalStorage(db);
  const writeMs = [];
  let reads = 0, failure, closing;

  async function handle(request, response) {
    response.setHeader('Cache-Control', 'no-cache, no-store');
    if (request.url !== '/cut') return response.writeHead(404).end();
    const authorization = request.headersDistinct.authorization;
    if (authorization?.length !== 1 || !grants.has(authorization[0]) || clock() >= expiresAtMs) {
      return response.writeHead(401, { 'WWW-Authenticate': 'Bearer' }).end();
    }

    if (request.method === 'HEAD') {
      reads++;
      const version = object.readVersion();
      return version === null ? response.writeHead(404).end() : response.writeHead(200, { ETag: etag(version) }).end();
    }
    if (request.method === 'GET') {
      reads++;
      const saved = object.read();
      if (saved === null) return response.writeHead(404).end();
      response.setHeader('ETag', etag(saved.version));
      response.setHeader('Content-Type', 'text/plain; charset=utf-8');
      return response.end(saved.value);
    }
    if (request.method !== 'PUT') return response.writeHead(405, { Allow: 'GET, HEAD, PUT' }).end();

    const started = performance.now();
    const { 'if-match': match, 'if-none-match': absent } = request.headers;
    if (match === undefined && absent === undefined) return response.writeHead(428).end();
    if (absent === undefined ? !strongObjectVersion(match) : absent !== '*' || match !== undefined) {
      return response.writeHead(400).end();
    }
    let value;
    try { value = await readPut(request); }
    catch {
      if (!response.destroyed) response.writeHead(400, { Connection: 'close' }).end();
      return;
    }
    if (value === null) return response.writeHead(413, { Connection: 'close' }).end();

    const fault = failure;
    failure = undefined;
    if (fault === 'before') return response.writeHead(503).end();
    const expected = match === undefined ? null : match.slice(1, -1);
    if (clock() >= expiresAtMs) return response.writeHead(401).end();
    const version = object.compareAndSwap(expected, value);
    if (version === null) return response.writeHead(412).end();
    writeMs.push(performance.now() - started);
    if (fault === 'after') return response.destroy();
    return response.writeHead(expected === null ? 201 : 204, { ETag: etag(version) }).end();
  }

  const server = createServer((request, response) => {
    void handle(request, response).catch(() => {
      if (!response.destroyed) response.writeHead(500).end();
    });
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
  } catch (error) {
    db.close();
    throw error;
  }

  return {
    url: `http://127.0.0.1:${server.address().port}/cut`,
    close() {
      return closing ??= new Promise((resolve, reject) => {
        server.close(error => {
          db.close();
          if (error) reject(error);
          else resolve();
        });
        server.closeAllConnections();
      });
    },
    metrics: () => ({ writes: writeMs.length, reads, writeMs: writeMs.slice() }),
    failNext(when) {
      if (when !== 'before' && when !== 'after') throw new TypeError('Unknown object fixture failure');
      if (failure !== undefined) throw new Error('Object fixture failure is already armed');
      failure = when;
    },
  };
}