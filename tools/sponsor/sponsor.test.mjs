import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openSponsor } from './index.mjs';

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
    const meter = openSponsor({ ...config, ...overrides });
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

const deferred = () => Promise.withResolvers();

test('competing seats cannot reserve the last credit; measured 37 is held until signing acknowledgment', async t => {
  const started = deferred();
  const { meter, calls } = await fixture(t, (res, n) => started.resolve(() => response(res, n)));
  const first = meter.run(turn(1));
  const deliver = await started.promise;
  assert.equal(meter.snapshot().heldStroops, '100');
  assert.equal(meter.snapshot().authorizedStroops, '0');
  assert.equal(meter.beginAuthorization(), null);
  assert.deepEqual(await meter.run(turn(2)), { status: 'insufficient' });
  assert.deepEqual(await meter.run(turn(1)), { status: 'duplicate' });
  assert.deepEqual(calls, [{ url: '/api/v1/chat/completions', method: 'POST', auth: 'Bearer local-example-token',
    body: { model, messages: [{ role: 'user', content: 'table' }], stream: false, max_completion_tokens: 15 } }]);
  deliver();
  const measured = await first;
  assert.equal(measured.text, 'reply');
  assert.equal(measured.chargeStroops, '37');
  assert.equal(meter.snapshot().availableStroops, '63');
  assert.deepEqual(meter.evidence().operator.receipts, []);
  const intent = meter.beginAuthorization();
  assert.equal(intent.incrementStroops, '37');
  assert.equal(intent.cumulativeStroops, '37');
  assert.equal(meter.beginAuthorization(), null);
  assert.equal(meter.acknowledgeAuthorization(intent), 'acknowledged');
  assert.equal(meter.acknowledgeAuthorization(intent), 'duplicate');
  assert.equal(meter.snapshot().authorizedStroops, '37');
  assert.equal(meter.snapshot().heldStroops, '0');
  assert.deepEqual(meter.evidence(), { gateway: { measurements: [{ attemptId: id(301), totals: { promptTokens: '22', outputTokens: '3' } }] },
    operator: { tariffVersion: 'xlm-stroops-tokens-v1', decisions: [{ decisionId: id(201), seatId: id(101) }],
      attempts: [{ attemptId: id(301), decisionId: id(201), status: 'measured', reservationStroops: '100',
        maximumTokens: { promptTokens: '25', outputTokens: '15' }, providerCost: null }],
      receipts: [{ receiptId: measured.receiptId, attemptId: id(301), chargeStroops: '37', authorizationId: intent.authorizationId }],
      authorizations: [{ authorizationId: intent.authorizationId, cumulativeStroops: '37' }] } });
  assert.deepEqual(meter.diagnostics()[0].gatewayCost, { units: '12', decimalPlaces: 6 });
  assert.equal(meter.diagnostics()[0].usage.cacheReadTokens, '4');
  assert.equal(meter.diagnostics()[0].usage.cacheWriteTokens, '2');
});

test('uses exact large allocations, queues increments and keeps the signed cumulative total across clean restarts', async t => {
  const capStroops = '170141183460469231731687303715884105727';
  const { meter, reopen } = await fixture(t, undefined, { capStroops });
  await Promise.all([meter.run(turn(1)), meter.run(turn(2))]);
  assert.deepEqual(await meter.run(turn(3, { seatId: id(101), decisionId: id(201) })), { status: 'decision-used' });
  const first = meter.beginAuthorization();
  assert.equal(first.cumulativeStroops, '37');
  assert.equal(meter.beginAuthorization(), null);
  meter.acknowledgeAuthorization(first);
  const second = meter.beginAuthorization();
  assert.equal(second.incrementStroops, '37');
  assert.equal(second.cumulativeStroops, '74');
  meter.acknowledgeAuthorization(second);
  meter.close();
  const recovered = reopen();
  assert.equal(recovered.snapshot().availableStroops, '170141183460469231731687303715884105653');
  assert.deepEqual(await recovered.run(turn(1)), { status: 'duplicate' });
  assert.throws(() => reopen({ capStroops: '100' }), /different funded configuration/);
});

