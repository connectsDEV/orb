import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openLobbyDemo } from './local.mjs';

async function open(t, options = {}) {
  let at = 1_000_000;
  const lobby = await openLobbyDemo({ tickMs: 0, clock: () => at, inviteTtlMs: 10_000,
    graceMs: 4000, idleMs: 90_000, spectatorDelayMs: 2000, ...options });
  t.after(() => lobby.close());
  async function call(route, data, session, status = 200) {
    const headers = {};
    if (session) headers.Authorization = `Bearer ${session}`;
    if (data !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(`${lobby.url}/api/${route}`, data === undefined ? { headers } : {
      method: 'POST', headers, body: JSON.stringify(data),
    });
    const reply = await response.json();
    assert.equal(response.status, status, `${route}: ${reply.error ?? 'unexpected status'}`);
    return reply;
  }
  const create = (name, visibility = 'private') => call('create', { name, visibility });
  const invite = async (session, role) => (await call('invite', { role }, session)).invite;
  const enter = (name, { code }) => call('join', { name, code });
  const ready = session => call('ready', { ready: true }, session);
  const state = async session => (await call('state', undefined, session)).state;
  return { ...lobby, call, create, invite, enter, ready, state, tick: ms => { at += ms; } };
}

test('public matching requires opt-in and does not find an available private room', async t => {
  const { call, create, state } = await open(t);
  const privateHost = await create('Private');
  assert.deepEqual(await call('match', { name: 'Ada', optIn: false }, null, 403), { error: 'opt_in_required' });
  const first = await call('match', { name: 'Ada', optIn: true });
  const second = await call('match', { name: 'Bo', optIn: true });
  assert.notEqual(second.state.room.id, privateHost.state.room.id);
  assert.equal(first.state.room.id, second.state.room.id);
  assert.equal(second.state.room.visibility, 'public');
  assert.equal(second.state.you.generation, null);
  assert.deepEqual(second.state.room.seats.map(({ id, team }) => [id, team]), [['L', 'L'], ['R', 'R']]);
  assert.deepEqual(await call('start', {}, second.session, 403), { error: 'forbidden' });
  assert.deepEqual(await call('start', {}, first.session, 409), { error: 'not_ready' });
  const third = await call('match', { name: 'Cy', optIn: true });
  assert.notEqual(third.state.room.id, first.state.room.id);
  assert.deepEqual((await state(privateHost.session)).room.members.map(member => member.name), ['Private']);
});

test('concurrent distinct invites cannot overbook the last slot; reuse and expiry do not admit', async t => {
  const { url, call, create, invite, state, tick } = await open(t);
  const host = await create('Host');
  const [a, b, old, shared] = await Promise.all([
    invite(host.session, 'player'), invite(host.session, 'player'), invite(host.session, 'spectator'), invite(host.session, 'spectator'),
  ]);
  assert.equal(a.link, `${url}/#invite=${a.code}`);
  assert.deepEqual(await call('state', undefined, a.code, 401), { error: 'unauthenticated' });
  const attempt = async (name, ticket) => {
    const response = await fetch(`${url}/api/join`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, code: ticket.code }) });
    return { ticket, status: response.status, result: await response.json() };
  };
  const results = await Promise.all([attempt('Ada', a), attempt('Bo', b)]);
  assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
  const winner = results.find(result => result.status === 200);
  const loser = results.find(result => result.status === 409);
  assert.deepEqual(loser.result, { error: 'full' });
  assert.equal(winner.result.state.you.generation, null);
  assert.equal(winner.result.state.room.game, null);
  assert.equal((await state(host.session)).room.members.length, 2);
  assert.deepEqual(await call('join', { name: 'Replay', code: winner.ticket.code }, null, 409), { error: 'invite_used' });
  const simultaneous = await Promise.all([attempt('Cy', shared), attempt('Dee', shared)]);
  assert.deepEqual(simultaneous.map(result => result.status).sort(), [200, 409]);
  assert.deepEqual(simultaneous.find(result => result.status === 409).result, { error: 'invite_used' });
  assert.equal((await state(host.session)).room.members.filter(member => member.role === 'spectator').length, 1);
  assert.deepEqual(await call('join', { name: 'Unknown', code: 'WRONGCODE' }, null, 404), { error: 'invite_invalid' });
  tick(10_000);
  assert.deepEqual(await call('join', { name: 'Late', code: old.code }, null, 410), { error: 'invite_expired' });
});

