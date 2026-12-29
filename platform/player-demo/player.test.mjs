import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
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

test('noninteractive demo launch keeps both output streams private', async () => {
  await assert.rejects(exec(process.execPath, [fileURLToPath(new URL('./demo.mjs', import.meta.url))], { timeout: 4000 }), error => {
    assert.equal(error.code, 1);
    assert.equal(error.stdout.length, 0);
    assert.equal(error.stderr.length, 0);
    return true;
  });
});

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
  const reply = await ui('action', { revision: human.revision, key: 'replacement', choice: 'push', ...human.authority });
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
  const { projection: initial } = await ui('state');
  const delayed = { key: 'pre-handoff-click', revision: initial.revision, choice: 'push', ...initial.authority };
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
  assert.equal(delayed.generation, 1);
  assert.equal(human.authority.generation, 3);
  assert.equal(human.revision, delayed.revision);
  assert.deepEqual(await ui('action', delayed), { error: 'revoked' });
  const replacement = { key: 'human-replacement', revision: human.revision, choice: 'push' };
  assert.deepEqual(await ui('action', replacement), { error: 'malformed' });
  assert.deepEqual(await ui('action', { ...replacement, ...human.authority, seatId: 'R' }), { error: 'revoked' });
  assert.equal((await ui('action', { ...replacement, ...human.authority })).status, 'proposed');
  const after = (await ui('state')).projection.public;
  assert.equal(after.turns, 1);
  assert.equal(after.position, 5);
  assert.equal(after.lastGeneration, human.authority.generation);
});

test('independent host revocation cannot be reclaimed by a pending code', { timeout: 10_000 }, async t => {
  for (const revokeDuringRedemption of [false, true]) {
    await t.test(revokeDuringRedemption ? 'host revokes before the bound surrender reaches the room' : 'host revokes before redemption', async sub => {
      const { origin, ui, revokeHuman } = await setup(sub, {
        humanSurrender: revokeDuringRedemption ? async (send, revoke) => { await revoke(); return send(); } : undefined,
      });
      const { projection } = await ui('state');
      const consent = await ui('pair');
      if (!revokeDuringRedemption) assert.equal((await revokeHuman(projection.authority)).result.status, 'vacant');
      await tryPair(origin, consent.pairCode, /(?:revoked|forbidden)/);
      assert.deepEqual((await ui('state')).projection.authority, null);
      assert.deepEqual(await ui('pair'), { error: 'revoked' });
      assert.deepEqual(await ui('action', { key: 'not-restored', revision: projection.revision, choice: 'push',
        ...projection.authority }), { error: 'revoked' });
    });
  }
});

test('a draining human surrender is restored only after the game reconciles', { timeout: 10_000 }, async t => {
  let defer = true;
  const { origin, ui } = await setup(t, { deferOutcome: () => defer });
  const { projection } = await ui('state');
  const humanAction = { key: 'before-pairing', revision: projection.revision, choice: 'push', ...projection.authority };
  assert.equal((await ui('action', humanAction)).status, 'proposed');
  const { pairCode } = await ui('pair');
  await tryPair(origin, pairCode, /^bagle-kit player-mcp: pending_effect/m);
  const draining = await ui('state');
  assert.equal(draining.projection.authority, null);
  assert.equal(draining.draining, true);
  defer = false;
  const { projection: restored } = await eventually(() => ui('state'), state => !!state.projection.authority);
  assert.ok(restored.authority.generation > projection.authority.generation);
  assert.equal(restored.public.turns, 1);
});

test('a lost surrender reply preserves draining until the trusted receipt and game outcome are known', { timeout: 10_000 }, async t => {
  let defer = true;
  let evidenceReady = false;
  const { origin, ui } = await setup(t, {
    deferOutcome: () => defer,
    humanSurrender: async send => {
      await send();
      throw new TypeError('Trusted room surrender reply was lost');
    },
    surrenderEvidence: read => {
      if (!evidenceReady) throw new TypeError('Trusted room evidence read failed');
      return read();
    },
  });
  const { projection } = await ui('state');
  assert.equal((await ui('action', { key: 'pending-before-lost-surrender', revision: projection.revision, choice: 'push',
    ...projection.authority })).status, 'proposed');
  const consent = await ui('pair');
  await tryPair(origin, consent.pairCode, /^bagle-kit player-mcp: unavailable/m);
  assert.deepEqual(await ui('revoke'), { status: 'draining' });
  const suspended = await ui('state');
  assert.equal(suspended.active, null);
  assert.equal(suspended.projection.authority, null);
  assert.equal(suspended.draining, true);
  assert.deepEqual(await ui('pair'), { error: 'unavailable' });
  evidenceReady = true;
  assert.deepEqual(await ui('revoke'), { status: 'draining' });
  defer = false;
  const { projection: resumed } = await eventually(() => ui('state'), state => !!state.projection.authority);
  assert.ok(resumed.authority.generation > projection.authority.generation);
  assert.equal(resumed.public.turns, 1);
  assert.deepEqual(await ui('revoke'), { status: 'left' });
  await tryPair(origin, consent.pairCode, /forbidden/);
});

