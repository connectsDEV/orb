import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { text } from 'node:stream/consumers';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

test('clean private install distinguishes a live two-seat game from a static preview', { timeout: 30000 }, async t => {
  const start = performance.now();
  const root = await mkdtemp(join(tmpdir(), 'bagle-web-'));
  const cwd = join(root, 'game');
  let child;
  t.after(async () => {
    if (child?.kill()) await once(child, 'exit');
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  execFileSync(process.execPath, [fileURLToPath(new URL('./install-web.mjs', import.meta.url)), cwd]);
  const check = url => execFileSync(process.execPath, ['check.mjs', url], { cwd, encoding: 'utf8', stdio: 'pipe' });
  const preview = createServer((_, response) => response.end('<h1>Static preview</h1>'));
  preview.listen(0, '127.0.0.1');
  await once(preview, 'listening');
  try {
    const probe = spawn(process.execPath, ['check.mjs', `http://127.0.0.1:${preview.address().port}`], { cwd });
    const error = text(probe.stderr);
    assert.equal((await once(probe, 'exit'))[0], 1);
    assert.match(await error, /missing host/);
  } finally { preview.close(); }
  child = spawn(process.execPath, ['host.mjs'], { cwd, stdio: ['ignore', 'pipe', 'inherit'] });
  const [url] = await once(createInterface({ input: child.stdout }), 'line', { signal: AbortSignal.timeout(5000) });
  assert.match(check(url), /bagle\/room\/v2.*last-light/);
  async function post(route, data, session) {
    const headers = { 'content-type': 'application/json' };
    if (session) headers.authorization = `Bearer ${session}`;
    const response = await fetch(`${url}/api/${route}`, { method: 'POST', headers, body: JSON.stringify(data) });
    const value = await response.json();
    assert.equal(response.status, 200, `${route}: ${value.error}`);
    return value;
  }
  const attempt = () => randomBytes(32).toString('base64url');
  const a = await post('create', { name: 'Ada', visibility: 'private', attempt: attempt() });
  const { invite } = await post('invite', { role: 'player' }, a.session);
  const b = await post('join', { name: 'Bo', code: invite.code, attempt: attempt() });
  assert.equal(a.state.room.id, b.state.room.id);
  t.diagnostic(`Install to second join (including checks): ${Math.round(performance.now() - start)} ms`);
  for (const player of [a, b]) await post('ready', { ready: true }, player.session);
  const { state } = await post('start', {}, a.session);
  const ambiguous = await fetch(`${url}/api/action`, { method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${a.session}` },
    body: `{"revision":${state.room.game.revision},"choice":{"take":1,"t\\u0061ke":2}}`,
  });
  assert.equal(ambiguous.status, 400);
  const first = await post('action', { choice: { take: 2 }, revision: state.room.game.revision }, a.session);
  assert.equal(first.state.room.game.public.lights, 5);
  const next = await fetch(`${url}/api/state`, { headers: { authorization: `Bearer ${b.session}` } }).then(r => r.json());
  const second = await post('action', { choice: { take: 1 }, revision: next.state.room.game.revision }, b.session);
  assert.equal(second.state.room.game.public.lights, 4);

  await t.test('a public Last Light player resumes the same seat, acts once and loses control when kicked', async t => {
    const { resolve } = createRequire(join(cwd, 'package.json'));
    const { createLobbyClient } = await import(pathToFileURL(resolve('@bagle/lobby/client')).href);
    const { request } = createLobbyClient({ url });
    const match = name => request('match', { name, optIn: true, attempt: attempt() }, { signal: t.signal });
    const ada = await match('Ada');
    const bo = await match('Bo');
    assert.equal(ada.state.room.visibility, 'public');
    assert.equal(bo.state.room.id, ada.state.room.id);
    const player = ({ session }) => (route, data) => request(route, data, { session, signal: t.signal });
    const sun = player(ada);
    const moon = player(bo);
    await sun('ready', { ready: true });
    await moon('ready', { ready: true });
    const { state: started } = await sun('start', {});
    const { id, seatId, generation } = started.you;
    assert.equal(seatId, 'Sun');
    assert.ok(generation > 0);
    assert.equal(started.you.canAct, true);
    assert.equal(started.room.game.public.lights, 7);
    const { revision, choices } = started.room.game;
    const choice = choices.find(choice => choice.take === 2);
    assert.deepEqual(choice, { take: 2 });
    const decision = { choice, revision };

    const reconnectStart = performance.now();
    const { state: disconnected } = await sun('disconnect', {});
    assert.equal(disconnected.you.connected, false);
    assert.equal(disconnected.you.canAct, false);
    await assert.rejects(sun('action', decision), { status: 409, code: 'disconnected' });
    const { state: resumed } = await sun('resume', {});
    const reconnectMs = Math.round(performance.now() - reconnectStart);
    assert.equal(resumed.room.id, started.room.id);
    assert.equal(resumed.room.hostId, bo.state.you.id);
    assert.equal(resumed.room.members.length, 2);
    assert.equal(resumed.you.id, id);
    assert.equal(resumed.you.seatId, seatId);
    assert.equal(resumed.you.generation, generation);
    assert.equal(resumed.you.connected, true);
    assert.equal(resumed.you.canAct, true);
    assert.equal(resumed.room.game.revision, revision);
    assert.equal(resumed.room.game.public.lights, 7);

    const { action, state: played } = await sun('action', decision);
    assert.ok(action.submissionId);
    assert.equal(played.room.game.public.lights, 5);
    const receipt = played.you.receipt ?? (await sun('state')).state.you.receipt;
    assert.deepEqual(receipt, { submissionId: action.submissionId, status: 'applied', revision });
    await assert.rejects(sun('action', decision), { status: 409, code: 'stale' });

    await moon('kick', { memberId: id });
    await assert.rejects(sun('action', decision), { status: 401, code: 'revoked' });
    await assert.rejects(sun('resume', {}), { status: 401, code: 'revoked' });
    await assert.rejects(sun('state'), { status: 401, code: 'revoked' });
    const { state: remaining } = await moon('state');
    assert.equal(remaining.room.seats.find(seat => seat.id === seatId).memberId, null);
    assert.equal(remaining.room.game.public.lights, 5);
    t.diagnostic(`Disconnect through resume (including disconnected action refusal): ${reconnectMs} ms; ` +
      'same seat and generation; lights 7 → 5 → 5; replay 409 stale, revoked action/resume/state 401');
  });
  await writeFile(join(cwd, 'node_modules/@bagle/lobby/package.json'), JSON.stringify({ name: '@bagle/lobby', version: '0.1.0', exports: './server.mjs' }));
  assert.throws(() => check(url), /version mismatch: expected @bagle\/lobby/);
  await writeFile(join(cwd, 'node_modules/@bagle/lobby/package.json'), JSON.stringify({ name: '@bagle/lobby', version: '0.2.0', exports: './server.mjs' }));
  await writeFile(join(cwd, 'game.mjs'), "export const definition = { gameId: 'last-light', definitionVersion: '2' };");
  assert.throws(() => check(url), /incompatible host or game definition/);
  await writeFile(join(cwd, 'game.mjs'), "export const definition = { gameId: 'other', definitionVersion: '1' };");
  assert.throws(() => check(url), /version mismatch/);
});
