import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { prepareOverlay } from './overlay.mjs';

// This source is already part of the private checkout. It is read as bytes,
// not imported into the test or used to start a game.
const manifest = JSON.parse(readFileSync(new URL('./detention/overlay.json', import.meta.url)));
const source = new Map(manifest.inputs.map(({ path }) => [path, readFileSync(new URL(`../../${path}`, import.meta.url))]));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

test('an in-memory overlay preserves the original and leaves notices out of the changed set', () => {
  const fingerprints = Array.from(source.values(), hash);
  const result = prepareOverlay('detention', source);
  const expected = new Set(manifest.edits.map(edit => edit.path));
  assert.deepEqual(new Set(result.keys()), new Set([...expected, 'bagle-adapter.mjs', 'bagle-lease.mjs']));
  for (const path of expected) assert.notEqual(hash(result.get(path)), hash(source.get(path)));
  for (const { role, path } of manifest.inputs) if (role !== 'source') assert.equal(result.has(path), false);
  assert.deepEqual(Array.from(source.values(), hash), fingerprints);
});

test('a one-byte substitution, unreviewed asset or missing notice refuses the whole overlay', () => {
  const input = new Map(source);
  input.set('unreviewed.png', Buffer.alloc(0));
  assert.throws(() => prepareOverlay('detention', input), /precise source/);
  input.delete('unreviewed.png');
  for (const [path, bytes] of source) {
    const altered = Buffer.from(bytes);
    altered[0] ^= 1;
    input.set(path, altered);
    assert.throws(() => prepareOverlay('detention', input), /Wrong, missing/);
    input.set(path, bytes);
  }
  input.delete(manifest.inputs.find(entry => entry.role === 'notice').path);
  assert.throws(() => prepareOverlay('detention', input), /Wrong, missing/);
  assert.throws(() => prepareOverlay('../detention', source), /reviewed port/);
});
