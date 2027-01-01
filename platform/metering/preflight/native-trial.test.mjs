import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fingerprint } from '../../service-evidence/reconcile.mjs';
import { runNativeTrial } from './native-trial.mjs';
import { spawnSync } from 'node:child_process';
import { checkService } from './service.mjs';
import { inspectPackage } from './index.mjs';
import { openTrialJournal, trialAuthority } from './trial-journal.mjs';
import { openTrialWorker } from './worker-protocol.mjs';

// Exercise only negative launch paths and the durable gate independently.
// Both input trees are empty. No executable, model, prompt or real authority.
function setup(t) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'private-trial-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const compiledDirectory = join(root, 'build'), trialDirectory = join(root, 'inputs'), journalDirectory = join(root, 'private');
  for (const dir of [compiledDirectory, trialDirectory, journalDirectory]) mkdirSync(dir);
  const review = { approvalSha256: 'a'.repeat(64), receiptSha256: 'b'.repeat(64), promptSha256: 'c'.repeat(64),
    compiledDirectory, trialDirectory, journalDirectory, expiresAt: Date.now() + 60_000 };
  const path = join(journalDirectory, 'cpu-trial.sqlite');
  const db = new DatabaseSync(path);
  db.exec('CREATE TABLE trial (review TEXT PRIMARY KEY, state TEXT, obligation TEXT, evidence TEXT) STRICT;');
  db.prepare("INSERT INTO trial VALUES (?, 'ready', NULL, NULL)").run(fingerprint(review));
  db.close();
  const controller = new AbortController();
  const acknowledge = role => request => {
    assert.deepEqual(request.review, review);
    if (request.phase !== 'review') assert.equal(request.scope.generation, 'original');
    return fingerprint([role, request]);
  };
  const capabilities = { operator: acknowledge('operator'), supervisor: acknowledge('supervisor'),
    observer: request => request.phase === 'first' ? false : acknowledge('observer')(request), signal: controller.signal };
  return { path, review, controller, capabilities, executable: join(compiledDirectory, 'orbit_cpu_meter_worker.exe') };
}

const scope = Object.freeze({ generation: 'original', allocationId: 'allocation' });
const stepId = '1'.repeat(32);
const refused = { message: 'CPU trial refused or outcome unknown. Preserve the original journal; do not retry.' };

test('the host rejects absent, shared, async, stale or revoked capabilities and never discloses their diagnostics', async t => {
  const { review, capabilities, controller } = setup(t);
  await assert.rejects(runNativeTrial(review), refused);
  for (const change of [{ operator: undefined }, { supervisor: true }, { observer: capabilities.operator }, { signal: {} },
    { observer: async () => true }, { observer: async () => { throw new Error('private-marker'); } },
    { observer: () => 'stale' }, { operator: () => { throw new Error('private-marker'); } }]) {
    assert.throws(() => trialAuthority(review, { ...capabilities, ...change }));
    await assert.rejects(runNativeTrial(review, { ...capabilities, ...change }), refused);
  }
  for (const extra of [{ executable: 'replacement' }, { args: [] }, { env: {} }, { shell: true }]) {
    assert.throws(() => trialAuthority({ ...review, ...extra }, capabilities), /review or capabilities/);
  }
  assert.throws(() => trialAuthority({ ...review, expiresAt: Date.now() }, capabilities), /expired/);
  controller.abort('private-marker');
  await assert.rejects(runNativeTrial(review, capabilities), refused);
  assert.throws(() => openTrialWorker(t, {}, {}, { start() { assert.fail(); } }), /Missing CPU trial authority/);
});

test('input drift, missing bytes and an unreviewed replacement journal cannot start or spend the reviewed slot', async t => {
  const { path, review, capabilities } = setup(t);
  for (const change of [{ approvalSha256: 'f'.repeat(64) }, { receiptSha256: 'e'.repeat(64) }, { expiresAt: review.expiresAt + 1 },
    { promptSha256: 'd'.repeat(64) }, { compiledDirectory: review.trialDirectory }]) {
    await assert.rejects(openTrialJournal({ ...review, ...change }), /changed/);
  }
  await assert.rejects(runNativeTrial(review, capabilities), refused);
  const journal = await openTrialJournal(review);
  journal.close();
  rmSync(path);
  await assert.rejects(openTrialJournal(review), { code: 'ENOENT' });
});

