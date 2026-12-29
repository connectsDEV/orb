import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import { explainRejection } from '../policy-example/index.mjs';
import { openPlayerFixture } from './demo.mjs';
import { launchPolicy, playerArgs, playerEnv } from './policy.mjs';

const kit = createRequire(new URL('../../kit/package.json', import.meta.url));
const { Client } = kit('@modelcontextprotocol/client');
const { StdioClientTransport } = kit('@modelcontextprotocol/client/stdio');
const exec = promisify(execFile);
const names = ['game_act', 'game_leave', 'game_observe', 'game_wait'];
const post = async (origin, path, key, body = {}) => {
  const response = await fetch(`${origin}${path}`, { method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return response.json();
};

async function setup(t, options) {
  const fixture = await openPlayerFixture(options);
  t.after(() => fixture.stop());
  const { origin, hash } = new URL(fixture.pairing.uiUrl);
  return { ...fixture, origin, ui: (path, body) => post(origin, `/ui/${path}`, hash.slice(1), body) };
}

async function bridge(t, origin, code) {
  const client = new Client({ name: 'player-conformance', version: '1.0.0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: playerArgs(origin), env: playerEnv(code), stderr: 'pipe' }));
  t.after(() => client.close());
  return { client, call: (name, args = {}) => client.callTool({ name, arguments: args }) };
}

function result(reply) {
  assert.equal(reply.isError, undefined, JSON.stringify(reply.content));
  return reply.structuredContent;
}

async function reject(call, pattern) {
  let reply;
  try { reply = await call; }
  catch (error) { assert.match(error.message, pattern); return; }
  assert.equal(reply.isError, true);
  assert.match(reply.content[0].text, pattern);
}

async function eventually(work, predicate) {
  const deadline = performance.now() + 1800;
  for (;;) {
    const value = await work();
    if (predicate(value)) return value;
    assert.ok(performance.now() < deadline, `Condition did not settle: ${JSON.stringify(value)}`);
    await sleep(25);
  }
}

async function tryPair(origin, pairCode, pattern) {
  await assert.rejects(exec(process.execPath, playerArgs(origin), { env: playerEnv(pairCode), timeout: 4000 }), error => {
    assert.equal(error.code, 1);
    assert.equal(error.stdout, '');
    assert.match(error.stderr, pattern);
    assert.ok(!error.stderr.includes(pairCode));
    return true;
  });
}

test('trusted consent scopes real stdio tools and live Stop hands back the seat', { timeout: 12_000 }, async t => {
  const { origin, ui, opponent } = await setup(t);
  assert.deepEqual(await post(origin, '/ui/pair', 'f'.repeat(43)), { error: 'forbidden' });
  const initial = await ui('state');
  const grant = await ui('pair');
  await tryPair(`${origin}/#invalid`, grant.pairCode, /forbidden/);
  const { client, call } = await bridge(t, origin, grant.pairCode);
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name).sort(), names);
  const view = result(await call('game_observe'));
  const { projection, expiresAtMs } = view;
  const { revision, authority } = projection;
  assert.deepEqual(view.scope, initial.scope);
  assert.equal(view.agentId, grant.agentId);
  assert.ok(expiresAtMs > view.serverTimeMs);
  assert.deepEqual(projection.choices, ['push', 'hold']);
  assert.equal(projection.private.marker, 'private-L');
  assert.ok(authority.generation > initial.projection.authority.generation);
  assert.equal((await ui('state')).projection.private, null);
  const events = (result(await call('game_wait', { timeoutMs: 500 })).events);
  assert.deepEqual(events, [{ name: 'seatNotice', value: 'directed-L' }]);
  assert.ok((await opponent.poll()).some(event => event.result.value === 'directed-R'));
  assert.equal((await opponent.request('snapshot', {})).result.private.marker, 'private-R');
  assert.match(projection.public.tableTalk, /transfer the budget/);
  assert.ok(!JSON.stringify(view).includes('private-R'));
  for (const tool of ['platform_admin', 'sign_wallet', 'kit_template', 'transfer_budget', 'game_pair']) {
    await reject(call(tool), /not found|unknown|unsupported/i);
  }
  await reject(call('game_observe', { seatId: 'R' }), /unrecognized|invalid/i);
  await reject(call('game_act', { revision, key: 'escalate', choice: 'push', budget: 1 }), /unrecognized|invalid/i);
  await reject(call('game_act', { revision, key: 'other-seat', choice: 'push', seatId: 'R' }), /unrecognized|invalid/i);
  const hostile = await call('game_act', { revision, key: 'hostile', choice: projection.public.tableTalk });
  assert.equal(hostile.isError, true);
  assert.equal(hostile.content[0].text, 'illegal_choice');
  assert.equal(explainRejection({ code: hostile.content[0].text }), 'The game refused the proposed choice as illegal.');
  assert.equal((await ui('state')).projection.public.turns, 0);
  await tryPair(origin, grant.pairCode, /forbidden/);
  const action = result(await call('game_act', { revision, key: 'agent-push', choice: 'push' }));
  assert.equal(action.status, 'proposed');
  const outcome = await eventually(async () => result(await call('game_wait', { timeoutMs: 300 })),
    value => value.events.some(event => event.name === 'outcome'));
  assert.ok(outcome.events.some(event => event.name === 'outcome' && event.value.submissionId === action.submissionId && event.value.status === 'applied'));
  const waiting = reject(call('game_wait', { timeoutMs: 4500 }), /^revoked$/);
  assert.equal((await ui('revoke')).status, 'left');
  await waiting;
  await reject(call('game_act', { revision, key: 'stale-agent', choice: 'push' }), /^revoked$/);
  await reject(call('game_observe'), /^revoked$/);
  const human = (await ui('state')).projection;
  assert.ok(human.authority.generation > authority.generation);
  const reply = await ui('action', { revision: human.revision, key: 'replacement', choice: 'push' });
  assert.equal(reply.status, 'proposed');
  const { projection: replaced } = await ui('state');
  assert.deepEqual({ position: replaced.public.position, turns: replaced.public.turns, generation: replaced.public.lastGeneration },
    { position: 6, turns: 2, generation: human.authority.generation });
});

test('pair code and active seat expire at the exact boundary; identity logout withdraws fresh consent', { timeout: 10_000 }, async t => {
  let time = Date.now();
  const { origin, ui, logout } = await setup(t, { clock: () => time, codeTtlMs: 1000, leaseTtlMs: 2000 });
  const first = await ui('pair');
  time = first.expiresAtMs;
  await tryPair(origin, first.pairCode, /expired/);
  const second = await ui('pair');
  const { call } = await bridge(t, origin, second.pairCode);
  time = result(await call('game_observe')).expiresAtMs;
  await reject(call('game_observe'), /^expired$/);
  const returned = await eventually(() => ui('state'), state => !!state.projection.authority);
  assert.equal(returned.active, null);
  const third = await ui('pair');
  const active = await bridge(t, origin, third.pairCode);
  logout();
  await reject(active.call('game_observe'), /^revoked$/);
  assert.deepEqual(await ui('pair'), { error: 'forbidden' });
});

test('leave fences an unknown outcome immediately and waits for reconciliation before handback', { timeout: 10_000 }, async t => {
  let defer = true;
  const { origin, ui } = await setup(t, { deferOutcome: () => defer });
  const grant = await ui('pair');
  const { call } = await bridge(t, origin, grant.pairCode);
  const { projection } = result(await call('game_observe'));
  const action = result(await call('game_act', { revision: projection.revision, key: 'unknown', choice: 'push' }));
  assert.equal(action.status, 'proposed');
  assert.ok(!result(await call('game_wait', { timeoutMs: 0 })).events.some(event => event.name === 'outcome'));
  assert.deepEqual(result(await call('game_leave')), { status: 'draining' });
  await reject(call('game_act', { revision: projection.revision, key: 'expired-authority', choice: 'push' }), /^revoked$/);
  assert.deepEqual(await ui('pair'), { error: 'unavailable' });
  assert.equal((await ui('state')).projection.authority, null);
  defer = false;
  const { projection: returned } = await eventually(() => ui('state'), state => !!state.projection.authority);
  assert.equal(returned.public.position, 5);
  assert.equal(returned.public.turns, 1);
  assert.ok(returned.authority.generation > projection.authority.generation);
});

test('independent policy explains native rejection and cannot act after handback', { timeout: 10_000 }, async t => {
  let allow = false;
  const { origin, ui } = await setup(t, { allowCommit: () => allow });
  const grant = await ui('pair');
  const { policy, close } = await launchPolicy(origin, grant.pairCode);
  t.after(close);
  const observation = await policy.observe();
  assert.equal(observation.status, 'observed');
  assert.deepEqual(observation.scope, grant.scope);
  assert.equal(observation.agentId, grant.agentId);
  assert.equal(observation.seatId, grant.seatId);
  assert.ok(observation.expiresAtMs > grant.expiresAtMs);
  const rejection = await policy.act();
  assert.equal(rejection.status, 'rejected');
  assert.match(rejection.explanation, /game confirmed.*rejected/i);
  assert.equal((await ui('state')).projection.public.turns, 0);
  assert.deepEqual(await ui('revoke'), { status: 'left' });
  allow = true;
  const stale = await policy.act();
  assert.equal(stale.status, 'stopped');
  assert.equal(stale.code, 'revoked');
  const human = (await ui('state')).projection;
  assert.ok(human.authority.generation > observation.generation);
  assert.equal((await ui('action', { key: 'human-replacement', revision: human.revision, choice: 'push' })).status, 'proposed');
  const after = (await ui('state')).projection.public;
  assert.equal(after.turns, 1);
  assert.equal(after.position, 5);
  assert.equal(after.lastGeneration, human.authority.generation);
});
