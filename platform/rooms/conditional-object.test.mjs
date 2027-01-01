import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import test from 'node:test';
import { conditionalObject } from './conditional-object.mjs';
import { openObjectFixture } from './conditional-store-fixture.mjs';

async function fixture(t) {
  const tokens = [randomUUID(), randomUUID()];
  const server = await openObjectFixture({ tokens, expiresAtMs: Date.now() + 30_000 });
  t.after(() => server.close());
  const [first, second] = tokens.map(token => conditionalObject({ url: server.url, token }));
  return { ...server, first, second, tokens };
}

test('a grant that expires during PUT cannot commit or read the object', async t => {
  const tokens = [randomUUID(), randomUUID()];
  let time = 0;
  const store = await openObjectFixture({ tokens, expiresAtMs: 3, clock: () => ++time });
  t.after(() => store.close());
  const object = conditionalObject({ url: store.url, token: tokens[0] });
  await assert.rejects(object.compareAndSwap(null, 'uncommitted'));
  assert.equal(time, 3);
  assert.equal(store.metrics().writes, 0);
  await assert.rejects(object.readVersion());
  await assert.rejects(object.read());
  assert.equal(store.metrics().reads, 0);
});

test('the local object grant cannot be redirected to a different origin or path', () => {
  const token = randomUUID();
  for (const url of ['https://example.invalid/cut', 'http://localhost:8000/cut',
    'http://127.0.0.1:8000/cut?other', 'http://127.0.0.1:65536/cut']) {
    assert.throws(() => conditionalObject({ url, token }), /endpoint/);
  }
});

test('one claimant wins each conditional create and replacement across independent clients', async t => {
  const { first, second, metrics } = await fixture(t);
  assert.equal(await first.read(), null);
  assert.equal(await second.readVersion(), null);

  const claims = await Promise.all([first.compareAndSwap(null, 'first'), second.compareAndSwap(null, 'second')]);
  assert.equal(claims.filter(Boolean).length, 1);
  const version = claims.find(Boolean);
  assert.match(version, /^"[^"\s]+"$/);
  assert.deepEqual(await second.read(), { version, value: claims[0] ? 'first' : 'second' });

  const replacements = await Promise.all([
    first.compareAndSwap(version, 'first replacement'), second.compareAndSwap(version, 'second replacement'),
  ]);
  assert.equal(replacements.filter(Boolean).length, 1);
  const replaced = replacements.find(Boolean);
  assert.notEqual(replaced, version);
  assert.equal(await first.compareAndSwap(version, 'stale writer'), null);
  assert.equal(await first.compareAndSwap(null, 'already exists'), null);
  assert.deepEqual(await second.read(), { version: replaced, value: replacements[0] ? 'first replacement' : 'second replacement' });
  assert.equal(await first.readVersion(), replaced);
  const sameValue = await first.compareAndSwap(replaced, replacements[0] ? 'first replacement' : 'second replacement');
  assert.notEqual(sameValue, replaced);
  assert.notEqual(sameValue, version);
  assert.equal(metrics().writes, 3);
});

test('the object endpoint denies ungranted tokens and unconditional or wildcard writes', async t => {
  const { first, url, tokens, metrics } = await fixture(t);
  const stranger = conditionalObject({ url, token: randomUUID() });
  await assert.rejects(stranger.read());
  await assert.rejects(stranger.readVersion());
  await assert.rejects(stranger.compareAndSwap(null, 'ungranted write'));
  const version = await first.compareAndSwap(null, 'kept');
  for (const condition of [{}, { 'If-Match': '*' }, { 'If-Match': `W/${version}` },
    { 'If-None-Match': '*', 'If-Match': version }]) {
    const response = await fetch(url, {
      method: 'PUT', headers: { Authorization: `Bearer ${tokens[0]}`, ...condition }, body: 'unfenced replacement',
    });
    assert.ok(response.status >= 400 && response.status < 500);
  }
  assert.deepEqual(await first.read(), { version, value: 'kept' });
  assert.equal(metrics().writes, 1);
});

test('a failed or lost PUT acknowledgment does not retry or bypass the committed version', async t => {
  const { first, second, failNext, metrics } = await fixture(t);
  const version = await first.compareAndSwap(null, 'original');
  failNext('before');
  await assert.rejects(first.compareAndSwap(version, 'not committed'));
  assert.deepEqual(await second.read(), { version, value: 'original' });
  assert.equal(metrics().writes, 1);

  failNext('after');
  await assert.rejects(first.compareAndSwap(version, 'committed without reply'));
  const committed = await second.read();
  assert.equal(committed.value, 'committed without reply');
  assert.notEqual(committed.version, version);
  assert.equal(await first.compareAndSwap(version, 'stale writer'), null);
  assert.equal(metrics().writes, 2);
  assert.notEqual(await second.compareAndSwap(committed.version, 'new claim'), committed.version);
});

test('the 2 MiB limit applies to UTF-8 bytes on both sides of the loopback boundary', async t => {
  const { first, second, url, tokens, metrics } = await fixture(t);
  const full = '\uFEFF' + 'é'.repeat(1024 * 1024 - 2) + '!';
  const version = await first.compareAndSwap(null, full);
  assert.equal(await second.readVersion(), version);
  const read = await second.read();
  assert.equal(read.value === full, true);
  await assert.rejects(first.compareAndSwap(version, full + '!'));
  const response = await fetch(url, {
    method: 'PUT', headers: { Authorization: `Bearer ${tokens[1]}`, 'If-Match': version }, body: full + '!',
  });
  assert.equal(response.status, 413);
  assert.equal(await first.readVersion(), version);
  assert.equal(metrics().writes, 1);
});

test('HTTP redirects, weak versions and oversized downloads never become authoritative', async t => {
  let followups = 0;
  let mode = 'redirect';
  const server = createServer((req, res) => {
    if (req.url !== '/cut') {
      followups++;
      res.writeHead(200, { ETag: '"wrong"' }).end();
    } else if (mode === 'redirect') {
      res.writeHead(307, { Location: '/wrong' }).end();
    } else if (mode === 'weak') {
      res.writeHead(200, { ETag: 'W/"weak"' }).end();
    } else {
      res.writeHead(200, { ETag: '"large"' });
      res.write('x'.repeat(2 * 1024 * 1024));
      res.end('x');
    }
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  const object = conditionalObject({ url: `http://127.0.0.1:${server.address().port}/cut`, token: randomUUID() });
  await assert.rejects(object.readVersion());
  await assert.rejects(object.compareAndSwap(null, 'must not follow'));
  assert.equal(followups, 0);
  mode = 'weak';
  await assert.rejects(object.readVersion());
  mode = 'large';
  await assert.rejects(object.read());
});