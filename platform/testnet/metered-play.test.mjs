import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkPackage } from '../metering/preflight/index.mjs';
import { fingerprint } from '../service-evidence/reconcile.mjs';
import { audit, observe, prepare } from './metered-play.mjs';

const review = { exercise: 'metered-play', operator: 'Shipyard', actions: [] };

async function pinnedReview() {
  const { packageSha256 } = await prepare(review);
  return { ...review, meteredPlay: { packageSha256 } };
}

function independentFor(fixture, replaySha256) {
  const { observationsSha256, statementSha256 } = fixture;
  return { meteredPlay: { replaySha256, observationsSha256, statementSha256 } };
}

test('preparation holds without the exact owner-local model, supervised trial and attributable payer contract', async () => {
  const result = await prepare(await pinnedReview());
  assert.ok(result.blockers.some(line => line.includes('qwen2.5-0.5b-instruct-q5_k_m.gguf') && line.includes('prompt.utf8')));
  assert.ok(result.blockers.some(line => line.includes('supervisor') && line.includes('independent observer')));
  assert.ok(result.blockers.some(line => line.includes('itemized billing contract')));
  assert.ok(result.blockers.some(line => line.includes('Testnet RPC/network reset anchor')));
  assert.deepEqual(result.artifacts, {});
});

test('missing compiled bytes hold; an existing substituted inventory conflicts without leaking its path', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'metered-private-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const pinned = await pinnedReview();
  const missing = await prepare({ ...pinned, meteredPlay: { ...pinned.meteredPlay, compiledDirectory: join(dir, 'missing') } });
  assert.ok(missing.blockers.some(line => line.includes('compiled worker files are unavailable')));
  assert.equal(missing.artifacts.compiled, undefined);
  await assert.rejects(prepare({ ...pinned, meteredPlay: { ...pinned.meteredPlay, compiledDirectory: dir } }),
    { code: 'conflict', message: 'Reviewed compiled worker evidence did not match.' });
  await assert.rejects(prepare({ ...pinned, meteredPlay: { packageSha256: '0'.repeat(64), compiledDirectory: dir } }),
    { code: 'conflict', message: 'Reviewed metering preflight package changed.' });
});

test('no retained cut or an asserted native run cannot establish metered play', async () => {
  const pinned = await pinnedReview();
  const empty = observe(pinned, []);
  assert.deepEqual(empty.missing, ['offline-metering-cut']);
  const result = await audit(pinned, empty, { meteredPlay: { verified: true } });
  assert.equal(result.verified, false);
  assert.equal(result.claims[0].status, 'held');
  assert.throws(() => observe(pinned, [{ status: 'native-worker-reported-synthetic-only', fixture: {} }]), { code: 'conflict' });
});

test('independently pinned inert replay is synthetic only and rejects repinned incomplete itemization', async () => {
  // Use the existing disposable inert check, never the native/model host.
  const original = await checkPackage();
  const pinned = await pinnedReview();
  const observations = observe(pinned, [original]);
  const independent = independentFor(original.fixture, original.replaySha256);
  const result = await audit(pinned, observations, independent);
  assert.equal(result.verified, false);
  assert.equal(result.claims[0].status, 'matched-synthetic');
  assert.deepEqual(result.claims[0].actual, { paidTestStroops: '41', returnedTestStroops: '59', pricing: 'held-unpriced', collectibleUsd: null });
  assert.equal(result.claims[1].status, 'held');

  const changed = structuredClone(original);
  changed.fixture.statement.attempts[0].increments[0].lines.pop();
  changed.fixture.statementSha256 = fingerprint(changed.fixture.statement);
  await assert.rejects(audit(pinned, observe(pinned, [changed]), independent),
    { code: 'conflict', message: 'Independent metering package, observations or payer pin changed.' });
  const repinned = independentFor(changed.fixture, fingerprint({ local: changed.local, fixture: changed.fixture }));
  await assert.rejects(audit(pinned, observe(pinned, [changed]), repinned),
    { code: 'conflict', message: 'Offline route, worker, game or itemized payer evidence did not reconcile.' });
});
