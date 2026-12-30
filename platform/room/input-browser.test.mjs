import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRoomClient } from '@bagle/room';
import { serveInputBrowser } from './input-browser-host.mjs';

test('the browser courier Room moves from a steering frame and stops on release', async t => {
  let now = 1_000;
  const page = await serveInputBrowser({ clock: () => now });
  t.after(page.close);
  const response = await fetch(new URL('/session', page.url), {
    method: 'POST', headers: { Origin: new URL(page.url).origin },
  });
  assert.equal(response.status, 200);
  const { url, token, scope, memberId, after, gameId, definitionVersion } = await response.json();
  const peer = createRoomClient({ url, token });
  await peer.request('resume', { memberId, after, gameId, definitionVersion }, scope);

  const projection = async () => (await peer.poll()).at(-1);
  let frame = 0;
  const steer = ({ epoch, tick, result }, x, z) => peer.request('input', {
    ...result.value.authority, epoch, sampleTick: tick, frame: frame++, value: { x, z },
  });
  now += 50;
  const start = await projection();
  assert.deepEqual(start.result.value.public, { x: 0, z: 0, crates: 0 });
  await steer(start, 1, 0);
  now += 50;
  const moved = await projection();
  assert.deepEqual(moved.result.value.public, { x: 0.25, z: 0, crates: 0 });
  await steer(moved, 0, 0);
  now += 50;
  assert.deepEqual((await projection()).result.value.public, { x: 0.25, z: 0, crates: 0 });
});
