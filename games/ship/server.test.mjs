import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createHost } from './server.mjs';

async function fixture(t) {
  let now = 0;
  const server = createHost({ clock: () => now });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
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