test('an offered but unacknowledged intent survives replacement as a quarantine, not new signing work', async t => {
  const { meter, reopen } = await fixture(t, undefined, { capStroops: '200' });
  await meter.run(turn(1));
  const signed = meter.beginAuthorization();
  meter.acknowledgeAuthorization(signed);
  await meter.run(turn(2));
  const unknown = meter.beginAuthorization();
  const recovered = reopen(); // Replace the operator while its durable handoff is unresolved.
  assert.equal(recovered.snapshot().stopReason, 'interrupted-restart');
  assert.equal(recovered.snapshot().heldStroops, '37');
  assert.equal(recovered.snapshot().authorizedStroops, '37');
  assert.deepEqual(recovered.pendingAuthorization(), unknown);
  assert.equal(recovered.beginAuthorization(), null);
  assert.deepEqual(await recovered.run(turn(3)), { status: 'stopped' });
  assert.equal(recovered.acknowledgeAuthorization({ ...unknown, cumulativeStroops: '75' }), 'conflict');
  assert.equal(recovered.snapshot().heldStroops, '37');
  assert.equal(recovered.acknowledgeAuthorization(unknown), 'acknowledged');
  assert.equal(recovered.snapshot().authorizedStroops, '74');
  assert.equal(recovered.snapshot().heldStroops, '0');
  assert.equal(recovered.pendingAuthorization(), null);
});

test('a fenced signer can confirm an exact intent unsigned without inflating acknowledged totals', async t => {
  const { meter } = await fixture(t);
  await meter.run(turn(1));
  const pending = meter.beginAuthorization();
  assert.equal(meter.abandonUnsignedAuthorization(pending), 'not-stopped');
  meter.stop();
  assert.equal(meter.snapshot().heldStroops, '37');
  assert.equal(meter.abandonUnsignedAuthorization(pending), 'released');
  assert.equal(meter.snapshot().heldStroops, '0');
  assert.equal(meter.acknowledgeAuthorization(pending), 'conflict');
  assert.deepEqual(meter.evidence().operator.receipts, []);
});

for (const [name, fields, headers, reason] of [
  ['missing usage', { usage: { cost_usd: '0.000300', pricing_source: 'defaults' } }, {}, 'missing-or-invalid-usage'],
  ['missing generation identity', { id: undefined }, {}, 'missing-completion-identity'],
  ['gateway fallback', {}, { 'otari-fallback': 'true' }, 'route-mismatch'],
  ['unapproved provider', {}, { 'otari-provider': 'other' }, 'route-mismatch'],
  ['output above the approved bound', { usage: { prompt_tokens: 7, completion_tokens: 16, total_tokens: 23 } }, {}, 'usage-over-envelope'],
]) {
  test(`${name} stops new work and does not charge the player`, async t => {
    const { meter, calls } = await fixture(t, (res, n) => response(res, n, fields, headers));
    assert.equal((await meter.run(turn(1))).reason, reason);
    assert.equal(meter.snapshot().stopReason, reason);
    assert.equal(meter.snapshot().heldStroops, '0');
    assert.equal(meter.beginAuthorization(), null);
    assert.deepEqual(await meter.run(turn(2)), { status: 'stopped' });
    assert.equal(calls.length, 1);
    assert.deepEqual(meter.evidence().operator.receipts, []);
  });
}

test('stopping on seat cancellation rejects the late answer and does not reuse its reservation', async t => {
  const started = deferred();
  const controller = new AbortController();
  const { meter, calls } = await fixture(t, (res, n) => started.resolve(() => response(res, n)));
  const running = meter.run(turn(1, { signal: controller.signal }));
  const deliver = await started.promise;
  controller.abort();
  assert.equal(meter.beginAuthorization(), null);
  deliver();
  assert.deepEqual(await running, { status: 'stopped' });
  assert.equal(meter.snapshot().stopReason, 'interrupted');
  assert.deepEqual(await meter.run(turn(2)), { status: 'stopped' });
  assert.equal(calls.length, 1);
});

