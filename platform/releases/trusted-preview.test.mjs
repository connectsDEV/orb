import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { openStudio } from './trusted-preview.mjs';

function studio(t) {
  const host = openStudio();
  t.after(() => host.close());
  return host.command;
}

async function build(run, tenant, version) {
  const plan = await run(`${tenant} plan ${version}`);
  const result = await run(`${tenant} build ${plan.reviewId}`);
  assert.equal(result.artifact, plan.id);
  return plan;
}

async function launch(run, command) {
  const code = randomBytes(16).toString('hex');
  const ticket = await run(`${command} ${code}`);
  const post = (path, key = code, origin = ticket.url) => fetch(ticket.url + path, {
    method: 'POST', headers: { origin }, body: `code=${key}`,
  });
  return { ...ticket, post, code };
}

async function enter(ticket, version, seat) {
  const page = await ticket.post('/open');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /^text\/html/);
  const { artifact, ...revision } = await (await ticket.post('/revision')).json();
  assert.equal(artifact, ticket.artifact);
  assert.deepEqual(revision, { version, seat, tenant: ticket.tenant });
}

test('only the paired origin can open a reviewed build; staging fences the browser and needs fresh reads', async t => {
  const run = studio(t);
  await assert.rejects(run('alpha plan 2.0.0'), { code: 'fixture_changed' });
  const plan = await run('alpha plan 1.0.0');
  await assert.rejects(run(`alpha build ${'0'.repeat(64)}`), { code: 'review_changed' });
  await run(`alpha build ${plan.reviewId}`);
  await build(run, 'beta', '1.0.0');
  const a = await launch(run, 'alpha preview');
  const b = await launch(run, 'beta preview');
  assert.notEqual(a.url, b.url);
  assert.notEqual(a.artifact, b.artifact);
  for (const request of [a.post('/open', b.code), a.post('/open', a.code, b.url), a.post('/revision'),
    a.post('/server.mjs'), a.post('/execute'), fetch(`${a.url}/open?extra=1`)]) {
    const response = await request;
    assert.equal(response.status, 403);
    assert.equal(await response.text(), '');
  }
  assert.equal((await a.post('/open')).status, 200);
  assert.equal((await a.post('/open')).status, 403);
  await assert.rejects(run('alpha stage'), { code: 'invalid_transition' });
  assert.equal((await a.post('/revision')).status, 200);
  await run('alpha stage');
  assert.equal((await a.post('/revision')).status, 403);
  await assert.rejects(run('alpha promote'), { code: 'invalid_transition' });
  await enter(await launch(run, 'alpha preview'), '1.0.0', 'L');
  await run('alpha promote');
  await enter(b, '1.0.0', 'L');
});

test('rollback admits the old revision while the pinned room can finish; failed Alpha cannot interrupt Beta', async t => {
  const run = studio(t);
  async function promote(tenant, version, seat) {
    const plan = await build(run, tenant, version);
    await enter(await launch(run, `${tenant} preview`), version, seat);
    await run(`${tenant} stage`);
    await enter(await launch(run, `${tenant} preview`), version, seat);
    await run(`${tenant} promote`);
    return plan;
  }
  await promote('beta', '1.0.0', 'L');
  const control = await launch(run, 'beta admit');
  await enter(control, '1.0.0', 'L');
  const first = await promote('alpha', '1.0.0', 'L');
  const second = await promote('alpha', '1.0.1', 'R');
  assert.equal(second.base, first.id);
  assert.deepEqual(second.changes.files.map(item => item.after.path), ['revision.json']);
  await assert.rejects(run(`alpha select ${control.artifact}`), { code: 'unavailable' });
  const selected = await run(`alpha select ${first.id}`);
  assert.equal(selected.selected, first.id);
  assert.equal(selected.active, second.id);
  await run(`alpha select ${second.id}`);
  const pinned = await launch(run, 'alpha admit');
  await enter(pinned, '1.0.1', 'R');
  await run('alpha rollback');
  await assert.rejects(run('alpha drain'), { code: 'draining' });
  const fresh = await launch(run, 'alpha admit');
  assert.equal(fresh.artifact, first.id);
  await enter(fresh, '1.0.0', 'L');
  assert.equal((await (await pinned.post('/revision')).json()).artifact, second.id);
  assert.equal((await pinned.post('/end')).status, 204);
  assert.equal((await pinned.post('/revision')).status, 403);
  await run('alpha drain');
  await run('alpha fail');
  assert.equal((await fresh.post('/revision')).status, 403);
  await assert.rejects(launch(run, 'alpha admit'), { code: 'unavailable' });
  assert.equal((await (await control.post('/revision')).json()).artifact, control.artifact);
  await enter(await launch(run, 'beta admit'), '1.0.0', 'L');
});
