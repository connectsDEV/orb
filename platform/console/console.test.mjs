import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { listenConsole } from './server.mjs';

async function session(app, role, ...projects) {
  const key = randomBytes(32).toString('hex');
  const post = async (body, origin = app.url, path = '/api') => {
    const response = await fetch(app.url + path, { method: 'POST', body: JSON.stringify(body),
      headers: { origin, authorization: `Bearer ${key}`, 'content-type': 'application/json' } });
    return { status: response.status, ...await response.json() };
  };
  const { code } = await post({}, app.url, '/request');
  assert.equal((await post({ action: 'state' })).status, 403);
  app.allow(code, role, projects);
  assert.throws(() => app.allow(code, 'creator', projects));
  return (action = 'state', data = {}, project = projects[0], origin) => post({ project, action, ...data }, origin);
}

async function setup(t) {
  const app = await listenConsole();
  t.after(() => app.close());
  return { app, creator: await session(app, 'creator', 'alpha', 'beta'), operator: await session(app, 'operator', 'alpha'),
    player: await session(app, 'player', 'alpha'), other: await session(app, 'creator', 'beta') };
}

test('approval binds the tab to its project and role, not URL, JSON or ambient browser state', async t => {
  const { creator, operator, player, other } = await setup(t);
  const { state } = await creator();
  assert.deepEqual(state.releases.artifacts, []);
  assert.deepEqual(state.events, []);
  assert.deepEqual(state.saves, []);
  assert.equal(state.activeUsers, 0);
  assert.deepEqual(state.projects, ['alpha', 'beta']);
  assert.equal((await other('state', {}, 'alpha')).status, 403);
  assert.equal((await operator('state', {}, 'beta')).status, 403);
  assert.equal((await operator('build', { version: '1.0.0' })).status, 403);
  assert.equal((await player('state', { role: 'creator' })).status, 400);
  assert.equal((await creator('state', {}, 'alpha', 'http://localhost')).status, 403);
  assert.equal((await creator('build', { version: '../evil' })).status, 400);
  assert.equal((await creator('build', { version: '1.0.0', path: 'external' })).status, 400);
  assert.equal((await player()).state.audit, undefined);
  assert.equal((await operator()).state.saves, undefined);
  assert.equal((await creator()).state.releases.artifacts.length, 0);
});

async function ok(work) {
  const response = await work;
  assert.equal(response.status, 200, response.error);
  return response;
}

async function promote(creator, version) {
  const { result: { artifact } } = await ok(creator('build', { version }));
  assert.equal((await creator('stage', { artifact })).error, 'invalid_transition');
  for (const action of ['stage', 'promote']) {
    const { result: { url, pairing } } = await ok(creator('preview', { artifact }));
    for (const path of ['/open', '/revision']) {
      const response = await fetch(url + path, { method: 'POST', headers: { origin: url }, body: `code=${pairing}` });
      assert.equal(response.status, 200);
      if (path === '/revision') assert.equal((await response.json()).version, version);
      else await response.text();
    }
    await ok(creator(action, { artifact }));
  }
  return artifact;
}

const event = { eventId: 'opening' };
const content = { version: 'winter', points: 3, price: 125, cosmetic: 'crest' };

async function openEvent(desk) {
  const { creator, operator, player } = desk;
  const artifact = await promote(creator, '1.0.0');
  await ok(creator('publish', { ...content, artifact }));
  await ok(creator('feature', { version: content.version }));
  await ok(creator('schedule', { ...event, seasonId: 'winter-cup', duration: 90 }));
  await ok(creator('activate', event));
  await ok(operator('open', event));
  await ok(player('join', event));
  return artifact;
}

test('promotions, grant retries, event pins and rollback reach independent player and operator views', async t => {
  const desk = await setup(t);
  const { creator, operator, player, other } = desk;
  const artifact = await openEvent(desk);
  assert.equal((await other('preview', { artifact })).status, 403);
  for (const price of [-10, 0.25, '125']) {
    assert.equal((await creator('publish', { ...content, artifact, version: 'unused', price })).status, 400);
  }
  const second = await promote(creator, '1.0.1');
  await ok(creator('publish', { ...content, artifact: second, version: 'spring', price: 200, points: 9 }));
  await ok(creator('feature', { version: 'spring' }));
  const { state } = await ok(player('play', { ...event, choice: 'push', turn: 1 }));
  assert.equal(state.events[0].content.configuration.price, 125);
  assert.equal(state.events[0].room.buildId, artifact);
  assert.equal(state.events[0].stats.score, 3);
  assert.equal((await player('play', { ...event, choice: 'push', turn: 1 })).status, 409);
  const grant = { grantId: 'welcome', quantity: 2, itemId: 'crest' };
  assert.equal((await operator('grant', grant)).status, 403);
  assert.equal((await player('grant', grant)).status, 403);
  assert.equal((await creator('grant', grant, 'beta')).status, 409);
  assert.equal((await ok(creator('grant', grant))).result.status, 'granted');
  assert.equal((await ok(creator('grant', grant))).result.status, 'duplicate');
  assert.equal((await creator('grant', { ...grant, quantity: 3 })).status, 409);
  const returning = await ok(player('return'));
  assert.deepEqual(returning.state.save.inventory, { crest: 2 });
  assert.equal(returning.state.save.progress.score, 3);
  assert.equal((await creator()).state.saves.length, 2);
  assert.equal(JSON.stringify((await operator()).state).includes('welcome'), false);
  assert.deepEqual((await other()).state.saves, []);
  await ok(creator('suspend'));
  assert.equal((await player('play', { ...event, choice: 'hold', turn: 2 })).status, 409);
  await ok(creator('rollback', { artifact: second }));
  await ok(creator('retire', { artifact: second }));
  await ok(creator('feature', { version: 'winter' }));
  await ok(creator('resume'));
  assert.equal((await operator()).state.releases.active, artifact);
  const completed = await ok(operator('complete', event));
  assert.equal(completed.state.events[0].status, 'completed');
  assert.equal(completed.state.activeUsers, 0);
  assert.equal((await player('join', event)).status, 409);
});

