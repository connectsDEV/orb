import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import test from 'node:test';
import { model, response } from '../sponsor/fixture.mjs';
import { makeCaptureRpc } from './fixtures/capture-rpc.mjs';
import { openOperator } from './operator.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const revision = 'ab'.repeat(20);
const endpoint = 'https://testnet.example.invalid';
const apiKey = digest('loopback test transport');
const reply = { choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '1' } }] };
// A valid upstream signature for a different commitment; see voucher.test.mjs.
const otherCommitmentSignature = '85fc8f662274b77689f3ade4b34316e20af67126c0c715bf50c5b21431f2b34ff833e17d90e4bd1a64ed618246299065a01a6530c93dfb76f08ce30d77378903';
let signerDigest;

async function setup(t, fixtureOptions) {
  const dir = mkdtempSync(join(tmpdir(), 'bagle-operator-'));
  const root = process.platform === 'win32' ? join(parse(dir).root, `bagle-private-${crypto.randomUUID()}`) : join(dir, 'private');
  const captures = makeCaptureRpc(fixtureOptions);
  const { hashes, requestFor } = captures;
  const calls = [];
  const signerCalls = [];
  const reviews = [];
  const operators = new Set();
  let rpcClients = 0;
  let nextStage = 'deposit-b';
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    calls.push({ method: req.method, url: req.url, body: JSON.parse(Buffer.concat(chunks)) });
    response(res, calls.length, reply);
  });
  t.after(async () => {
    for (const operator of operators) await operator.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const config = {
    ...captures.config,
    purpose: 'meter', candidateRevision: revision, rpc: endpoint, name: 'Test sponsor', seatId: 'beacon',
    expiresAt: Date.now() + 60_000,
    otari: { port: server.address().port, provider: 'approved-host', model, servedModel: 'approved-text-model',
      maximumPromptTokens: 40, maximumOutputTokens: 10, framingTokens: 12, timeoutMs: 1500 },
    signer: { executable: process.execPath, sha256: signerDigest ??= digest(readFileSync(process.execPath)) },
  };
  const boundaries = {
    rpc(url) {
      assert.equal(url, endpoint);
      rpcClients++;
      return requestFor(nextStage);
    },
    reviewedCheckout(value) { reviews.push(value); assert.equal(value, revision); },
    apiKey,
    async authorize(_signer, request) {
      signerCalls.push(request);
      throw new Error('controlled signer did not deliver a credential');
    },
  };
  function approval(value = config, name = 'approved') {
    const path = join(dir, `${name}.json`);
    const bytes = JSON.stringify(value);
    writeFileSync(path, bytes);
    return { path, sha256: digest(bytes) };
  }
  const initial = approval();
  function open({ approved = initial, ...overrides } = {}) {
    const operator = openOperator(approved.path, approved.sha256, root, { ...boundaries, ...overrides });
    operators.add(operator);
    return operator;
  }
  async function close(operator) {
    await operator.close();
    operators.delete(operator);
  }
  function observe(operator, stage) {
    nextStage = stage;
    return operator.execute(`observe ${stage} ${hashes[stage]}`);
  }
  function prepareEffectiveRefund(operator) {
    nextStage = 'refund';
    return operator.execute('prepare refund');
  }
  function deposits(operator, reverse = false) {
    // The later deposit's RPC view covers both transaction ledgers.
    nextStage = 'deposit-b';
    const order = reverse ? ['deposit-b', 'deposit-a'] : ['deposit-a', 'deposit-b'];
    return operator.execute(`deposits ${order.map(stage => hashes[stage]).join(' ')}`);
  }
  async function activate(operator) {
    await deposits(operator);
    await operator.execute('prepare release');
    await observe(operator, 'release');
    await operator.execute('prepare open');
    await observe(operator, 'open');
    assert.equal((await operator.execute('status')).phase, 'active');
  }
  return { root, config, initial, approval, open, close, deposits, observe, prepareEffectiveRefund, activate, calls, signerCalls, reviews,
    rpcClients: () => rpcClients };
}

function preparedOperation({ path, digest: approvedDigest }) {
  const bytes = readFileSync(path);
  assert.equal(digest(bytes), approvedDigest);
  return JSON.parse(bytes);
}

test('approval covers the exact config bytes and a reopened run cannot change terms', async t => {
  const fx = await setup(t);
  const changed = fx.approval({ ...fx.config, name: 'Changed terms' }, 'changed');
  assert.throws(() => fx.open({ approved: { ...changed, sha256: fx.initial.sha256 } }));
  const unknown = fx.approval({ ...fx.config, unapproved: true }, 'unknown');
  assert.throws(() => fx.open({ approved: unknown }));

  const original = fx.open();
  assert.equal((await original.execute('status')).phase, 'initial');
  assert.throws(() => fx.open(), 'the same private root cannot have two operators');
  await fx.close(original);
  assert.throws(() => fx.open({ approved: changed }));
  const resumed = fx.open();
  assert.equal((await resumed.execute('status')).phase, 'initial');
  assert.equal(fx.rpcClients(), 0);
  assert.deepEqual(fx.calls, []);
  assert.deepEqual(fx.signerCalls, []);
});

test('release and opening survive restart; recovery needs attestation and cannot reissue a completed operation', async t => {
  const fx = await setup(t);
  const first = fx.open({ apiKey: undefined });
  await fx.deposits(first);
  const prepared = await first.execute('prepare release');
  assert.equal(preparedOperation(prepared).kind, 'release');
  await fx.close(first);

  const resumed = fx.open({ apiKey: undefined });
  await assert.rejects(resumed.execute('recover release'));
  await assert.rejects(resumed.execute('prepare release'));
  const recovered = await resumed.execute('recover release confirmed-not-executed');
  assert.equal(recovered.digest, prepared.digest);
  assert.deepEqual(preparedOperation(recovered), preparedOperation(prepared));
  await fx.observe(resumed, 'release');
  await fx.observe(resumed, 'release');
  const funding = await resumed.execute('funding');
  assert.equal(funding.label, 'Funding only — no model, game or settlement proof.');
  assert.deepEqual(funding.campaigns.map(({ creditedStroops, releasedStroops, releasableStroops }) =>
    [creditedStroops, releasedStroops, releasableStroops]), [['1000', '100', '900'], ['1000', '0', '1000']]);
  await assert.rejects(resumed.execute('recover release confirmed-not-executed'));
  await resumed.execute('prepare open');
  await fx.observe(resumed, 'open');
  await fx.close(resumed);

  const active = fx.open({ apiKey: undefined });
  assert.equal((await active.execute('status')).phase, 'active');
  await assert.rejects(active.execute('meter'));
  assert.deepEqual(fx.calls, []);
  assert.deepEqual(fx.signerCalls, []);
});

test('approved deposits require the right route order and cannot be credited to another run', async t => {
  const fx = await setup(t);
  const first = fx.open();
  await assert.rejects(fx.deposits(first, true));
  await assert.rejects(first.execute('prepare release'));
  await fx.deposits(first);
  await fx.deposits(first);
  await fx.close(first);

  const another = fx.approval({ ...fx.config, pins: { ...fx.config.pins, releaseId: 'ed'.repeat(16) } }, 'another');
  const second = fx.open({ approved: another });
  await assert.rejects(fx.deposits(second));
  assert.equal((await second.execute('status')).phase, 'initial');
  await assert.rejects(second.execute('prepare release'));
});

test('a funded meter does not dispatch when the approved signer bytes do not match', async t => {
  const fx = await setup(t);
  const wrong = fx.approval({ ...fx.config, signer: { ...fx.config.signer, sha256: '00'.repeat(32) } }, 'wrong-signer');
  const operator = fx.open({ approved: wrong });
  await fx.activate(operator);
  await assert.rejects(operator.execute('meter'));
  const status = await operator.execute('status');
  assert.equal(status.phase, 'active');
  assert.equal(status.pendingAuthorization, null);
  assert.equal(status.authorizedStroops, '0');
  assert.deepEqual(fx.calls, []);
  assert.deepEqual(fx.signerCalls, []);
});

test('an unreviewed checkout does not consume the start; an out-of-scope voucher cannot authorize after reopening', async t => {
  const fx = await setup(t);
  const rejected = fx.open({ reviewedCheckout() { throw new Error('checkout differs from approval'); } });
  await fx.activate(rejected);
  await assert.rejects(rejected.execute('meter'));
  assert.deepEqual(fx.calls, []);
  assert.deepEqual(fx.signerCalls, []);
  await fx.close(rejected);

  const reviewed = fx.open({ async authorize(_signer, request) {
    fx.signerCalls.push(request);
    return { challenge: request.challenge,
      payload: { action: 'voucher', amount: request.cumulativeStroops, signature: otherCommitmentSignature } };
  } });
  await assert.rejects(reviewed.execute('meter'));
  assert.deepEqual(fx.reviews, [revision]);
  assert.equal(fx.calls.length, 1);
  assert.equal(fx.signerCalls.length, 1);
  const pending = await reviewed.execute('status');
  assert.equal(pending.pendingAuthorization, fx.signerCalls[0].challenge.id);
  assert.equal(pending.authorizedStroops, '0');
});

test('Stop fences a signer handoff; restart cannot retry it and only a verified refund reconciles', async t => {
  const fx = await setup(t, { settlement: 'delayed' });
  const { promise: handedOff, resolve: received } = Promise.withResolvers();
  const operator = fx.open({ authorize(_signer, request, signal) {
    fx.signerCalls.push(request);
    received({ request, signal });
    return new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  } });
  await fx.activate(operator);
  const refused = assert.rejects(operator.execute('meter'));
  const { request, signal } = await Promise.race([
    handedOff,
    refused.then(() => assert.fail('meter stopped before sending the measured authorization request')),
  ]);
  assert.deepEqual(fx.calls, [{ method: 'POST', url: '/api/v1/chat/completions', body: {
    model, messages: [{ role: 'user', content: 'Reply with the digit 1.' }], stream: false, max_completion_tokens: 10,
  } }]);
  assert.equal(request.challenge.request.channel, fx.config.pins.instance);
  assert.equal(request.challenge.request.amount, '37');
  assert.equal(request.cumulativeStroops, '37');
  operator.stop();
  assert.equal(signal.aborted, true);
  await refused;
  assert.equal((await operator.execute('status')).pendingAuthorization, request.challenge.id);
  await assert.rejects(operator.execute('meter'));
  await assert.rejects(operator.execute('prepare close'));
  await fx.close(operator);

  const resumed = fx.open();
  const pending = await resumed.execute('status');
  assert.equal(pending.pendingAuthorization, request.challenge.id);
  assert.equal(pending.authorizedStroops, '0');
  await assert.rejects(resumed.execute('meter'));
  await assert.rejects(resumed.execute('prepare close'));
  const other = request.challenge.id === 'ee'.repeat(16) ? 'ff'.repeat(16) : 'ee'.repeat(16);
  await assert.rejects(resumed.execute(`reconcile unsigned ${other}`));
  assert.equal((await resumed.execute('status')).pendingAuthorization, request.challenge.id);
  await resumed.execute(`reconcile unsigned ${request.challenge.id}`);
  assert.equal((await resumed.execute('status')).pendingAuthorization, null);
  await assert.rejects(resumed.execute('meter'), 'clearing an unsigned intent does not permit another model call');
  assert.equal(preparedOperation(await resumed.execute('prepare close')).kind, 'close_start');
  assert.equal((await resumed.execute('status')).phase, 'waiting');
  await assert.rejects(resumed.execute('prepare refund'), 'a prepared close-start is not an observed close-start');
  await fx.observe(resumed, 'close_start');
  assert.equal((await resumed.execute('status')).phase, 'refund-pending');
  await assert.rejects(resumed.execute('prepare refund'), 'the refund is not effective yet');
  assert.equal(preparedOperation(await fx.prepareEffectiveRefund(resumed)).kind, 'refund');
  assert.equal((await resumed.execute('status')).phase, 'refunding');
  await fx.observe(resumed, 'refund');
  assert.equal((await resumed.execute('status')).phase, 'reconciled');
  await assert.rejects(resumed.execute('export'));
  assert.equal(fx.calls.length, 1);
  assert.equal(fx.signerCalls.length, 1);
});

test('an unused match can settle all funds without becoming exportable', async t => {
  const fx = await setup(t, { settlement: 'delayed' });
  const match = fx.approval({ ...fx.config, purpose: 'match' }, 'match');
  const operator = fx.open({ approved: match });
  await fx.activate(operator);
  await assert.rejects(operator.execute('meter'));
  await assert.rejects(operator.execute('play'), 'the ballot cannot fit the approved prompt envelope');
  assert.throws(() => readFileSync(join(fx.root, fx.config.pins.releaseId, 'started')), {code:'ENOENT'});
  await assert.rejects(operator.execute('export'));
  operator.stop();
  await operator.execute('prepare close');
  await fx.observe(operator, 'close_start');
  await fx.prepareEffectiveRefund(operator);
  await fx.observe(operator, 'refund');
  assert.equal((await operator.execute('status')).phase, 'reconciled');
  await assert.rejects(operator.execute('export'));
  assert.deepEqual(fx.calls, []);
  assert.deepEqual(fx.signerCalls, []);
});
