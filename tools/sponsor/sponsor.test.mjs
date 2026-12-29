import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixture, id, model, response, turn } from './fixture.mjs';
import { openSponsor } from './index.mjs';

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
    operator: { tariffVersion: 'xlm-stroops-tokens-v1', actions: [], decisions: [{ decisionId: id(201), seatId: id(101) }],
      attempts: [{ attemptId: id(301), decisionId: id(201), status: 'measured', reservationStroops: '100',
        maximumTokens: { promptTokens: '25', outputTokens: '15' }, providerCost: null }],
      receipts: [{ receiptId: measured.receiptId, attemptId: id(301), chargeStroops: '37', authorizationId: intent.authorizationId }],
      authorizations: [{ authorizationId: intent.authorizationId, cumulativeStroops: '37' }] } });
  assert.deepEqual(meter.diagnostics()[0].gatewayCost, { units: '12', decimalPlaces: 6 });
  assert.equal(meter.diagnostics()[0].usage.cacheReadTokens, '4');
  assert.equal(meter.diagnostics()[0].usage.cacheWriteTokens, '2');
});

test('a game acknowledgment binds only its paid decision, even after Stop; completion survives independently', async t => {
  const { meter, reopen } = await fixture(t);
  const { receiptId } = await meter.run(turn(1));
  const action = { actionId: id(401), decisionId: id(201), receiptId };
  const intent = meter.beginAuthorization();
  assert.throws(() => meter.recordAction(action));
  meter.acknowledgeAuthorization(intent);
  meter.stop();
  assert.throws(() => meter.recordAction({ ...action, decisionId: id(202) }));
  assert.throws(() => meter.recordAction({ ...action, receiptId: id(502) }));
  assert.deepEqual(meter.evidence().operator.actions, []);
  meter.recordAction({ ...action, target: 'vote:pilot', chat: 'private' });
  assert.equal(meter.matchFinished(), false);
  meter.close();

  const restored = reopen();
  assert.equal(restored.matchFinished(), false);
  assert.throws(() => restored.recordAction(action));
  assert.throws(() => restored.recordAction({ ...action, actionId: id(402) }));
  restored.finishMatch();
  restored.close();
  const finished = reopen();
  assert.equal(finished.matchFinished(), true);
  const evidence = finished.evidence();
  assert.deepEqual(evidence.operator.actions, [action]);
  assert.deepEqual(evidence.operator.receipts.map(row => row.receiptId), [receiptId]);
  assert.doesNotMatch(JSON.stringify(evidence), /vote:pilot|private|table|reply|local-example-token/);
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

test('credential-free settlement reopens only the original allocation and fences unissued work', async t => {
  const { meter, reopen, calls } = await fixture(t);
  const { receiptId } = await meter.run(turn(1));
  meter.acknowledgeAuthorization(meter.beginAuthorization());
  meter.close();
  const restored = reopen({ settlementOnly: true, requireExisting: true, otari: { apiKey: undefined } });
  assert.equal(restored.evidence().operator.receipts[0].receiptId, receiptId);
  assert.deepEqual(await restored.run(turn(2)), { status: 'stopped' });
  assert.equal(calls.length, 1);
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

test('offline room metadata survives interruption without opening a provider or minting a receipt', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'bagle-room-meter-'));
  const config = { path: join(directory, 'meter.sqlite'), sessionId: id(44), capStroops: '100',
    expiresAt: Date.now() + 30_000, platformPin: 'ab'.repeat(32),
    otari: { port: 1, provider: 'approved-host', model, servedModel: 'approved-text-model',
      maximumPromptTokens: 25, maximumOutputTokens: 15, framingTokens: 20, timeoutMs: 5000 } };
  const start = deferred(), completion = deferred(), opened = [];
  t.after(() => {
    for (const meter of opened) meter.close();
    rmSync(directory, { recursive: true, force: true });
  });
  assert.throws(() => openSponsor(config), /synthetic sponsor boundary/);
  const meter = openSponsor(config, { completeSynthetic() { start.resolve(); return completion.promise; } });
  opened.push(meter);
  assert.throws(() => openSponsor({ ...config, platformPin: undefined,
    otari: { ...config.otari, apiKey: 'synthetic-fixture-only' } }), /different funded configuration/);
  const room = { projectId: 'p', buildId: 'b', roomId: 'r', memberId: 'm', seatId: 'L', generation: 1, revision: 3 };
  const running = meter.run(turn(1, { room }));
  await start.promise;
  const recovered = openSponsor({ ...config, settlementOnly: true });
  opened.push(recovered);
  assert.equal(recovered.snapshot().stopReason, 'interrupted-restart');
  completion.resolve({ status: 'measured', text: 'discarded', requestId: 'r1', generationId: 'g1',
    usage: { promptTokens: '22', outputTokens: '3' } });
  assert.deepEqual(await running, { status: 'stopped' });
  assert.deepEqual(recovered.platformEvidence().rooms,
    [{ attemptId: id(301), binding: room, dispatchClaimed: false, deliveryNote: null, lateResult: true }]);
  assert.equal(recovered.claimRoomDispatch(id(301)), false);
  assert.deepEqual(recovered.evidence().operator.receipts, []);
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
  assert.throws(() => meter.recordAction({ actionId: id(401), decisionId: id(201), receiptId: receipt.receiptId }));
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