test('ready humans start Beacon; handoff fences kicked authority and only the nominated spectator can accept', async t => {
  const { call, create, invite, enter, ready, state, tick } = await open(t);
  const host = await create('Ada');
  const guest = await enter('Bo', await invite(host.session, 'player'));
  const spectator = await enter('Cy', await invite(host.session, 'spectator'));
  await ready(host.session);
  assert.deepEqual(await call('start', {}, host.session, 409), { error: 'not_ready' });
  await ready(guest.session);
  tick(9000); // Waiting in a lobby does not use up any Beacon turn.
  const start = (await call('start', {}, host.session)).state;
  assert.equal(start.room.game.public.turn, 1);
  assert.equal(start.you.generation, 1);
  assert.equal((await state(spectator.session)).room.game, null);
  assert.deepEqual(await call('action', { choice: 'push', turn: 1 }, spectator.session, 403), { error: 'forbidden' });
  const push = await call('action', { choice: 'push', turn: 1 }, guest.session);
  assert.equal(push.action.status, 'applied');
  assert.equal(push.state.room.game.private.intent.choice, 'push');
  assert.deepEqual((await call('action', { choice: 'push', turn: 1 }, guest.session)).action, push.action);
  assert.deepEqual(await call('action', { choice: 'hold', turn: 1 }, guest.session, 409), { error: 'conflict' });
  assert.equal((await state(host.session)).room.game.private.intent, null);
  tick(2000);
  const watched = await state(spectator.session);
  assert.deepEqual(Object.keys(watched.room.game), ['public']);
  assert.equal(watched.room.game.public.position, 4);
  assert.equal(watched.you.canAct, false);
  assert.deepEqual(await call('promote', { memberId: spectator.state.you.id }, host.session, 409), { error: 'no_seat' });
  assert.deepEqual(await call('promote', { memberId: spectator.state.you.id }, spectator.session, 409), { error: 'no_promotion' });
  await call('kick', { memberId: guest.state.you.id }, host.session);
  assert.deepEqual(await call('resume', {}, guest.session, 401), { error: 'revoked' });
  assert.deepEqual(await call('action', { choice: 'push', turn: 1 }, guest.session, 401), { error: 'revoked' });
  await call('promote', { memberId: spectator.state.you.id }, host.session);
  const nominated = await state(spectator.session);
  assert.equal(nominated.you.role, 'spectator');
  assert.equal(nominated.you.promotion.seatId, 'R');
  assert.deepEqual(await call('action', { choice: 'push', turn: 1 }, spectator.session, 403), { error: 'forbidden' });
  const promoted = (await call('promote', { memberId: spectator.state.you.id }, spectator.session)).state;
  assert.equal(promoted.you.id, spectator.state.you.id);
  assert.equal(promoted.you.seatId, 'R');
  assert.equal(promoted.you.generation, 2);
  assert.equal(promoted.room.game.private.intent, null);
  tick(1000);
  assert.equal((await state(spectator.session)).room.game.public.position, 5);
  assert.deepEqual(await call('action', { choice: 'hold', turn: 1 }, spectator.session, 409), { error: 'stale' });
  const effective = await call('action', { choice: 'push', turn: 2 }, spectator.session);
  assert.equal(effective.action.status, 'applied');
  assert.equal(effective.state.room.game.private.intent.choice, 'push');
  await call('leave', {}, host.session);
  assert.equal((await state(spectator.session)).you.isHost, true);
  assert.deepEqual(await call('resume', {}, host.session, 401), { error: 'revoked' });
});

test('an unused invitation cannot outlive the host that granted it', async t => {
  const { call, create, invite, enter } = await open(t);
  const host = await create('Ada');
  const player = await enter('Bo', await invite(host.session, 'player'));
  const unused = await invite(host.session, 'spectator');
  await call('disconnect', {}, host.session);
  await call('resume', {}, host.session);
  assert.deepEqual(await call('join', { name: 'Cy', code: unused.code }, null, 404), { error: 'invite_invalid' });
  const guest = await enter('Cy', await invite(player.session, 'spectator'));
  assert.equal(guest.state.you.role, 'spectator');
});

