import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadPreset } from './preset.mjs';

const executable = fileURLToPath(new URL('../../artifacts/native/bagle.exe', import.meta.url));

test('the trusted Night Shift review opens a fresh private game setup each time', () => {
  const preset = loadPreset(executable);
  assert.equal(preset.title, 'Night Shift');
  assert.deepEqual(
    preset.roster.map(({ id, name, ai }) => [id, name, ai]),
    [
      ['pilot', 'Pilot', false],
      ['beacon', 'Beacon', true],
      ['moth', 'Moth', true],
      ['tess', 'Tess', true],
    ],
  );

  const first = preset.accept(preset.review.id);
  const second = preset.accept(preset.review.id);
  assert.notEqual(first.id, second.id);
  assert.match(first.id, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  assert.equal(first.visibility, 'private');
  assert.equal(first.profileKind, 'frozen');
  assert.equal(first.crew, preset.digest);
  assert.equal(first.campaignReference, null);
  assert.equal(first.sponsorEligible, false);
  assert.deepEqual(first.game, {
    id: 'impostor-ship',
    mode: 'private',
    map: 'kestrel',
    seats: 4,
    harness: 'impostor-ship-host-rules',
  });
  assert.deepEqual(
    first.roster.map(({ number, occupant, companion }) => [number, occupant, companion?.id]),
    [
      [1, 'human', undefined],
      [2, 'ai', 'beacon'],
      [3, 'ai', 'moth'],
      [4, 'ai', 'tess'],
    ],
  );
});

test('a different well-formed review ID cannot open a private lobby', () => {
  const preset = loadPreset(executable);
  const { id } = preset.review;
  const changed = (id[0] === '0' ? '1' : '0') + id.slice(1);
  assert.throws(() => preset.accept(changed), /Setup changed or review ID did not match/);
});
