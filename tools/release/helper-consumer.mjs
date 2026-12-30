// Copied into the independent consumer and run in a fresh Node process at each step.
import assert from 'node:assert/strict';
import { readFileSync, realpathSync } from 'node:fs';
import { findPackageJSON } from 'node:module';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const expected = process.argv[2];
const local = name => join(import.meta.dirname, 'node_modules', name);
function installed(name, version) {
  const path = findPackageJSON(name, import.meta.url);
  assert.equal(realpathSync(path), join(local(name), 'package.json'));
  const manifest = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(manifest.name, name);
  assert.equal(manifest.version, version);
  const entry = realpathSync(fileURLToPath(import.meta.resolve(name)));
  assert.ok(entry.startsWith(local(name) + sep), 'Expected a consumer-local package entry');
}

installed('@bagle/practice-policy', '0.1.0');
const { choose } = await import('@bagle/practice-policy');
assert.equal(choose({ authority: null, choices: ['push'] }), null);
if (expected === 'removed') {
  for (const name of ['@bagle/room', '@bagle/lobby', '@bagle/room/motion']) {
    assert.throws(() => import.meta.resolve(name), { code: 'ERR_MODULE_NOT_FOUND' });
  }
} else {
  installed('@bagle/room', expected);
  installed('@bagle/lobby', expected);
  const { ROOM_VERSION, createRoomClient, RoomError } = await import('@bagle/room');
  const { listenLobby } = await import('@bagle/lobby');
  assert.equal(ROOM_VERSION, 'bagle/room/v2');
  assert.throws(() => createRoomClient({}), RoomError);
  await assert.rejects(listenLobby({ room: {}, definition: { schemas: { events: {} } }, seats: [],
    legacyTurns: true, privateEvent: 'undeclared' }), /Expected a declared game event/);
  if (expected === '0.1.0') {
    await assert.rejects(import('@bagle/room/motion'), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
  } else {
    const { createMotionTrack } = await import('@bagle/room/motion');
    const track = createMotionTrack((a, b, fraction) => a + (b - a) * fraction);
    track.push({ epoch: 1, sequence: 1, serverTimeMs: 100 }, { segment: 1, state: 2 });
    track.push({ epoch: 1, sequence: 2, serverTimeMs: 200 }, { segment: 1, state: 6 });
    assert.equal(track.sample(150), 4);
  }
}