test('return keeps one member and original generation; at grace equality a departed host cannot return', async t => {
  const { call, create, invite, enter, ready, state, tick } = await open(t);
  const host = await create('Ada');
  const player = await enter('Bo', await invite(host.session, 'player'));
  await ready(host.session);
  await ready(player.session);
  await call('start', {}, host.session);
  const dropped = (await call('disconnect', {}, host.session)).state;
  assert.equal(dropped.you.connected, false);
  assert.equal(dropped.room.game, null);
  const successor = await state(player.session);
  assert.equal(successor.you.isHost, true);
  assert.equal(successor.room.seats[0].memberId, host.state.you.id);
  assert.equal(successor.room.members.find(member => member.id === host.state.you.id).connected, false);
  tick(3999);
  const returned = (await call('resume', {}, host.session)).state;
  assert.equal(returned.you.id, host.state.you.id);
  assert.equal(returned.you.generation, 1);
  assert.equal(returned.you.isHost, false);
  assert.equal(returned.room.members.length, 2);
  await call('disconnect', {}, host.session);
  tick(4000);
  assert.deepEqual(await call('resume', {}, host.session, 401), { error: 'expired' });
  assert.equal((await state(player.session)).room.seats[0].memberId, null);
});

test('bot fills an empty team and spectators receive terminal game state only after the configured delay', async t => {
  const { call, create, invite, enter, ready, state, tick } = await open(t);
  const host = await create('Ada');
  const watcher = await enter('Cy', await invite(host.session, 'spectator'));
  await ready(host.session);
  const start = (await call('start', {}, host.session)).state;
  assert.equal(start.room.members.find(member => member.role === 'bot').seatId, 'R');
  assert.equal(start.room.game.private.intent, null);
  assert.equal((await state(watcher.session)).room.phase, 'lobby');
  for (let turn = 1; turn <= 4; turn++) {
    tick(3000);
    const player = await state(host.session);
    const spectator = await state(watcher.session);
    assert.equal(player.room.game.public.position, 4 + turn);
    assert.equal(spectator.room.game.public.position, 3 + turn);
    assert.deepEqual(Object.keys(spectator.room.game), ['public']);
    assert.equal(spectator.room.game.public.winner, null);
    assert.equal(spectator.room.phase, 'playing');
  }
  assert.equal((await state(host.session)).room.game.public.winner, 'R');
  tick(1999);
  assert.equal((await state(watcher.session)).room.phase, 'playing');
  tick(1);
  const finished = await state(watcher.session);
  assert.equal(finished.room.phase, 'finished');
  assert.equal(finished.room.game.public.winner, 'R');
  assert.deepEqual(Object.keys(finished.room.game), ['public']);
});

test('a spectator can consent to replace a bot without minting a new member or reading its pending intent', async t => {
  const { call, create, invite, enter, ready, state, tick } = await open(t);
  const host = await create('Ada');
  const watcher = await enter('Cy', await invite(host.session, 'spectator'));
  await ready(host.session);
  await call('start', {}, host.session);
  await call('promote', { memberId: watcher.state.you.id }, host.session);
  const taken = (await call('promote', { memberId: watcher.state.you.id }, watcher.session)).state;
  assert.equal(taken.you.id, watcher.state.you.id);
  assert.equal(taken.you.generation, 2);
  assert.equal(taken.room.game.private.intent, null);
  assert.deepEqual(taken.room.members.map(member => member.role), ['player', 'player']);
  tick(3000);
  const next = await state(watcher.session);
  assert.equal(next.room.game.public.position, 5);
  await call('action', { choice: 'hold', turn: 2 }, watcher.session);
  tick(3000);
  assert.equal((await state(host.session)).room.game.public.position, 5);
});

test('the browser assets are same-origin and another origin cannot enter the lobby', async t => {
  const { url } = await open(t);
  for (const [path, type] of [['/', 'text/html'], ['/client.mjs', 'text/javascript'], ['/beacon.mjs', 'text/javascript'], ['/style.css', 'text/css']]) {
    const response = await fetch(`${url}${path}`);
    assert.equal(response.headers.get('content-type'), `${type}; charset=utf-8`);
    assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
    await response.arrayBuffer();
  }
  const response = await fetch(`${url}/api/create`, { method: 'POST', headers: { Origin: 'http://localhost:4444',
    'Content-Type': 'application/json' }, body: JSON.stringify({ visibility: 'private', name: 'Unexpected' }) });
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: 'forbidden' });
});
