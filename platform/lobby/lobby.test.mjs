import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { listenLobby } from '@bagle/lobby';
import { createLobbyClient, partyInviteQr } from '@bagle/lobby/client';
import { openLobbyDemo, room } from './local.mjs';

const admissionRoutes = new Set(['create', 'match', 'join', 'party-create', 'party-join']);
const newAttempt = () => randomBytes(32).toString('base64url');

async function open(t, options = {}, launch = openLobbyDemo) {
  let at = 1_000_000;
  const lobby = await launch({ tickMs: 0, clock: () => at, inviteTtlMs: 10_000,
    graceMs: 4000, idleMs: 90_000, spectatorDelayMs: 2000, ...options });
  t.after(() => lobby.close());
  async function request(route, data, session, roomId) {
    const headers = {};
    if (session) headers.Authorization = `Bearer ${session}`;
    if (roomId) headers['X-Bagle-Room'] = roomId;
    if (data !== undefined) headers['Content-Type'] = 'application/json';
    const payload = admissionRoutes.has(route) && !Object.hasOwn(data, 'attempt') ? { ...data, attempt: newAttempt() } : data;
    return fetch(`${lobby.url}/api/${route}`, payload === undefined ? { headers } : {
      method: 'POST', headers, body: JSON.stringify(payload),
    });
  }
  async function call(route, data, session, status = 200, roomId) {
    const response = await request(route, data, session, roomId);
    const reply = await response.json();
    assert.equal(response.status, status, `${route}: ${reply.error ?? 'unexpected status'}`);
    return reply;
  }
  const create = (name, visibility = 'private') => call('create', { name, visibility });
  const invite = async (session, role) => (await call('invite', { role }, session)).invite;
  const enter = (name, { code }) => call('join', { name, code });
  const ready = session => call('ready', { ready: true }, session);
  const state = async session => (await call('state', undefined, session)).state;
  async function loseReply(route, data) {
    const response = await request(route, data);
    assert.equal(response.status, 200);
    await response.body.cancel();
  }
  return { ...lobby, request, call, create, invite, enter, ready, state, loseReply, tick: ms => { at += ms; } };
}

