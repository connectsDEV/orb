import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createHost } from './server.mjs';

async function fixture(t, sponsorship) {
  let now = 0;
  const server = createHost({ clock: () => now, sponsorship });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await server.drain();
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, token, data, origin = url) => {
    const headers = { origin };
    if (token) headers.authorization = 'Bearer ' + token;
    if (data) headers['content-type'] = 'application/json';
    return fetch(url + '/api/' + path, { headers, method: data ? 'POST' : 'GET', body: JSON.stringify(data) });
  };
  const { version, digest, review } = await (await call('crew')).json();
  const offer = { version, digest, review, mode: 'local' };
  return {
    call,
    offer,
    advance(delta) {
      now += delta;
    },
  };
}

test('a crew link is not room authority or an instruction to pay; access is private', async (t) => {
  const { call, offer } = await fixture(t);
  assert.equal((await call('start', null, offer, 'https://other.invalid')).status, 403);
  assert.equal((await call('start', null, { ...offer, mode: 'sponsored' })).status, 409);
  assert.equal((await call('start', null, { ...offer, review: 'changed' })).status, 409);
  assert.equal((await call('seat', offer.digest)).status, 401);
  const a = await (await call('start', null, offer)).json();
  const b = await (await call('start', null, offer)).json();
  assert.ok(a.matchId && b.matchId);
  assert.notEqual(a.matchId, b.matchId);
  assert.notEqual(a.token, b.token);
  assert.equal(a.seat.roster.filter((p) => p.ai).length, 3);
  for (const p of a.seat.roster)
    assert.deepEqual(Object.keys(p).sort(), ['ai', 'color', 'dead', 'id', 'name', 'voted']);
  assert.equal(JSON.stringify(a.seat).includes('impostors'), false);
  const command = { type: 'external', choiceId: 'kill:pilot', sequence: 1, round: 0, phase: 'intro' };
  assert.deepEqual(await (await call('input', a.token, command)).json(), { accepted: false });
  assert.equal((await call('input', a.token, command)).status, 409);
  const rematch = await (await call('start', a.token, offer)).json();
  assert.notEqual(a.matchId, rematch.matchId);
  assert.equal((await call('seat', a.token)).status, 401);
  assert.equal((await call('leave', b.token, {})).status, 200);
  assert.equal((await call('seat', b.token)).status, 401);
  assert.equal((await call('seat', rematch.token)).status, 200);
});

test('an abandoned browser loses its private session', async (t) => {
  const { call, offer, advance } = await fixture(t);
  const { token } = await (await call('start', null, offer)).json();
  advance(91000);
  assert.equal((await call('seat', token)).status, 401);
});

test('optional sponsorship requires the reviewed offer and never carries consent into a rematch', async (t) => {
  const offer = {
    offerId: '7bbf1de29e2d4275a918928c54dbd959',
    disclosure: 'public-ballot-v1',
    provider: 'otari-test',
    name: 'Test treasury',
    capStroops: '100',
    expiresAt: Date.now() + 20000,
  };
  let currentOffer = { ...offer, offerId: '6d59c72f161b47e3bca4c88c0b6c5173' };
  let stopped = false;
  const { call, offer: crew } = await fixture(t, {
    offer: () => currentOffer,
    claim(body) {
      assert.deepEqual(body, approved);
      currentOffer = null;
      return {
        stop() {
          stopped = true;
        },
        snapshot: () => ({ name: offer.name, stopped }),
      };
    },
    stop() {
      currentOffer = null;
    },
    async drain() {},
  });
  const stale = (await (await call('crew')).json()).offer;
  currentOffer = offer;
  assert.deepEqual((await (await call('crew')).json()).offer, offer);
  const approved = {
    ...crew,
    mode: 'sponsored',
    consent: true,
    fallback: 'local',
    offerId: offer.offerId,
    disclosure: offer.disclosure,
    provider: offer.provider,
    sponsorName: offer.name,
    capStroops: offer.capStroops,
    expiresAt: offer.expiresAt,
  };
  for (const changes of [
    { consent: undefined },
    { consent: 'true' },
    { fallback: undefined },
    { fallback: 'none' },
    { offerId: undefined },
    { offerId: stale.offerId },
    { disclosure: undefined },
    { disclosure: 'numbered-choices-v0' },
    { provider: undefined },
    { provider: 'other-provider' },
    { sponsorName: 'Other sponsor' },
    { capStroops: '101' },
    { expiresAt: offer.expiresAt - 1 },
  ])
    assert.equal((await call('start', null, { ...approved, ...changes })).status, 409);
  const started = await call('start', null, approved);
  assert.equal(started.status, 201);
  const { token } = await started.json();
  assert.equal((await call('start', null, approved)).status, 409);
  assert.equal((await (await call('crew')).json()).offer, null);
  assert.equal((await call('input', token, { type: 'move', sequence: 2, x: 0, y: 0 })).status, 200);
  assert.deepEqual(await (await call('input', token, { type: 'stop', sequence: 1 })).json(), { accepted: true });
  assert.equal((await (await call('seat', token)).json()).sponsor.stopped, true);
  const replay = await call('start', token, crew);
  assert.equal(replay.status, 201);
  assert.equal('sponsor' in (await replay.json()).seat, false);
});
