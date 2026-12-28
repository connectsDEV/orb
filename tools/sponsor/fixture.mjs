// Local JSON transport for offline sponsor and channel integration tests only.
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSponsor } from './index.mjs';

export { fixture, id, model, response, turn };

const id = number => number.toString(16).padStart(32, '0');
const provider = 'approved-host';
const servedModel = 'approved-text-model';
const model = `${provider}:${servedModel}`;
const usage = { prompt_tokens: 22, completion_tokens: 3, total_tokens: 25,
  prompt_tokens_details: { cached_tokens: 4, cache_write_tokens: 2 },
  cost_usd: '0.000012', tool_cost_usd: '0.000000', pricing_source: 'defaults' };
const response = (res, n, fields, headers) => {
  res.writeHead(200, { 'content-type': 'application/json', 'otari-request-id': `request-${n}`,
    'otari-provider': provider, 'otari-model': servedModel, 'otari-attempt-count': '1',
    'otari-fallback': 'false', 'otari-deployment-paid': 'true', ...headers });
  res.end(JSON.stringify({ id: `gen-${n}`, model, object: 'chat.completion', usage,
    choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'reply' } }], ...fields }));
};

async function fixture(t, handler, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'bagle-sponsor-'));
  const calls = [];
  const server = createServer(async (req, res) => {
    // The real transport must send a single bounded POST to precisely this Otari endpoint.
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const call = { url: req.url, method: req.method, body: JSON.parse(Buffer.concat(chunks)), auth: req.headers.authorization };
    calls.push(call);
    if (handler) handler(res, calls.length, call);
    else response(res, calls.length);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const config = { path: join(dir, 'allocation.sqlite'), sessionId: id(99), capStroops: '100',
    expiresAt: Date.now() + 20_000, ...options,
    otari: { port: server.address().port, apiKey: 'local-example-token', provider, model, servedModel,
      maximumPromptTokens: 25, maximumOutputTokens: 15, framingTokens: 20, timeoutMs: 1500, ...options.otari } };
  const stores = [];
  const reopen = (overrides = {}) => {
    const meter = openSponsor({ ...config, ...overrides, otari: { ...config.otari, ...overrides.otari } });
    stores.push(meter);
    return meter;
  };
  t.after(async () => {
    for (const store of stores) store.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });
  return { meter: reopen(), calls, reopen };
}

function turn(n, overrides) {
  return { seatId: id(100 + n), decisionId: id(200 + n), attemptId: id(300 + n),
    messages: [{ role: 'user', content: 'table' }], ...overrides };
}