test('handback recovers the same human after the player UI is suspended', { timeout: 10_000 }, async t => {
  for (const idleAge of [65_000, 76_000]) {
    await t.test(idleAge === 65_000 ? 'resume within grace' : 'fresh spectator admission after grace', async sub => {
      let time = Date.now();
      const { origin, ui } = await setup(sub, { clock: () => time });
      const { pairCode } = await ui('pair');
      const { call } = await bridge(sub, origin, pairCode);
      const agent = result(await call('game_observe'));
      time += 40_000;
      result(await call('game_observe'));
      time += idleAge - 40_000;
      assert.equal(result(await call('game_observe')).agentId, agent.agentId);
      assert.deepEqual(result(await call('game_leave')), { status: 'left' });
      const recovered = await ui('state');
      assert.equal(recovered.projection.authority.seatId, agent.projection.authority.seatId);
      assert.ok(recovered.projection.authority.generation > agent.projection.authority.generation);
      assert.equal(recovered.projection.private.marker, 'private-L');
      assert.equal((await ui('action', { key: 'after-idle', revision: recovered.projection.revision, choice: 'push',
        ...recovered.projection.authority })).status, 'proposed');
      assert.equal((await ui('state')).projection.public.lastGeneration, recovered.projection.authority.generation);
    });
  }
});

test('trusted UI polling does not keep the player agent alive after room idle and grace', { timeout: 10_000 }, async t => {
  let time = Date.now();
  const { origin, ui } = await setup(t, { clock: () => time });
  const consent = await ui('pair');
  const { call } = await bridge(t, origin, consent.pairCode);
  const latest = result(await call('game_observe'));
  for (const lapse of [20_000, 20_000, 19_000]) {
    time += lapse;
    assert.equal((await ui('state')).active.agentId, latest.agentId);
  }
  time += 16_000; // exact 60 s idle + 15 s grace, before the 120 s pairing lease expires
  assert.ok(time < latest.expiresAtMs);
  const state = await ui('state');
  assert.equal(state.active, null);
  await reject(call('game_observe'), /^revoked$/);
});

test('an expired decision does not expire the independent policy’s seat', { timeout: 10_000 }, async t => {
  let time = Date.now();
  const turnMs = 3000;
  let nextAction = true;
  const { origin, ui } = await setup(t, { clock: () => time, turnMs,
    agentRequest: (op, send) => {
      if (op === 'action' && nextAction) { nextAction = false; time += turnMs; }
      return send();
    },
  });
  const { pairCode } = await ui('pair');
  const { policy, close } = await launchPolicy(origin, pairCode);
  t.after(close);
  const first = await policy.observe();
  const refusal = await policy.act();
  assert.equal(refusal.status, 'rejected');
  assert.equal(refusal.code, 'decision_expired');
  assert.equal((await ui('state')).projection.public.turns, 0);
  const next = await policy.observe();
  assert.equal(next.status, 'observed');
  assert.equal(next.generation, first.generation);
  assert.ok(next.revision > first.revision);
  assert.equal((await policy.act()).status, 'proposed');
  assert.equal((await ui('state')).projection.public.turns, 1);
});

test('losing a committed v2 room reply keeps the independent policy unknown with no resend', { timeout: 10_000 }, async t => {
  let intercepted = false;
  const { origin, ui } = await setup(t, { agentRequest: async (op, send) => {
    const response = await send();
    if (op === 'action' && !intercepted) {
      intercepted = true;
      await response.body.cancel();
      throw new TypeError('Local carrier disconnected after submitting');
    }
    return response;
  } });
  const { pairCode } = await ui('pair');
  const { policy, close } = await launchPolicy(origin, pairCode);
  t.after(close);
  const before = await policy.observe();
  const action = await policy.act();
  assert.equal(action.status, 'unknown');
  assert.equal(action.code, 'unavailable');
  const after = await eventually(() => policy.observe(), view => view.revision > before.revision && view.choiceCount > 0);
  assert.equal(after.generation, before.generation);
  assert.equal((await policy.act()).status, 'unknown');
  assert.equal((await ui('state')).projection.public.turns, 1);
});

test('a failed snapshot after poll does not discard the original terminal outcome', { timeout: 10_000 }, async t => {
  let failNextSnapshot = false;
  const { origin, ui } = await setup(t, { agentRequest: async (op, send) => {
    const response = await send();
    if (op === '/events' && (await response.clone().text()).includes('"name":"outcome"')) failNextSnapshot = true;
    if (op === 'snapshot' && failNextSnapshot) {
      failNextSnapshot = false;
      await response.body.cancel();
      throw new TypeError('Local carrier lost snapshot reply after consuming outcome');
    }
    return response;
  } });
  const { pairCode } = await ui('pair');
  const { policy, close } = await launchPolicy(origin, pairCode);
  t.after(close);
  const action = await policy.act();
  assert.equal(action.status, 'proposed');
  const failure = await eventually(() => policy.wait(0), reply => reply.status === 'unavailable' || !!reply.outcome);
  assert.equal(failure.status, 'unavailable');
  const recovered = await policy.wait(0);
  assert.deepEqual(recovered.outcome, { status: 'applied', submissionId: action.submissionId });
  assert.equal((await policy.wait(0)).outcome, undefined);
  assert.equal((await ui('state')).projection.public.turns, 1);
});