async function restartable(t) {
  const storageDirectory = await mkdtemp(join(tmpdir(), 'bagle-lobby-restart-'));
  let child, exited;
  async function stop() {
    if (!child) return;
    child.kill('SIGKILL');
    await exited;
    child = null;
  }
  t.after(async () => {
    await stop();
    await rm(storageDirectory, { recursive: true, force: true });
  });
  return async (elapsed, fault) => {
    await stop();
    const entry = `
      import { openLobbyDemo } from ${JSON.stringify(new URL('./local.mjs', import.meta.url).href)};
      const { at, fault = {}, ...options } = JSON.parse(process.argv[1]);
      let lookupFailures = fault.lookupFailures ?? 0;
      let listening = false;
      const stopAtSubmit = (data, reply) => {
        process.send({ submissionId: data.submissionId, status: reply.result.status });
        return new Promise(() => {});
      };
      const lobby = await openLobbyDemo({ ...options, clock: () => at,
        wrapGameExchange: fault.interruptSubmit === 'before-report' ? exchange => request => {
          const reply = exchange(request);
          return listening && request.op === 'submit' ? stopAtSubmit(request.data, reply) : reply;
        } : undefined,
        wrapExchange: exchange => (request, signal) => {
          const { op, data } = request;
          if (op === 'lookup' && lookupFailures > 0) {
            lookupFailures--;
            throw new Error('Local game lookup is temporarily unavailable');
          }
          if (op === 'membership' && data.change === fault.failMembership) throw new Error('Local game channel is unavailable');
          if (op === 'submit' && fault.forbidSubmit) {
            process.send({ unexpectedSubmit: data.submissionId });
            throw new Error('A recovery client must not send a choice');
          }
          const reply = exchange(request, signal);
          if (!listening) return reply;
          if (op === 'submit' && fault.interruptSubmit === 'after-report') return stopAtSubmit(data, reply);
          if (op === 'membership' && data.change === fault.interruptMembership) {
            process.send('interrupted');
            return new Promise(() => {});
          }
          return reply;
        },
      });
      listening = true;
      process.send(lobby.url);
    `;
    return open(t, {}, async options => {
      const { clock, ...settings } = options;
      child = spawn(process.execPath, ['--input-type=module', '--eval', entry, JSON.stringify({
        ...settings, storageDirectory, at: clock() + elapsed, fault,
      })], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
      const unexpectedSubmissions = [];
      child.on('message', message => {
        if (message?.unexpectedSubmit) unexpectedSubmissions.push(message.unexpectedSubmit);
      });
      exited = once(child, 'exit');
      const url = await Promise.race([
        once(child, 'message').then(([value]) => value),
        exited.then(([code]) => { throw new Error(`Lobby exited before listening (${code})`); }),
      ]);
      return { url, close: stop, unexpectedSubmissions, interrupted: () => once(child, 'message').then(([message]) => message) };
    });
  };
}

test('process loss preserves a private game and scoped bearers without readmitting anyone', { timeout: 10_000 }, async t => {
  const replacement = await restartable(t);
  const before = await replacement(0);
  const host = await before.create('Ada');
  const seat = await before.invite(host.session, 'player');
  const admission = { name: 'Bo', code: seat.code, attempt: newAttempt() };
  const guest = await before.call('join', admission);
  const spectator = await before.enter('Cy', await before.invite(host.session, 'spectator'));
  const expiring = await before.invite(host.session, 'spectator');
  await before.ready(host.session);
  await before.ready(guest.session);
  await before.call('start', {}, host.session);
  const { action, state } = await before.call('action', { choice: 'push', turn: 1 }, guest.session);
  assert.equal(action.status, 'applied');
  assert.equal(state.room.game.private.intent.choice, 'push');
  assert.equal((await before.state(spectator.session)).room.game, null);
  await before.call('disconnect', {}, guest.session);

  const after = await replacement(2000);
  const retry = await after.call('join', admission);
  assert.equal(retry.session, guest.session);
  assert.equal(retry.state.you.connected, false);
  assert.equal(retry.state.you.id, guest.state.you.id);
  assert.deepEqual(await after.call('join', { ...admission, attempt: newAttempt() }, null, 409), { error: 'invite_used' });
  assert.deepEqual(await after.call('join', { ...admission, name: 'Different' }, null, 409), { error: 'conflict' });
  const resumed = (await after.call('resume', {}, guest.session)).state;
  assert.equal(resumed.room.id, host.state.room.id);
  assert.deepEqual(resumed.room.members.map(member => member.name), ['Ada', 'Bo', 'Cy']);
  assert.equal(resumed.you.id, guest.state.you.id);
  assert.equal(resumed.you.generation, state.you.generation);
  assert.deepEqual(resumed.room.game.private.intent, state.room.game.private.intent);
  assert.deepEqual((await after.call('action', { choice: 'push', turn: 1 }, guest.session)).action, action);
  assert.equal((await after.state(host.session)).room.game.private.intent, null);
  assert.deepEqual(Object.keys((await after.state(spectator.session)).room.game), ['public']);
  await after.call('kick', { memberId: guest.state.you.id }, host.session);
  await after.call('disconnect', {}, spectator.session);

  const later = await replacement(10_000);
  assert.deepEqual(await later.call('resume', {}, guest.session, 401), { error: 'revoked' });
  assert.deepEqual(await later.call('join', admission, null, 401), { error: 'revoked' });
  assert.deepEqual(await later.call('resume', {}, spectator.session, 401), { error: 'expired' });
  assert.deepEqual(await later.call('join', { name: 'Late', code: expiring.code }, null, 410), { error: 'invite_expired' });
  assert.deepEqual((await later.state(host.session)).room.members.map(member => member.name), ['Ada']);

  const afterIdle = await replacement(104_000); // Host last polled at +10 s, then missed idle and grace.
  assert.deepEqual(await afterIdle.call('resume', {}, host.session, 401), { error: 'expired' });
  assert.notEqual((await afterIdle.create('Fresh')).state.room.id, host.state.room.id);
});

test('a restored party admission stays scoped and host succession invalidates old lobby invitations', { timeout: 10_000 }, async t => {
  const replacement = await restartable(t);
  const before = await replacement(0);
  const host = await before.create('Ada');
  const guest = await before.enter('Bo', await before.invite(host.session, 'player'));
  const stale = await before.invite(host.session, 'spectator');
  const party = await before.call('party-create', { name: 'Cy' });
  const { invite } = await before.call('party-invite', {}, party.session);
  await before.call('disconnect', {}, host.session);

  const after = await replacement(4000);
  assert.equal((await after.state(guest.session)).you.isHost, true);
  assert.deepEqual(await after.call('resume', {}, host.session, 401), { error: 'expired' });
  assert.deepEqual(await after.call('join', { name: 'Late', code: stale.code }, null, 404), { error: 'invite_invalid' });
  const admission = { name: 'Dee', code: invite.code, attempt: newAttempt() };
  const joined = await after.call('party-join', admission);
  assert.equal(joined.state.party.id, party.state.party.id);
  assert.equal(joined.state.room, null);
  await after.call('party-match', { optIn: true }, party.session);

  const placed = await replacement(4001);
  const restored = await placed.call('party-join', admission);
  assert.equal(restored.session, joined.session);
  assert.equal(restored.state.party.youId, joined.state.party.youId);
  assert.deepEqual(restored.state.room.members.map(member => member.name), ['Cy', 'Dee']);
  assert.deepEqual(await placed.call('party-join', { ...admission, attempt: newAttempt() }, null, 409), { error: 'invite_used' });
});

test('crashes during admission and revocation cannot reopen the consumed authority', { timeout: 10_000 }, async t => {
  const replacement = await restartable(t);
  const before = await replacement(0);
  const host = await before.create('Ada');
  const invite = await before.invite(host.session, 'player');
  const admission = { name: 'Bo', code: invite.code, attempt: newAttempt() };

  const joining = await replacement(1, { interruptMembership: 'join' });
  const joinCut = joining.interrupted();
  const joinLost = assert.rejects(joining.request('join', admission));
  assert.equal(await joinCut, 'interrupted');

  const afterJoin = await replacement(2, { failMembership: 'join' });
  await joinLost;
  assert.deepEqual(await afterJoin.call('join', admission, null, 409), { error: 'admission_failed' });
  assert.deepEqual(await afterJoin.call('join', { ...admission, attempt: newAttempt() }, null, 409), { error: 'invite_used' });
  assert.deepEqual((await afterJoin.state(host.session)).room.members.map(member => member.name), ['Ada']);
  const failedInvite = await afterJoin.invite(host.session, 'player');
  const failed = { name: 'Cy', code: failedInvite.code, attempt: newAttempt() };
  assert.deepEqual(await afterJoin.call('join', failed, null, 409), { error: 'admission_failed' });
  assert.deepEqual(await afterJoin.call('join', failed, null, 409), { error: 'admission_failed' });

  const revoking = await replacement(3, { interruptMembership: 'leave' });
  assert.deepEqual(await revoking.call('join', failed, null, 409), { error: 'admission_failed' });
  const guest = await revoking.enter('Cy', await revoking.invite(host.session, 'player'));
  const revokeCut = revoking.interrupted();
  const revokeLost = assert.rejects(revoking.request('kick', { memberId: guest.state.you.id }, host.session));
  assert.equal(await revokeCut, 'interrupted');

  const afterRevoke = await replacement(4);
  await revokeLost;
  assert.deepEqual(await afterRevoke.call('resume', {}, guest.session, 401), { error: 'revoked' });
  assert.deepEqual((await afterRevoke.state(host.session)).room.members.map(member => member.name), ['Ada']);
});

for (const { interruptSubmit, reopenAt, outcome } of [
  { interruptSubmit: 'before-report', reopenAt: 1000, outcome: 'applied' },
  { interruptSubmit: 'before-report', reopenAt: 3000, outcome: 'rejected' },
  { interruptSubmit: 'after-report', reopenAt: 3000, outcome: 'applied' },
]) {
  test(`process replacement ${interruptSubmit} recovers the original ${outcome} receipt without resending`, { timeout: 10_000 }, async t => {
    const replacement = await restartable(t);
    const before = await replacement(0, { interruptSubmit });
    const host = await before.create('Ada');
    const guest = await before.enter('Bo', await before.invite(host.session, 'player'));
    await before.ready(host.session);
    await before.ready(guest.session);
    await before.call('start', {}, host.session);
    assert.deepEqual(await before.call('action', { choice: 'not-a-choice', turn: 1 }, guest.session, 422),
      { error: 'illegal_choice' });

    const cut = before.interrupted();
    const lost = assert.rejects(before.request('action', { choice: 'push', turn: 1 }, guest.session));
    const pending = await cut;
    assert.equal(pending.status, 'proposed');

    const after = await replacement(reopenAt, { lookupFailures: 3, forbidSubmit: true });
    await lost;
    let state = await after.state(guest.session);
    assert.equal(state.you.receipt, null);
    assert.equal(state.you.canAct, false);
    for (let retry = 0; retry < 8 && !state.you.receipt; retry++) state = await after.state(guest.session);
    assert.deepEqual(state.you.receipt, { submissionId: pending.submissionId, status: outcome, turn: 1 });
    assert.equal(state.you.id, guest.state.you.id);
    assert.equal(state.room.game.private.intent?.submissionId ?? null, reopenAt < 3000 ? pending.submissionId : null);
    assert.equal((await after.state(host.session)).room.game.private.intent, null);
    assert.deepEqual(after.unexpectedSubmissions, []);

    const later = await replacement(3001, { forbidSubmit: true });
    const continued = await later.state(guest.session);
    assert.equal(continued.room.game.public.turn, 2);
    assert.equal(continued.room.game.public.position, outcome === 'applied' ? 5 : 4);
    assert.equal(continued.you.canAct, true);
    assert.deepEqual(later.unexpectedSubmissions, []);
  });
}

test('live durable Beacon commits before lookup even when a kick and the deadline come first', async t => {
  const storageDirectory = await mkdtemp(join(tmpdir(), 'bagle-lobby-live-'));
  let lobby, dispatches = 0, lookupUnavailable = true;
  t.after(async () => {
    await lobby?.close();
    await rm(storageDirectory, { recursive: true, force: true });
  });
  lobby = await open(t, {
    storageDirectory,
    wrapExchange: exchange => (request, signal) => {
      if (request.op === 'submit') dispatches++;
      if (request.op === 'lookup' && lookupUnavailable) throw new Error('Local game lookup is temporarily unavailable');
      return exchange(request, signal);
    },
  });
  const host = await lobby.create('Ada');
  const guest = await lobby.enter('Bo', await lobby.invite(host.session, 'player'));
  await lobby.ready(host.session);
  await lobby.ready(guest.session);
  await lobby.call('start', {}, host.session);

  const result = await lobby.call('action', { turn: 1, choice: 'push' }, guest.session);
  assert.equal(result.action.status, 'proposed');
  assert.equal(result.state.room.game.private.intent.submissionId, result.action.submissionId);
  assert.equal(result.state.you.receipt, null);
  await lobby.call('kick', { memberId: guest.state.you.id }, host.session);
  lobby.tick(3000);
  assert.equal((await lobby.state(host.session)).room.game.public.position, 5);
  lookupUnavailable = false;
  assert.equal((await lobby.state(host.session)).you.receipt, null);
  assert.deepEqual(await lobby.call('resume', {}, guest.session, 401), { error: 'revoked' });
  assert.equal(dispatches, 1);
});

const record = properties => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const text = { type: 'string', maxLength: 100 };
const calibrate = { task: 'calibrate', setting: 4 };
const verify = { task: 'verify', setting: 8 };

function openConsole({ hidePrivateAt, notifications, seats = [{ id: 'north', team: 'N' }, { id: 'south', team: 'S' }], ...options }) {
  return listenLobby({
    ...options,
    room,
    seats,
    chooseBot: () => undefined,
    isFinished: board => board.completed === 2,
    definition: {
      projectId: 'console-project', buildId: 'console-build', gameId: 'console', definitionVersion: 'one', maxInputAgeMs: 20,
      schemas: {
        public: record({ completed: { type: 'integer' } }),
        private: text,
        choice: record({ task: text, setting: { type: 'integer' } }),
        input: record({}),
        events: { calibrated: record({ submissionId: text }), setting: { type: 'integer' } },
      },
      exchange({ startedAt }) {
        const holders = new Map();
        const applied = new Set();
        let completed = 0;
        let queued = [];
        const handlers = {
          membership({ change, memberId, authority }) {
            if (change === 'claim') holders.set(authority.seatId, { memberId, authority });
            if (change === 'revoke' || change === 'leave') {
              for (const [seatId, holder] of holders) if (holder.memberId === memberId) holders.delete(seatId);
            }
            return { accepted: true };
          },
          project({ authority, serverTimeMs }) {
            const start = startedAt();
            return {
              public: { completed }, private: authority && serverTimeMs !== hidePrivateAt ? `${authority.seatId} console` : null,
              choices: authority && start !== null && completed < 2 ? [completed ? verify : calibrate] : [],
              deadlineMs: authority && start !== null && completed < 2 ? start + 8000 + completed * 1000 : null,
              decisionId: authority && start !== null && completed < 2 ? `console-${completed}` : null,
            };
          },
          submit({ memberId, seatId, generation, submissionId, choice }) {
            completed++;
            applied.add(submissionId);
            const authority = { seatId, generation };
            const peer = [...holders.values()].find(holder => holder.memberId !== memberId);
            queued.push(
              { memberId, authority, name: 'calibrated', value: { submissionId } },
              { memberId, authority, name: 'setting', value: choice.setting },
              { memberId, authority, name: 'setting', value: choice.setting + 1 },
              { memberId: peer.memberId, authority, name: 'setting', value: 99 },
              { memberId, authority: { seatId, generation: generation + 1 }, name: 'setting', value: 98 },
            );
            return { status: 'proposed' };
          },
          lookup: ({ submissionId }) => ({ status: applied.has(submissionId) ? 'applied' : 'unknown' }),
          checkpoint: ({ tick }) => ({ checkpointId: `console-${tick}`, tick }),
          advance() {
            const events = queued;
            queued = [];
            for (const value of notifications?.splice(0) ?? []) {
              events.push({ ...holders.get('south'), name: 'setting', value });
            }
            return { events };
          },
        };
        return ({ version, scope, messageId, op, data }) => ({ version, scope, messageId, result: handlers[op](data) });
      },
    },
  });
}

function readInviteQr(svg) {
  assert.match(svg, /^<svg[^>]*viewBox="0 0 37 37"/);
  const dark = new Set([...svg.matchAll(/M(\d+) (\d+)h1v1h-1z/g)].map(([, x, y]) => `${x - 4},${y - 4}`));
  // Read the ISO version 3 layout, skipping the three format/finder areas,
  // timing tracks and the alignment square. Decode byte mode with mask 0.
  let bits = '';
  let up = true;
  for (const right of [28, 26, 24, 22, 20, 18, 16, 14, 12, 10, 8, 5, 3, 1]) {
    for (let i = 0; i < 29; i++) {
      const y = up ? 28 - i : i;
      for (const x of [right, right - 1]) {
        if (x === 6 || y === 6 || (x < 9 && (y < 9 || y >= 21)) || (x >= 21 && y < 9) ||
            (x >= 20 && x <= 24 && y >= 20 && y <= 24)) continue;
        bits += Number(dark.has(`${x},${y}`) !== ((x + y) % 2 === 0));
      }
    }
    up = !up;
  }
  assert.equal(bits.slice(0, 4), '0100');
  const length = parseInt(bits.slice(4, 12), 2);
  return String.fromCharCode(...Array.from({ length }, (_, i) => parseInt(bits.slice(12 + 8 * i, 20 + 8 * i), 2)));
}

test('an exact attempt ID preserves the original 4096-byte structured action budget', async t => {
  const { create, ready, call, url } = await open(t, {}, openConsole);
  const { session } = await create('Ada');
  await ready(session);
  const { state } = await call('start', {}, session);
  const action = { revision: state.room.game.revision, choice: calibrate };
  const original = JSON.stringify(action);
  const padding = ' '.repeat(4096 - Buffer.byteLength(original));
  const identified = JSON.stringify({ ...action, attemptId: '8cded139-dc5b-4959-9603-6d6d21a778c7' });
  const send = async body => {
    const response = await fetch(`${url}/api/action`, { method: 'POST', body,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${session}` } });
    return response.json();
  };
  assert.deepEqual(await send(original + padding + ' '), { error: 'malformed' });
  assert.deepEqual(await send(identified + padding + ' '), { error: 'malformed' });
  assert.equal((await send(identified + padding)).state.room.game.public.completed, 1);
});

test('a lost action reply can only be attributed to the submitted attempt, not a competing choice', async t => {
  const { create, ready, call, state, request } = await open(t, {}, openConsole);
  const { session } = await create('Ada');
  await ready(session);
  const start = await call('start', {}, session);
  const attemptId = '78382af7-71d8-426e-a009-eae0c069476a';
  const action = { revision: start.state.room.game.revision, choice: calibrate, attemptId };
  await call('action', { ...action, attemptId: 'not-an-id' }, session, 400);
  const reply = await request('action', action, session);
  assert.equal(reply.status, 200);
  await reply.body.cancel();
  await call('action', { ...action, choice: verify, attemptId: '05c67251-3c15-4c8e-8a48-697d91ea0dcc' }, session, 409);
  const current = await state(session);
  assert.equal(current.you.receipt.attemptId, attemptId);
  assert.equal(current.you.receipt.status, 'applied');
  assert.equal(current.room.game.public.completed, 1);
});

test('trusted inspection includes rejected lobby attempts without recording party codes or choices', async t => {
  const { inspectRoom, call, url } = await open(t, {}, openConsole);
  const party = await call('party-create', { name: 'Ada', attempt: newAttempt() });
  const { session } = party;
  const matched = await call('party-match', { optIn: true }, session);
  const id = matched.state.room.id;
  const inspector = inspectRoom(id);
  await call('ready', { ready: true }, session, 200, id);
  const { state } = await call('start', {}, session, 200, id);
  const data = { revision: state.room.game.revision, choice: calibrate };
  await call('action', data, session, 409, 'private-old-room');
  await call('action', data, session, 200, id);
  await call('action', data, session, 409, id);
  const { invite } = await call('invite', { role: 'spectator' }, session, 200, id);
  const viewer = await call('join', { code: invite.code, name: 'Viewer' });
  await call('action', data, viewer.session, 403);
  assert.equal((await fetch(`${url}/api/inspect`, { headers: { authorization: `Bearer ${viewer.session}` } })).status, 404);
  const rows = inspector.timeline();
  assert.deepEqual(rows.map(r => r.reason), ['stale', null, 'stale', 'forbidden']);
  assert.deepEqual(rows.map(r => r.effect), ['not_sent', 'applied', 'not_sent', 'not_sent']);
  for (const secret of [session, invite.code, 'private-old-room', 'calibrate', 'Viewer']) {
    assert.equal(JSON.stringify(rows).includes(secret), false);
  }
});

test('friends use a one-use invitation, explicitly transfer leadership and allocate only as a public party', async t => {
  const { url, call, create, state } = await open(t);
  const client = createLobbyClient({ url });
  const privateHost = await create('Private');
  const publicHost = await create('Solo', 'public');
  const leader = await client.request('party-create', { name: 'Ada', attempt: newAttempt() });
  const { invite } = await client.request('party-invite', {}, { session: leader.session });
  assert.equal(invite.link, `${url}/#party=${invite.code}`);
  const scanned = readInviteQr(partyInviteQr(invite.link));
  assert.equal(scanned, invite.link);
  assert.deepEqual(await call('join', { name: 'Wrong invite type', code: invite.code }, undefined, 404), { error: 'invite_invalid' });
  const join = { name: 'Bo', code: new URL(scanned).hash.slice('#party='.length), attempt: newAttempt() };
  const peer = await client.request('party-join', join);
  assert.equal((await client.request('party-join', join)).session, peer.session);
  assert.deepEqual(await call('party-join', { ...join, attempt: newAttempt() }, undefined, 409), { error: 'invite_used' });
  assert.deepEqual(await call('party-match', { optIn: true }, peer.session, 403), { error: 'forbidden' });
  assert.deepEqual(await call('party-match', { optIn: false }, leader.session, 403), { error: 'opt_in_required' });
  assert.deepEqual(await call('leave', {}, leader.session, 409), { error: 'leader_transfer_required' });
  await call('disconnect', {}, leader.session);
  assert.equal((await state(peer.session)).party.leaderId, leader.state.party.youId);
  assert.deepEqual(await call('party-match', { optIn: true }, peer.session, 403), { error: 'forbidden' });
  await call('resume', {}, leader.session);
  const unused = (await call('party-invite', {}, leader.session)).invite;
  await call('party-transfer', { memberId: peer.state.party.youId }, leader.session);
  assert.deepEqual(await call('party-join', { name: 'Wrong friend', code: unused.code }, undefined, 404), { error: 'invite_invalid' });
  assert.deepEqual(await call('party-match', { optIn: true }, leader.session, 403), { error: 'forbidden' });
  const allocation = (await call('party-match', { optIn: true }, peer.session)).state;
  assert.equal(allocation.room.visibility, 'public');
  assert.equal(allocation.room.hostId, allocation.you.id);
  assert.equal(allocation.room.capacity, 2);
  assert.equal((await state(leader.session)).room.id, allocation.room.id);
  assert.deepEqual(allocation.room.members.map(member => member.name).sort(), ['Ada', 'Bo']);
  assert.deepEqual((await state(publicHost.session)).room.members.map(member => member.name), ['Solo']);
  assert.deepEqual((await state(privateHost.session)).room.members.map(member => member.name), ['Private']);
});

test('a party can fill an existing public room without assuming its host controls', async t => {
  const { call, create, state } = await open(t, { seats: [
    { id: 'north', team: 'N' }, { id: 'south', team: 'S' }, { id: 'west', team: 'W' },
  ] }, openConsole);
  const privateHost = await create('Private');
  const host = await create('Solo', 'public');
  const leader = await call('party-create', { name: 'Ada' });
  const peer = await call('party-join', { name: 'Bo', code: (await call('party-invite', {}, leader.session)).invite.code });
  const placed = (await call('party-match', { optIn: true }, leader.session)).state;
  assert.equal(placed.room.id, host.state.room.id);
  assert.equal(placed.room.hostId, host.state.you.id);
  assert.equal(placed.you.isHost, false);
  assert.equal((await state(peer.session)).room.id, placed.room.id);
  assert.deepEqual((await state(host.session)).room.members.map(member => member.name), ['Solo', 'Ada', 'Bo']);
  assert.deepEqual((await state(privateHost.session)).room.members.map(member => member.name), ['Private']);
  await call('party-transfer', { memberId: peer.state.party.youId }, leader.session);
  assert.equal((await state(peer.session)).room.hostId, host.state.you.id);
  await call('leave', {}, host.session);
  const successor = await state(leader.session);
  assert.equal(successor.you.isHost, true);
  assert.equal(successor.party.leaderId, peer.state.party.youId);
  assert.equal(successor.room.id, placed.room.id);
  await call('ready', { ready: true }, leader.session, 200, placed.room.id);
  await call('ready', { ready: true }, peer.session, 200, placed.room.id);
  assert.equal((await call('start', {}, leader.session, 200, placed.room.id)).state.room.phase, 'playing');
});

test('a solo player can host after the last member of the room’s founding party leaves', async t => {
  const { call, state, ready } = await open(t);
  const leader = await call('party-create', { name: 'Ada' });
  const placed = (await call('party-match', { optIn: true }, leader.session)).state;
  const solo = await call('match', { name: 'Bo', optIn: true });
  assert.equal(solo.state.room.id, placed.room.id);
  assert.equal(solo.state.you.isHost, false);
  await call('leave', {}, leader.session);
  assert.equal((await state(solo.session)).you.isHost, true);
  await ready(solo.session);
  assert.equal((await call('start', {}, solo.session)).state.room.phase, 'playing');
});

test('allocation does not refresh the inactivity deadline of a party member who did not request it', async t => {
  const { call, state, tick } = await open(t, { idleMs: 1000 });
  const leader = await call('party-create', { name: 'Ada' });
  const peer = await call('party-join', { name: 'Bo', code: (await call('party-invite', {}, leader.session)).invite.code });
  tick(999);
  const placed = (await call('party-match', { optIn: true }, leader.session)).state;
  tick(1);
  const inactive = await state(peer.session);
  assert.equal(inactive.room.id, placed.room.id);
  assert.equal(inactive.you.connected, false);
  assert.equal(inactive.party.members.find(member => member.id === peer.state.party.youId).connected, false);
  assert.equal((await state(leader.session)).you.connected, true);
  assert.equal((await call('resume', {}, peer.session)).state.you.connected, true);
});

test('an oversized party stays intact and can retry after a member explicitly leaves', async t => {
  const { call, create, state } = await open(t);
  const bystander = await create('Private');
  const leader = await call('party-create', { name: 'Ada' });
  const add = async name => call('party-join', { name, code: (await call('party-invite', {}, leader.session)).invite.code });
  const second = await add('Bo');
  const third = await add('Cy');
  assert.deepEqual(await call('party-match', { optIn: true }, leader.session, 409), { error: 'full' });
  for (const { session } of [leader, second, third]) {
    const waiting = await state(session);
    assert.equal(waiting.room, null);
    assert.deepEqual(waiting.party.members.map(member => member.name), ['Ada', 'Bo', 'Cy']);
  }
  assert.deepEqual((await state(bystander.session)).room.members.map(member => member.name), ['Private']);
  await call('leave', {}, third.session);
  const allocated = (await call('party-match', { optIn: true }, leader.session)).state;
  assert.deepEqual(allocated.room.members.map(member => member.name), ['Ada', 'Bo']);
  assert.equal((await state(second.session)).room.id, allocated.room.id);
});

test('game refusal of a second admission rolls back the entire allocation', async t => {
  let joins = 0;
  const { call, state } = await open(t, {
    wrapExchange: exchange => (request, signal) => {
      if (request.op === 'membership' && request.data.change === 'join' && ++joins === 2) {
        const { version, scope, messageId } = request;
        return { version, scope, messageId, result: { accepted: false } };
      }
      return exchange(request, signal);
    },
  });
  const leader = await call('party-create', { name: 'Ada' });
  const peer = await call('party-join', { name: 'Bo', code: (await call('party-invite', {}, leader.session)).invite.code });
  assert.deepEqual(await call('party-match', { optIn: true }, leader.session, 503), { error: 'unavailable' });
  for (const { session } of [leader, peer]) {
    const waiting = await state(session);
    assert.equal(waiting.room, null);
    assert.deepEqual(waiting.party.members.map(member => member.name), ['Ada', 'Bo']);
  }
  const retried = (await call('party-match', { optIn: true }, leader.session)).state;
  assert.equal((await state(peer.session)).room.id, retried.room.id);
  assert.deepEqual(retried.room.members.map(member => member.name), ['Ada', 'Bo']);
});

test('a finished party rematches into a fresh waiting room without inheriting seat authority', async t => {
  const { call, state, tick } = await open(t, {}, openConsole);
  const leader = await call('party-create', { name: 'Ada' });
  const peer = await call('party-join', { name: 'Bo', code: (await call('party-invite', {}, leader.session)).invite.code });
  const initial = (await call('party-match', { optIn: true }, leader.session)).state.room.id;
  assert.deepEqual(await call('party-rematch', {}, leader.session, 409, initial), { error: 'wrong_phase' });
  await call('ready', { ready: true }, leader.session, 200, initial);
  await call('ready', { ready: true }, peer.session, 200, initial);
  await call('start', {}, leader.session, 200, initial);
  await call('action', { revision: 1, choice: calibrate }, leader.session, 200, initial);
  await call('action', { revision: 2, choice: verify }, peer.session, 200, initial);
  tick(1);
  assert.equal((await state(leader.session)).room.phase, 'finished');
  assert.deepEqual(await call('party-rematch', {}, peer.session, 403, initial), { error: 'forbidden' });
  const fresh = (await call('party-rematch', {}, leader.session, 200, initial)).state;
  const other = await state(peer.session);
  assert.notEqual(fresh.room.id, initial);
  assert.equal(fresh.room.id, other.room.id);
  assert.equal(fresh.party.leaderId, leader.state.party.youId);
  assert.equal(fresh.you.isHost, true);
  assert.equal(fresh.room.phase, 'lobby');
  assert.equal(fresh.room.game, null);
  for (const { you } of [fresh, other]) {
    assert.equal(you.ready, false);
    assert.equal(you.generation, null);
    assert.equal(you.receipt, null);
  }
  assert.deepEqual(await call('action', { revision: 1, choice: calibrate }, leader.session, 409, initial), { error: 'stale' });
  assert.deepEqual(await call('party-rematch', {}, leader.session, 409, initial), { error: 'stale' });
  assert.deepEqual(await call('start', {}, leader.session, 409, fresh.room.id), { error: 'not_ready' });
  await call('ready', { ready: true }, leader.session, 200, fresh.room.id);
  await call('ready', { ready: true }, peer.session, 200, fresh.room.id);
  const started = (await call('start', {}, leader.session, 200, fresh.room.id)).state;
  assert.deepEqual(started.room.game.public, { completed: 0 });
});

test('headless lobby plays a structured choice once and exposes ordered events only to its current seat authority', async t => {
  const { call, create, invite, enter, ready, state, tick } = await open(t, {}, openConsole);
  const host = await create('Ada');
  const guest = await enter('Bo', await invite(host.session, 'player'));
  const spectator = await enter('Cy', await invite(host.session, 'spectator'));
  await ready(host.session);
  await ready(guest.session);
  const start = (await call('start', {}, host.session)).state;
  assert.deepEqual(start.room.game, {
    public: { completed: 0 }, private: 'north console', choices: [calibrate],
    deadlineMs: 1_008_000, revision: 1, events: [],
  });
  const { revision, choices: [choice] } = start.room.game;
  assert.deepEqual(await call('action', { revision, choice }, spectator.session, 403), { error: 'forbidden' });
  assert.deepEqual(await call('action', { revision, choice: { ...choice, setting: 5 } }, host.session, 422), { error: 'illegal_choice' });
  const { action } = await call('action', { revision, choice }, host.session);
  assert.deepEqual(await call('action', { revision, choice }, host.session, 409), { error: 'stale' });
  assert.deepEqual(await call('action', { revision: 2, choice, seatId: 'south' }, host.session, 400), { error: 'malformed' });
  await call('disconnect', {}, host.session);
  tick(2000);
  const other = await state(guest.session);
  assert.deepEqual(other.room.game.events, []);
  assert.equal(other.you.receipt, null);
  assert.deepEqual((await state(spectator.session)).room.game, { public: { completed: 0 } });
  const resumed = (await call('resume', {}, host.session)).state;
  const { events, ...decision } = resumed.room.game;
  assert.deepEqual(decision, {
    public: { completed: 1 }, private: 'north console', choices: [verify], deadlineMs: 1_009_000, revision: 2,
  });
  assert.deepEqual(resumed.you.receipt, { submissionId: action.submissionId, status: 'applied', revision });
  assert.deepEqual(events.map(({ name, value }) => ({ name, value })), [
    { name: 'calibrated', value: { submissionId: action.submissionId } },
    { name: 'setting', value: 4 },
    { name: 'setting', value: 5 },
  ]);
  assert(events.every(({ epoch, sequence }, index) =>
    Number.isSafeInteger(epoch) && Number.isSafeInteger(sequence) &&
    (index === 0 || (epoch === events[index - 1].epoch && sequence > events[index - 1].sequence))));
  assert.deepEqual((await state(host.session)).room.game.events, events);
  await call('kick', { memberId: host.state.you.id }, guest.session);
  assert.deepEqual(await call('resume', {}, host.session, 401), { error: 'revoked' });
  const nomination = { memberId: spectator.state.you.id };
  await call('promote', nomination, guest.session);
  const replacement = (await call('promote', nomination, spectator.session)).state;
  assert.equal(replacement.you.generation, 2);
  assert.deepEqual(replacement.room.game.events, []);
  assert.equal(replacement.you.receipt, null);
  tick(7000);
  assert.deepEqual(await call('action', { revision: 2, choice: verify }, spectator.session, 409), { error: 'stale' });
});

test('a fresh projection after overflow permits new directed events during reconnect grace', async t => {
  const notifications = [];
  const { call, create, invite, enter, ready, state, tick } = await open(t, { notifications }, openConsole);
  const host = await create('Ada');
  const guest = await enter('Bo', await invite(host.session, 'player'));
  await ready(host.session);
  await ready(guest.session);
  await call('start', {}, host.session);
  notifications.push(...Array.from({ length: 129 }, (_, i) => i));
  tick(1);
  const current = await state(guest.session);
  assert.equal(current.room.game.events.at(-1).value, 128);
  await call('disconnect', {}, guest.session);
  notifications.push(130);
  tick(1);
  await state(host.session);
  const resumed = (await call('resume', {}, guest.session)).state;
  assert.equal(resumed.room.game.events.at(-1).value, 130);
});

test('same-generation permission loss clears cached structured events on poll and resume', async t => {
  for (const route of ['state', 'resume']) await t.test(route, async t => {
    const { call, create, invite, enter, ready, state, tick } = await open(t, { hidePrivateAt: 1_000_002 }, openConsole);
    const host = await create('Ada');
    const guest = await enter('Bo', await invite(host.session, 'player'));
    await ready(host.session);
    await ready(guest.session);
    const { state: started } = await call('start', {}, host.session);
    await call('action', { revision: started.room.game.revision, choice: calibrate }, host.session);
    tick(1);
    const visible = await state(host.session);
    assert.equal(visible.room.game.private, 'north console');
    assert.deepEqual(visible.room.game.events.map(({ name }) => name), ['calibrated', 'setting', 'setting']);

    if (route === 'resume') await call('disconnect', {}, host.session);
    tick(1);
    const hidden = route === 'resume' ? (await call('resume', {}, host.session)).state : await state(host.session);
    assert.equal(hidden.you.generation, visible.you.generation);
    assert.equal(hidden.room.game.revision, visible.room.game.revision);
    assert.equal(hidden.room.game.deadlineMs, visible.room.game.deadlineMs);
    assert.deepEqual(hidden.room.game.choices, visible.room.game.choices);
    assert.equal(hidden.room.game.private, null);
    assert.deepEqual(hidden.room.game.events, []);

    tick(1);
    const restored = await state(host.session);
    assert.equal(restored.room.game.private, 'north console');
    assert.deepEqual(restored.room.game.events, []);
  });
});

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

test('recover lost create and match replies without creating a second room or joining twice', async t => {
  const { call, loseReply, tick } = await open(t);
  const create = { name: 'Ada', visibility: 'public', attempt: newAttempt() };
  const match = { name: 'Bo', optIn: true, attempt: newAttempt() };
  await loseReply('create', create);
  await loseReply('match', match);
  const found = await call('match', match);
  const created = await call('create', { ...create, name: ' Ada ' });
  assert.equal(found.state.room.id, created.state.room.id);
  assert.deepEqual(found.state.room.members.map(member => member.name), ['Ada', 'Bo']);
  assert.equal(found.state.you.id, created.state.room.seats[1].memberId);
  assert.equal(created.state.you.id, found.state.room.seats[0].memberId);
  assert.equal((await call('match', match)).session, found.session);
  assert.ok(!JSON.stringify(found).includes(match.attempt));
  assert.deepEqual(await call('match', { ...match, optIn: false }, null, 409), { error: 'conflict' });
  assert.deepEqual(await call('create', { ...create, attempt: match.attempt }, null, 409), { error: 'conflict' });
  await call('disconnect', {}, found.session);
  assert.equal((await call('match', match)).state.you.connected, false);
  tick(4000);
  assert.deepEqual(await call('match', match, null, 401), { error: 'expired' });
});

test('recover a committed invite admission even after invite expiry, but never after a kick', async t => {
  const { call, create, invite, loseReply, state, tick } = await open(t);
  const host = await create('Ada');
  const inviteCode = (await invite(host.session, 'player')).code;
  const payload = { name: 'Bo', code: ` ${inviteCode.toLowerCase()} `, attempt: newAttempt() };
  await loseReply('join', payload);
  const { id } = (await state(host.session)).room.members.find(member => member.name === 'Bo');
  assert.deepEqual(await call('join', { name: 'New', code: inviteCode }, null, 409), { error: 'invite_used' });
  tick(10_000);
  const recovered = await call('join', { ...payload, name: ' Bo ', code: inviteCode });
  assert.equal(recovered.state.you.id, id);
  assert.deepEqual(recovered.state.room.members.map(member => member.name), ['Ada', 'Bo']);
  assert.deepEqual(await call('join', { ...payload, name: 'Changed' }, null, 409), { error: 'conflict' });
  await call('kick', { memberId: id }, host.session);
  assert.deepEqual(await call('join', payload, null, 401), { error: 'revoked' });
});

test('concurrent distinct invites cannot overbook the last slot; reuse and expiry do not admit', async t => {
  const { url, request, call, create, invite, state, tick } = await open(t);
  const host = await create('Host');
  const [a, b, old, shared] = await Promise.all([
    invite(host.session, 'player'), invite(host.session, 'player'), invite(host.session, 'spectator'), invite(host.session, 'spectator'),
  ]);
  assert.equal(a.link, `${url}/#invite=${a.code}`);
  assert.deepEqual(await call('state', undefined, a.code, 401), { error: 'unauthenticated' });
  const attempt = async (name, ticket) => {
    const response = await request('join', { name, code: ticket.code });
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
  assert.equal(start.room.game.public.L, 'Ada:1');
  assert.equal(start.room.game.public.R, 'Bo:1');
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

test('a directed game event survives return but never follows the seat to a replacement', async t => {
  const { call, create, invite, enter, ready, state, tick } = await open(t, { privateEvent: 'intentRecorded' });
  const host = await create('Ada');
  const guest = await enter('Bo', await invite(host.session, 'player'));
  const spectator = await enter('Cy', await invite(host.session, 'spectator'));
  await ready(host.session);
  await ready(guest.session);
  await call('start', {}, host.session);
  const { action } = await call('action', { choice: 'push', turn: 1 }, guest.session);
  assert.equal((await call('disconnect', {}, guest.session)).state.room.game, null);
  tick(2000);
  assert.equal((await state(host.session)).room.game.private.event, null);
  assert.deepEqual(Object.keys((await state(spectator.session)).room.game), ['public']);
  const event = { name: 'intentRecorded', value: { submissionId: action.submissionId, turn: 1, seatId: 'R' } };
  const resumed = (await call('resume', {}, guest.session)).state;
  assert.deepEqual(resumed.room.game.private.event, event);
  assert.deepEqual((await state(guest.session)).room.game.private.event, event);
  await call('disconnect', {}, guest.session);
  tick(4000);
  assert.deepEqual(await call('resume', {}, guest.session, 401), { error: 'expired' });
  const request = { memberId: spectator.state.you.id };
  await call('promote', request, host.session);
  const replacement = (await call('promote', request, spectator.session)).state;
  assert.equal(replacement.you.generation, 2);
  assert.equal(replacement.room.game.private.event, null);
});

test('a normalized unused invite is invalidated when its host expires during admission', async t => {
  const { call, create, invite, enter, state, tick } = await open(t, { idleMs: 3000 });
  const host = await create('Ada');
  const player = await enter('Bo', await invite(host.session, 'player'));
  const unused = await invite(host.session, 'spectator');
  tick(2500);
  await state(player.session);
  tick(500);
  assert.deepEqual(await call('join', { name: 'Cy', code: ` ${unused.code.toLowerCase()} ` }, null, 404), { error: 'invite_invalid' });
  assert.deepEqual(await call('join', { name: 'Cy', code: unused.code }, null, 404), { error: 'invite_invalid' });
  assert.equal((await call('resume', {}, host.session)).state.you.isHost, false);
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
    if (turn === 3) await call('promote', { memberId: watcher.state.you.id }, host.session);
    const spectator = await state(watcher.session);
    assert.equal(player.room.game.public.position, 4 + turn);
    assert.equal(spectator.room.game.public.position, 3 + turn);
    assert.deepEqual(Object.keys(spectator.room.game), ['public']);
    assert.equal(spectator.room.game.public.winner, null);
    assert.equal(spectator.room.phase, 'playing');
  }
  assert.equal((await state(host.session)).room.game.public.winner, 'R');
  tick(1999);
  const delayed = await state(watcher.session);
  assert.equal(delayed.room.phase, 'playing');
  assert.equal(delayed.you.promotion.seatId, 'R');
  tick(1);
  const finished = await state(watcher.session);
  assert.equal(finished.room.phase, 'finished');
  assert.equal(finished.room.game.public.winner, 'R');
  const labels = finished.room.game.public;
  await call('leave', {}, host.session);
  tick(2000);
  const afterLeave = await state(watcher.session);
  assert.equal(afterLeave.room.game.public.L, labels.L);
  assert.equal(afterLeave.room.game.public.R, labels.R);
  assert.equal(finished.you.promotion, null);
  assert.deepEqual(Object.keys(finished.room.game), ['public']);
  assert.deepEqual(await call('promote', { memberId: watcher.state.you.id }, watcher.session, 409), { error: 'no_promotion' });
});

test('a party rematch does not remove a spectator offer before the old room’s delayed finish', async t => {
  const { call, enter, state, tick } = await open(t);
  const leader = await call('party-create', { name: 'Ada' });
  const initial = (await call('party-match', { optIn: true }, leader.session)).state.room.id;
  const invitation = (await call('invite', { role: 'spectator' }, leader.session, 200, initial)).invite;
  const watcher = await enter('Cy', invitation);
  await call('ready', { ready: true }, leader.session, 200, initial);
  await call('start', {}, leader.session, 200, initial);
  for (let turn = 0; turn < 3; turn++) {
    tick(3000);
    await state(leader.session);
  }
  await call('promote', { memberId: watcher.state.you.id }, leader.session, 200, initial);
  tick(3000);
  assert.equal((await state(leader.session)).room.phase, 'finished');
  const fresh = (await call('party-rematch', {}, leader.session, 200, initial)).state;
  assert.notEqual(fresh.room.id, initial);
  tick(1999);
  const delayed = await state(watcher.session);
  assert.equal(delayed.room.id, initial);
  assert.equal(delayed.room.phase, 'playing');
  assert.equal(delayed.room.members.some(member => member.name === 'Ada'), false);
  assert.equal(delayed.you.promotion.seatId, 'R');
  assert.deepEqual(await call('promote', { memberId: watcher.state.you.id }, watcher.session, 409), { error: 'no_promotion' });
  tick(1);
  const finished = await state(watcher.session);
  assert.equal(finished.room.phase, 'finished');
  assert.equal(finished.you.promotion, null);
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

test('a held lookup leaves the opposite action available and reports rejection only to the submitter', async t => {
  const held = Promise.withResolvers();
  let submissionId, submitted = 0, lookups = 0;
  const { call, create, invite, enter, ready, state } = await open(t, {
    wrapExchange: exchange => (request, signal) => {
      const { version, scope, messageId, data, op } = request;
      if (op === 'submit' && data.seatId === 'R') {
        submitted++;
        submissionId = data.submissionId;
        return { version, scope, messageId, result: { status: 'proposed' } };
      }
      if (op === 'lookup' && data.submissionId === submissionId) {
        const result = status => ({ version, scope, messageId, result: { status } });
        if (++lookups === 1) return result('unknown');
        return held.promise.then(() => result('rejected'));
      }
      return exchange(request, signal);
    },
  });
  const left = await create('Ada');
  const right = await enter('Bo', await invite(left.session, 'player'));
  const watcher = await enter('Cy', await invite(left.session, 'spectator'));
  await ready(left.session);
  await ready(right.session);
  await call('start', {}, left.session);
  const proposal = await call('action', { turn: 1, choice: 'push' }, right.session);
  assert.equal(proposal.action.status, 'proposed');
  assert.equal(proposal.state.you.receipt, null);
  assert.equal((await state(right.session)).you.receipt, null);
  const opposite = await call('action', { turn: 1, choice: 'hold' }, left.session);
  assert.equal(opposite.action.status, 'applied');
  assert.equal(lookups, 2);
  await call('disconnect', {}, right.session);
  held.resolve();
  const terminal = (await call('resume', {}, right.session)).state;
  assert.deepEqual(terminal.you.receipt, { turn: 1, status: 'rejected', submissionId });
  assert.deepEqual((await state(right.session)).you.receipt, terminal.you.receipt);
  assert.equal(lookups, 2, 'the held lookup did not time out behind another seat');
  assert.equal(submitted, 1);
  assert.notEqual((await state(left.session)).you.receipt?.submissionId, submissionId);
  assert.equal((await state(watcher.session)).you.receipt, null);
});

test('maintenance reconciles an accepted pending effect after revoke without sending a second action', async t => {
  let dispatches = 0;
  let heldId;
  let pendingLookups = 0;
  const { call, create, invite, enter, ready, state, tick } = await open(t, {
    wrapExchange: exchange => (request, signal) => {
      if (request.op === 'submit' && request.data.seatId === 'R' && request.data.decisionId === '1') {
        dispatches++;
        heldId = request.data.submissionId;
      }
      if (request.op === 'lookup' && request.data.submissionId === heldId && ++pendingLookups <= 2) {
        const { version, scope, messageId } = request;
        return { version, scope, messageId, result: { status: pendingLookups === 1 ? 'unknown' : 'proposed' } };
      }
      return exchange(request, signal);
    },
  });
  const host = await create('Ada');
  const player = await enter('Bo', await invite(host.session, 'player'));
  const watcher = await enter('Cy', await invite(host.session, 'spectator'));
  await ready(host.session);
  await ready(player.session);
  await call('start', {}, host.session);
  const proposed = await call('action', { turn: 1, choice: 'push' }, player.session);
  assert.equal(proposed.action.status, 'proposed');
  await call('kick', { memberId: player.state.you.id }, host.session);
  await call('promote', { memberId: watcher.state.you.id }, host.session);
  const taken = (await call('promote', { memberId: watcher.state.you.id }, watcher.session)).state;
  assert.equal(taken.you.generation, 2);
  assert.equal(taken.room.game.private.intent, null);
  tick(3000);
  const next = await state(watcher.session);
  assert.equal(next.room.game.public.position, 5);
  assert.equal(next.you.canAct, true);
  assert.equal(dispatches, 1);
  assert.deepEqual(await call('resume', {}, player.session, 401), { error: 'revoked' });
});

test('a refused second claim revokes the first lease and removes the staged bot', async t => {
  let refuse = true;
  const { call, create, invite, enter, ready, state } = await open(t, {
    wrapExchange: exchange => (request, signal) => {
      if (refuse && request.op === 'membership' && request.data.change === 'claim' && request.data.authority.seatId === 'R') {
        refuse = false;
        const { version, scope, messageId } = request;
        return { version, scope, messageId, result: { accepted: false } };
      }
      return exchange(request, signal);
    },
  });
  const host = await create('Ada');
  await ready(host.session);
  assert.deepEqual(await call('start', {}, host.session, 503), { error: 'unavailable' });
  const waiting = await state(host.session);
  assert.equal(waiting.room.phase, 'lobby');
  assert.deepEqual(waiting.room.members.map(member => member.name), ['Ada']);
  assert.deepEqual(waiting.room.seats.map(seat => seat.memberId), [host.state.you.id, null]);
  const guest = await enter('Bo', await invite(host.session, 'player'));
  await ready(guest.session);
  const started = (await call('start', {}, host.session)).state;
  assert.equal(started.you.generation, 2);
  assert.equal(started.room.seats[1].memberId, guest.state.you.id);
  assert.equal((await call('action', { turn: 1, choice: 'push' }, guest.session)).action.status, 'applied');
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
    'Content-Type': 'application/json' }, body: JSON.stringify({ visibility: 'private', name: 'Unexpected', attempt: newAttempt() }) });
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: 'forbidden' });
});
