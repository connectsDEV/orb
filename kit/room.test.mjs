import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, get } from 'node:http';
import { test } from 'node:test';
import { validateView } from './client.mjs';
import { createKit } from './server.mjs';
 import { browserTab } from './browser-fixture.mjs';

const fetchHttp = globalThis.fetch;
const roomInput = { gameId: 'test-council', rules: 'plurality-7-v1' };
const publicView = { choices: ['skip', 'seat-2'], observations: ['Open discussion.'] };
const statusError = (status) => (err) => err.status === status;

async function fixture(t, options) {
  const kit = createKit(options);
  const server = createServer(async (req, res) => {
    if (!await kit.handle(req, res)) res.writeHead(418).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await kit.close();
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  async function call(route, body, bearer, opts = {}) {
    const headers = new Headers(opts.headers);
    if (body !== undefined) headers.set('Content-Type', 'application/json');
    if (bearer) headers.set('Authorization', `Bearer ${bearer}`);
    const response = await fetchHttp(`${base}/bagle/v1/${route}`, {
      ...opts, method: body === undefined ? 'GET' : 'POST', headers, body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  }
  async function open() {
    const { body: host } = await call('rooms', roomInput);
    const command = (route, body = {}, opts) => call(route, { ...body, roomId: host.roomId }, host.token, opts);
    return { ...host, command };
  }
  return { base, call, open };
}

async function until(read, predicate) {
  for (let attempt = 0; attempt < 40; ++attempt) {
    const value = await read();
    if (predicate(value)) return value;
  }
  assert.fail('The room did not reach the expected public state.');
}

async function leaseGuest({ call, open }) {
  const host = await open();
  const { body: { capability, seat, generation } } = await host.command('offer', { seat: 1, controller: 'guest' });
  const { body: { token } } = await call('join', { roomId: host.roomId, capability });
  const read = () => call(`view?roomId=${host.roomId}`, undefined, token);
   const propose = ({ seat, generation, meetingId, revision, deadline, turn }, choiceId, overrides) =>
     call('propose', { roomId: host.roomId, seat, generation, meetingId, revision, deadline, turn, choiceId, ...overrides }, token);
  const decide = (input, options) => host.command('decide', {
    seat, generation, meetingId: '1', revision: 1, ttlMs: 5_000, ...publicView, ...input,
  }, options);
  const active = async (revision = 1) => (await until(read, ({ body }) => body.revision === revision && body.choices)).body;
  return { host, seat, generation, token, read, propose, decide, active };
}

test('view rejects self-votes, duplicate choices, sparse input and nonscalar observations', () => {
  const input = { seat: 1, ...publicView };
  for (const malformed of [
    { choices: ['seat-1'] }, { choices: ['skip', 'skip'] }, { choices: ['seat-02'] },
    { choices: Array(1) }, { choices: [] }, { seat: null }, { observations: [{ text: 'not a string' }] },
    { observations: Array(1) }, { observations: ['x'.repeat(513)] },
  ]) assert.throws(() => validateView({ ...input, ...malformed }), TypeError);
});

test('room mount requires a loopback same-origin request and does not claim game paths', async (t) => {
  const { base, call } = await fixture(t);
  assert.equal((await fetchHttp(base + '/game')).status, 418);
  assert.equal((await call('rooms', roomInput, undefined, { headers: { Origin: 'https://other.example' } })).status, 403);
  assert.equal((await call('rooms', roomInput, undefined, { headers: { 'Sec-Fetch-Site': 'same-site' } })).status, 403);
  const hostnameResponse = await new Promise((resolve, reject) => {
    get(base + '/bagle/client.mjs', { headers: { Host: 'other.example' } }, (response) => {
      response.resume();
      resolve(response.statusCode);
    }).once('error', reject);
  });
  assert.equal(hostnameResponse, 403);
  const asset = await fetchHttp(base + '/bagle/client.mjs');
  assert.match(asset.headers.get('content-type'), /^text\/javascript/);
  assert.match(asset.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.equal(asset.headers.get('cache-control'), 'no-store');
});

test('one invite claim creates a separate guest bearer bound to one room and seat', async (t) => {
  const { open, call } = await fixture(t);
  const host = await open();
  const { body: { capability } } = await host.command('offer', { seat: 1, controller: 'guest' });
  assert.equal((await host.command('offer', { seat: 1, controller: 'policy' })).status, 409);
  const claims = await Promise.all([1, 2].map(() => call('join', { roomId: host.roomId, capability })));
  assert.deepEqual(claims.map(({ status }) => status).sort(), [200, 409]);
  const { token, seat, generation } = claims.find(({ status }) => status === 200).body;
  assert.equal(new Set([token, host.token, capability]).size, 3);
  assert.deepEqual((await call(`view?roomId=${host.roomId}`, undefined, token)).body, { status: 'idle', seat, generation });
  assert.equal((await call('close', { roomId: host.roomId }, token)).status, 403);
  const other = await open();
  assert.equal((await call(`view?roomId=${other.roomId}`, undefined, token)).status, 401);
  assert.equal((await call(`view?roomId=${host.roomId}`, undefined, capability)).status, 401);
  assert.equal((await call('join', { roomId: host.roomId, capability: '0'.repeat(64) })).status, 401);
});

test('guest gets only the public revision; replay, wrong scope and illegal choices cannot yield an effect', async (t) => {
  const f = await fixture(t);
  const { host, read, propose, decide, active, seat, generation } = await leaseGuest(f);
  const old = decide({ privateNotes: 'must never be copied' });
  const first = await active();
   assert.deepEqual(first, { seat, generation, meetingId: '1', revision: 1, deadline: first.deadline, turn: first.turn, ...publicView });
  const next = decide({ revision: 2 });
  assert.equal((await old).body, null);
  const view = await active(2);
  assert.equal((await propose(first, 'skip')).status, 409);
  assert.equal((await propose(view, 'skip', { seat: 2 })).status, 403);
  assert.equal((await propose(view, 'skip', { generation: generation + 1 })).status, 409);
  assert.equal((await propose(view, 'skip', { deadline: view.deadline + 1 })).status, 409);
  assert.equal((await propose(view, 'seat-1')).status, 400);
  assert.equal((await propose(view, 'seat-3')).status, 400);
  const attempts = await Promise.all([propose(view, 'seat-2'), propose(view, 'seat-2')]);
  assert.deepEqual(attempts.map(({ status }) => status).sort(), [200, 409]);
  const { body: proposal } = await next;
  const { submissionId } = proposal;
  assert.equal(proposal.choiceId, 'seat-2');
  assert.equal(attempts.find(({ status }) => status === 200).body.submissionId, submissionId);
  const redacted = { seat, generation, meetingId: '1', revision: 2, deadline: view.deadline, submissionId };
  assert.deepEqual((await read()).body, { ...redacted, status: 'pending' });
  assert.equal((await host.command('acknowledge', { submissionId, accepted: true })).status, 200);
  assert.deepEqual((await read()).body, { ...redacted, status: 'accepted' });
  assert.equal((await host.command('acknowledge', { submissionId, accepted: false })).status, 409);
  assert.equal((await decide({ revision: 3 })).status, 409);
  assert.equal((await host.command('seal', { meetingId: '1', points: {} })).status, 409);
});

 test('a game rejection allows a fresh turn at the same revision without accepting a replay', async t => {
   const { host, decide, active, propose } = await leaseGuest(await fixture(t, { clock: () => 1000 }));
   const first = decide();
   const old = await active();
   await propose(old, 'skip');
   await host.command('acknowledge', { submissionId: (await first).body.submissionId, accepted: false });
   const next = decide();
   const current = await active();
   assert.equal((await propose(old, 'skip')).status, 409);
   assert.equal((await propose(current, 'seat-2')).status, 200);
   assert.equal((await next).body.choiceId, 'seat-2');
 });
 
test('a revoked lease cannot submit or be replaced until its late effect is acknowledged', async (t) => {
  const { host, propose, read, decide, active, seat, generation } = await leaseGuest(await fixture(t));
  const waiting = decide();
  const view = await active();
  await propose(view, 'skip');
  const { body: proposal } = await waiting;
  const scope = { seat, generation };
  await host.command('revoke', scope);
  assert.equal((await read()).status, 409);
  assert.equal((await propose(view, 'skip')).status, 409);
  assert.equal((await host.command('offer', { seat, controller: 'guest' })).status, 409);
  assert.deepEqual((await host.command('pending', scope)).body, proposal);
  assert.equal((await host.command('acknowledge', { submissionId: '0'.repeat(64), accepted: true })).status, 409);
  assert.equal((await host.command('acknowledge', { submissionId: proposal.submissionId, accepted: true })).body.generation, generation);
  assert.equal((await host.command('pending', scope)).body, null);
  const replacement = await host.command('offer', { seat, controller: 'guest' });
  assert.equal(replacement.body.generation, generation + 1);
  assert.equal((await decide()).status, 409);
});

test('expired views and deliberately disconnected guests produce no effect; guests cannot keep a hostless room alive', async (t) => {
  let now = Date.now();
  const f = await fixture(t, { clock: () => now });
  const { host, token, propose, read, decide, active, seat, generation } = await leaseGuest(f);
  const first = decide();
  const expired = await active();
  now = expired.deadline;
  assert.equal((await propose(expired, 'skip')).status, 409);
  assert.equal((await first).body, null);
  assert.equal((await read()).body.reason, 'timeout');
  const second = decide({ revision: 2 });
  await active(2);
  assert.equal((await f.call('disconnect', { roomId: host.roomId }, token)).status, 200);
  assert.equal((await second).body, null);
  assert.equal((await host.command('status', { seat, generation })).body.reason, 'disconnected');
  const { host: later, read: guestPoll, decide: laterDecision, active: laterActive } = await leaseGuest(f);
  const waiting = laterDecision();
  await laterActive();
  now += 89_000;
  assert.equal((await guestPoll()).status, 200);
  now += 1_000;
  assert.equal((await guestPoll()).status, 409);
  assert.equal((await waiting).body, null);
  assert.equal((await later.command('heartbeat')).status, 409);
});

test('losing a waiting host connection cancels the view but never retries an effect', async (t) => {
  const { host, decide, active, propose, seat, generation } = await leaseGuest(await fixture(t));
  const abort = new AbortController();
  const running = assert.rejects(decide({}, { signal: abort.signal }), { name: 'AbortError' });
  const view = await active();
  abort.abort();
  await running;
  await until(() => host.command('status', { seat, generation }), ({ body }) => body.reason === 'disconnected');
  assert.equal((await propose(view, 'skip')).status, 409);
  assert.equal((await host.command('pending', { seat, generation })).body, null);
});

test('standalone client strips the invite, resumes a guest and cancels a revoked local policy', async (t) => {
  const { base } = await fixture(t);
  const script = await (await fetchHttp(base + '/bagle/client.mjs')).text();
  const client = await import('data:text/javascript;base64,' + Buffer.from(script).toString('base64'));
   browserTab(t, base + '/game?public=1');
   const room = await client.createRoom(roomInput);
   assert.match(room.roomId, /^[0-9a-f]{32}$/);
   const lease = await room.offer({ seat: 1, controller: 'guest' });
   const other = await client.createRoom(roomInput);
   const itsLease = await other.offer({ seat: 1, controller: 'guest' });
   for (const action of ['revoke', 'pending', 'status']) await assert.rejects(other[action](lease), statusError(403));
   await assert.rejects(other.decide({ lease, meetingId: '1', revision: 1, ttlMs: 5_000, ...publicView }), statusError(403));
   assert.equal((await other.status(itsLease)).status, 'idle');
   assert.equal((await other.status(itsLease)).claimed, false);
   const online = globalThis.fetch;
   Object.defineProperty(globalThis, 'fetch', { configurable: true, value: async () => { throw new Error('Offline'); } });
   await assert.rejects(other.close(), /Offline/);
   Object.defineProperty(globalThis, 'fetch', { configurable: true, value: online });
   await other.close();
   await assert.rejects(client.joinSeat({ invite: itsLease.invite }), statusError(409));
   location.href = lease.invite;
  assert.equal(location.pathname + location.search, '/game?public=1');
  await client.joinSeat();
  assert.equal(location.hash, '');
  const resumed = await client.joinSeat();
   assert.equal((await room.status(lease)).claimed, true);
  const running = room.decide({ lease, meetingId: '1', revision: 1, ttlMs: 5_000, ...publicView });
  const guestView = await until(() => resumed.view(), (view) => view.choices);
  await resumed.propose(guestView, 'seat-2');
  const proposal = await running;
  await room.acknowledge(proposal.submissionId, true);
  assert.equal((await resumed.view()).submissionId, proposal.submissionId);
  await resumed.disconnect();
  await assert.rejects(client.joinSeat(), statusError(401));

  const started = Promise.withResolvers();
  const late = Promise.withResolvers();
  const policy = await room.offer({ seat: 1, controller: 'policy', policy: { decide(view, signal) {
    started.resolve({ view, signal });
    return late.promise;
  } } });
  const pending = room.decide({ lease: policy, meetingId: '2', revision: 1, ttlMs: 5_000, ...publicView });
  const observed = await started.promise;
  assert.deepEqual(observed.view.choices, publicView.choices);
  await room.revoke(policy);
  late.resolve('seat-2');
  assert.equal(await pending, null);
  assert.equal(observed.signal.aborted, true);
  assert.equal(await room.pending(policy), null);
  const next = await room.offer({ seat: 1, controller: 'policy', policy: { decide: () => 'skip' } });
   const replacement = await room.decide({ lease: next, meetingId: '2', revision: 1, ttlMs: 5_000, ...publicView });
  assert.equal(replacement.choiceId, 'skip');
  await room.acknowledge(replacement.submissionId, false);
  assert.equal((await room.status(next)).reason, 'game-rejected');
  await room.close();
  assert.equal((await resumed.view()).reason, 'disconnected');
});