test('two pre-opened hosts cannot replace an unknown launch with a new allocation or retry after restart', async t => {
  const { path, review, capabilities, executable } = setup(t);
  const [one, two] = await Promise.all([openTrialJournal(review), openTrialJournal(review)]);
  const authority = trialAuthority(review, { ...capabilities, supervisor(request) {
    if (request.phase === 'start') {
      const reader = new DatabaseSync(path, { readOnly: true });
      try {
        const row = reader.prepare('SELECT state,obligation FROM trial').get();
        assert.deepEqual({ ...row }, { state: 'unknown', obligation: fingerprint({ scope, stepId }) });
      } finally { reader.close(); }
      throw new Error('start denied');
    }
    return capabilities.supervisor(request);
  } });
  try {
    assert.throws(() => authority.reserve(one, executable, scope, stepId), /start denied/);
    assert.throws(() => two.claim({ ...scope, allocationId: 'replacement' }, '2'.repeat(32)), /unavailable/);
    assert.throws(() => one.claim(scope, stepId), /unavailable/);
  } finally { one.close(); two.close(); }
  await assert.rejects(openTrialJournal(review), /consumed/);
});

test('an inherited parent environment is refused before the worker can start', () => {
  const module = new URL('./native-trial.mjs', import.meta.url).href;
  const p = spawnSync(process.execPath, ['--input-type=module', '-e',
    `import {requireCleanParent} from ${JSON.stringify(module)}; try { requireCleanParent(); } catch { process.exitCode=17; }`],
  { env: { PARENT_ONLY: 'private-marker' } });
  assert.equal(p.status, 17);
  assert.equal(p.stderr.length, 0);
});

test('interrupted operator preparation keeps both original books and cannot replace a funded allocation', async t => {
  const { review } = setup(t);
  const { local, cpuStaging } = inspectPackage();
  const after = [];
  const lifetime = { retainIn: review.journalDirectory, after: task => after.push(task) };
  try {
    await assert.rejects(checkService(lifetime, local, cpuStaging.manifest, {}), /Missing CPU trial authority/);
  } finally {
    for (const task of after.reverse()) await task();
  }
  const dir = review.journalDirectory;
  const meter = new DatabaseSync(join(dir, 'service', 'meter.sqlite'), { readOnly: true });
  const routes = new DatabaseSync(join(dir, 'routes', 'routes.sqlite'), { readOnly: true });
  try {
    const row = meter.prepare('SELECT funded, authorized FROM meter_allocation_v1').get();
    assert.equal(row.funded, 1);
    assert.equal(row.authorized, '0');
    assert.equal(routes.prepare('SELECT COUNT(*) AS entries FROM preflight_funding_v1').get().entries, 1);
    await assert.rejects(checkService(lifetime, local, cpuStaging.manifest, {}), { code: 'EEXIST' });
  } finally { routes.close(); meter.close(); }
});

test('the process guard can close only the original attempt once', async t => {
  const { review } = setup(t);
  const journal = await openTrialJournal(review);
  try {
    journal.claim(scope, stepId);
    journal.complete('a'.repeat(64));
    assert.throws(() => journal.complete('b'.repeat(64)), /unavailable/);
  } finally { journal.close(); }
  await assert.rejects(openTrialJournal(review), /consumed/);
});

test('lost reservation and stale observer identity revoke an issued obligation without another start', async t => {
  const { path, review, capabilities, executable } = setup(t);
  const journal = await openTrialJournal(review);
  try {
    const authority = trialAuthority(review, { ...capabilities, observer(request) {
      return fingerprint(['observer', request.pid ? { ...request, pid: 51 } : request]);
    } });
    const attempt = authority.reserve(journal, executable, scope, stepId);
    assert.throws(() => attempt.check('first', 52, stepId, null), /verification refused/);
    const db = new DatabaseSync(path);
    try { db.exec("UPDATE trial SET state='revoked'"); } finally { db.close(); }
    assert.throws(() => attempt.check('first', 51, stepId, null), /reservation lost/);
  } finally { journal.close(); }
  await assert.rejects(openTrialJournal(review), /consumed/);
});

test('a changed service identity, missing PID, withheld observer or Stop cannot qualify the first command', async t => {
  const { review, capabilities, controller, executable } = setup(t);
  const journal = await openTrialJournal(review);
  try {
    const authority = trialAuthority(review, capabilities);
    assert.throws(() => authority.reserve(journal, executable, { ...scope, generation: 'substituted' }, stepId), /substituted/);
    const attempt = authority.reserve(journal, executable, scope, stepId);
    assert.throws(() => attempt.check('first', undefined, stepId, null), /identity/);
    assert.throws(() => attempt.check('first', 1, stepId, null), /verification refused/);
    controller.abort();
    assert.throws(() => attempt.check('continue', 1, stepId, null), /stopped/);
  } finally { journal.close(); }
  await assert.rejects(openTrialJournal(review), /consumed/);
});
