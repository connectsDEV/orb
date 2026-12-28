import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { demo } from './demo.mjs';

test('the loopback demo serves reviewed browser files, not the checkout or a cross-origin room', async t => {
  const { server } = demo();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.address().port}`;
  const code = await fetch(origin + '/bagle/client.mjs');
  assert.match(code.headers.get('content-type'), /javascript/);
  assert.match(code.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.equal(code.headers.get('referrer-policy'), 'no-referrer');
  assert.equal((await (await fetch(origin + '/bagle/v1/capabilities')).json()).testnet, false);
   for (const path of ['/server.mjs', '/bagle/server.mjs', '/package.json', '/prover/circuit.go', '/.git/config',
     '/%2e%2e/kit/proof.mjs', '/bagle/sign', '/bagle/wallet.mjs', '/detention/../checks/round.cjs']) {
    assert.equal((await fetch(origin + path)).status, 404, path);
  }
  assert.equal((await fetch(origin + '/bagle/v1/rooms', {
    method: 'POST', headers: { Origin: 'https://example.invalid', 'Content-Type': 'application/json' },
    body: JSON.stringify({ gameId: 'council', rules: 'plurality-7-v1' }),
  })).status, 403);
});