test('delegation requires consent; a stale measured decision is stopped and reconciled once without replay', async t => {
  const desk = await setup(t);
  const { app, operator, creator, player, other } = desk;
  await openEvent(desk);
  const room = response => response.state.events[0].room;
  const delegated = room(await ok(player('delegate', event)));
  assert.equal(delegated.controller, 'Agent');
  assert.equal((await operator('dispatch', event)).status, 409);
  assert.equal((await player('play', { ...event, choice: 'hold', turn: 1 })).status, 409);
  const { generation, revision } = delegated.offer;
  assert.equal((await player('consent', { ...event, generation: generation + 1, revision })).status, 409);
  await ok(player('consent', { ...event, generation, revision }));
  const attempts = await Promise.all([operator('dispatch', event), operator('dispatch', event)]);
  assert.deepEqual(attempts.map(reply => reply.status).sort(), [200, 409]);
  const interrupted = room(attempts.find(reply => reply.status === 200));
  assert.equal(interrupted.telemetry, 'stale');
  assert.equal(interrupted.agent.attempts, 0);
  assert.equal((await creator('recover', event)).status, 403);
  assert.equal((await operator('investigate', event)).status, 409);
  assert.equal((await operator('handback', event)).status, 409);
  await assert.rejects(app.exportCut('beta', event.eventId), { code: 'unavailable' });
  assert.equal((await operator('complete', event)).status, 409);
  assert.equal((await operator('dispatch', event)).status, 409);
  assert.equal((await other()).state.events.length, 0);
  await ok(operator('stop', event));
  assert.equal((await operator('recover', event)).status, 409);
  const observed = room(await ok(operator('investigate', event)));
  assert.equal(observed.agent.attempts, 1);
  assert.equal(observed.agent.effect, 'unknown');
  assert.equal(observed.agent.authorized, '37');
  assert.equal(observed.agent.gameEffects, 0);
  const recovered = room(await ok(operator('recover', event)));
  assert.equal(recovered.agent.effect, 'rejected');
  assert.equal(recovered.agent.phase, 'reconciled');
  assert.equal(recovered.agent.extraAttempts, 0);
  assert.equal((await operator('recover', event)).status, 409);
  const handback = room(await ok(operator('handback', event)));
  assert.equal(handback.controller, 'Player');
  assert.ok(handback.generation > generation);
  assert.equal((await operator('dispatch', event)).status, 409);
  const free = await ok(player('play', { ...event, turn: 2, choice: 'hold' }));
  assert.equal(free.state.events[0].stats.confirmedActions, 1);
  assert.equal(room(free).agent, undefined);
  const { charges, effects, interventions } = await app.exportCut('alpha', event.eventId);
  const cli = fileURLToPath(new URL('../sponsor/reconcile.mjs', import.meta.url));
  const proof = JSON.parse(execFileSync(process.execPath, [cli, charges, effects], { encoding: 'utf8' }));
  assert.deepEqual(proof.game, { accepted: 0, rejected: 1, unknown: 0, notSubmitted: 0 });
  assert.equal(proof.charges.authorizedStroops, '37');
  const history = JSON.parse(readFileSync(interventions, 'utf8'));
  assert.equal(history.filter(entry => entry.action === 'dispatch').length, 1);
  const recovery = history.find(entry => entry.action === 'recover' && entry.outcome === 'done');
  assert.ok(recovery.elapsedMs >= 0);
  assert.equal(recovery.cost.extraAttempts, 0);
  assert.equal(recovery.cost.recoveryTariff, '0');
  const fees = proof.charges.fees.filter(row => ['close', 'refund'].includes(row.kind));
  assert.equal(BigInt(recovery.cost.recoveryFees), fees.reduce((sum, row) => sum + BigInt(row.feeStroops), 0n));
  assert.doesNotMatch(JSON.stringify((await operator()).state), /prompt|signature|token|credential|push|hold|recoveryCode|pairing/i);
});