test('a restart fences an in-flight request even when no authorization was handed off', async t => {
  const started = deferred();
  const { meter, reopen } = await fixture(t, (res, n) => started.resolve(() => response(res, n)));
  const running = meter.run(turn(1));
  const deliver = await started.promise;
  const restored = reopen();
  deliver();
  assert.deepEqual(await running, { status: 'stopped' });
  assert.equal(restored.snapshot().stopReason, 'interrupted-restart');
  assert.equal(restored.snapshot().availableStroops, '100');
  assert.deepEqual(restored.evidence().operator.receipts, []);
});

test('expiry fences a previously measured request before any voucher is handed off', async t => {
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { meter } = await fixture(t, undefined, { expiresAt: now + 1000 });
  await meter.run(turn(1));
  t.mock.method(Date, 'now', () => now + 1000);
  assert.equal(meter.beginAuthorization(), null);
  assert.equal(meter.snapshot().stopReason, 'expired');
  assert.equal(meter.snapshot().availableStroops, '100');
  assert.deepEqual(meter.evidence().operator.receipts, []);
});

test('shape rejects oversize input and strips extra fields, and a redirect is not followed', async t => {
  const { meter, calls } = await fixture(t, res => {
    res.writeHead(307, { location: '/other' });
    res.end();
  });
  assert.deepEqual(await meter.run(turn(1, { messages: [{ role: 'user', content: '123456' }] })), { status: 'outside-envelope' });
  assert.equal(calls.length, 0);
  const second = await meter.run(turn(2, { model: 'untrusted', tools: [{ name: 'untrusted' }],
    messages: [{ role: 'user', content: 'hello', image: 'untrusted' }] }));
  assert.equal(second.reason, 'gateway-refused');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].body, { model, stream: false, max_completion_tokens: 15, messages: [{ role: 'user', content: 'hello' }] });
});

test('explicit zero usage creates a zero receipt and no authorization, without guessing unknown counts', async t => {
  const { meter } = await fixture(t, (res, n) => response(res, n, {
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '' } }],
  }));
  assert.equal((await meter.run(turn(1))).chargeStroops, '0');
  assert.equal(meter.beginAuthorization(), null);
  const [receipt] = meter.evidence().operator.receipts;
  assert.equal(receipt.authorizationId, null);
  assert.equal(meter.snapshot().availableStroops, '100');
});

test('a full measured charge becomes exhausted only after acknowledgment', async t => {
  const { meter } = await fixture(t, (res, n) => response(res, n, {
    usage: { prompt_tokens: 25, completion_tokens: 15, total_tokens: 40 },
  }));
  await meter.run(turn(1));
  assert.equal(meter.snapshot().availableStroops, '0');
  assert.equal(meter.snapshot().stopReason, null);
  const intent = meter.beginAuthorization();
  assert.equal(intent.incrementStroops, '100');
  meter.acknowledgeAuthorization(intent);
  assert.equal(meter.snapshot().stopReason, 'exhausted');
  assert.deepEqual(await meter.run(turn(2)), { status: 'stopped' });
});

test('a replayed provider generation cannot consume the reservation twice', async t => {
  const { meter } = await fixture(t, (res, n) => response(res, n, { id: 'same-generation' }), { capStroops: '200' });
  await meter.run(turn(1));
  meter.acknowledgeAuthorization(meter.beginAuthorization());
  assert.equal((await meter.run(turn(2))).reason, 'duplicate-completion');
  assert.equal(meter.snapshot().authorizedStroops, '37');
  assert.equal(meter.snapshot().heldStroops, '0');
  assert.equal(meter.beginAuthorization(), null);
  assert.equal(meter.evidence().operator.authorizations.length, 1);
});

test('the request timeout fences an unresponsive gateway without retrying', async t => {
  const { meter, calls } = await fixture(t, () => {}, { otari: { timeoutMs: 200 } });
  assert.deepEqual(await meter.run(turn(1)), { status: 'stopped' });
  assert.equal(meter.snapshot().stopReason, 'gateway-timeout');
  assert.equal(meter.snapshot().heldStroops, '0');
  assert.equal(meter.beginAuthorization(), null);
  assert.equal(calls.length, 1);
});
