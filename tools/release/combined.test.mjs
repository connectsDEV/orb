import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { combined, submission } from './combined-policy.mjs';
import { liveReceipt, localReceipt } from './kit-policy.mjs';

async function workspace(t, paths = combined.required) {
  const root = await mkdtemp(join(tmpdir(), 'bagle combined '));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, 'source');
  await mkdir(cwd);
  const git = (...args) => {
    const result = spawnSync('git', ['-c', 'core.autocrlf=false', '-c', 'user.name=Rehearsal',
      '-c', 'user.email=rehearsal@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
      cwd, encoding: 'utf8', windowsHide: true,
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git('init', '-q');
  const put = async (path, bytes) => {
    const full = join(cwd, path);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, bytes);
  };
  const original = path => readFile(new URL(`../../${path}`, import.meta.url));
  await Promise.all([...paths].map(async path => put(path, await original(path))));
  return {
    root, cwd, put, original,
    commit: () => (git('add', '--all'), git('commit', '-qm', 'local fixture'), git('rev-parse', 'HEAD')),
    run: (...args) => spawnSync(process.execPath, ['tools/release/source.mjs', ...args], {
      cwd, encoding: 'utf8', windowsHide: true,
    }),
  };
}

const ok = result => assert.equal(result.status, 0, result.stderr);
const refused = (result, reason) => {
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, reason);
};

test('combined archive is reproducible and local-only, with the runnable entry rather than the Ship project', async t => {
  const { root, put, run, commit } = await workspace(t);
  const excluded = ['AGENTS.md', '.agents/plan.md', 'games/ship/server.mjs', 'platform/wallet/local.env', 'artifacts/build.wasm'];
  for (const path of excluded) await put(path, 'Unreviewed, must not ship');
  const revision = commit();
  const one = join(root, 'first'), two = join(root, 'second');
  ok(run('stage-combined', revision, one));
  await put('entry/start.mjs', 'Uncommitted edits are not candidate bytes');
  ok(run('stage-combined', revision, two));
  ok(run('verify-combined', revision, one));
  for (const name of ['bagle-source.zip', 'bagle-source.zip.sha256', 'manifest.json']) {
    assert.deepEqual(await readFile(join(one, name)), await readFile(join(two, name)));
  }
  const manifest = JSON.parse(await readFile(join(one, 'manifest.json'), 'utf8'));
  assert.equal(manifest.profile, 'combined');
  assert.match(manifest.scope, /LOCAL-ONLY.*no live Stellar receipt/);
  assert.deepEqual(manifest.evidence, { local: localReceipt, live: null });
  const paths = manifest.files.map(({ path }) => path);
  for (const path of ['entry/start.mjs', 'entry/index.html', 'entry/README.md', 'kit/mcp.mjs',
    'examples/detention/school/guest.js', 'platform/renderers/package-lock.json', 'platform/console/server.mjs',
    'docs/beacon-v2.json', 'contracts/policy/src/fips204-sigver.json']) assert.ok(paths.includes(path), path);
  for (const path of [...excluded, liveReceipt]) assert.ok(!paths.includes(path), path);
  refused(run('verify-kit', revision, one), /modified/);
  await writeFile(join(one, 'bagle-source.zip.sha256'), 'wrong digest');
  refused(run('verify-combined', revision, one), /modified/);
});

test('combined refuses missing or unreviewed entry source, credentials and live evidence', async t => {
  const { root, cwd, put, run, commit, original } = await workspace(t);
  const revision = commit();
  const policy = 'tools/release/combined-policy.mjs';
  const output = join(root, 'must not stage');
  const bytes = await original(policy);
  await put(policy, Buffer.concat([bytes, Buffer.from('\n// modified checkout policy\n')]));
  refused(run('stage-combined', revision, output), /exporter differs/);
  await put(policy, bytes);
  const cases = [
    ['entry/check.mjs', null, /Missing required combined source: entry\/check\.mjs/],
    ['entry/extra.mjs', 'unreviewed', /Unclassified committed path/],
    ['entry/README.md', `${['api', 'key'].join('_')}: 'fixture-would-be-credential'`, /possible credential/],
    ['entry/README.md', `Moved out of parser lock: https:${'//'}github.com/fb55/entities?sponsor=1`, /unapproved URL/],
    ['contracts/policy/src/fips204-sigver.json', '{}', /changed reviewed verification vectors/],
    [liveReceipt, await original(localReceipt), /live receipts are outside/],
  ];
  for (const [path, content, reason] of cases) {
    if (content === null) await unlink(join(cwd, path));
    else await put(path, content);
    refused(run('stage-combined', commit(), output), reason);
    await assert.rejects(readFile(join(output, 'manifest.json')), { code: 'ENOENT' });
    if (combined.required.has(path)) await put(path, await original(path));
    else await unlink(join(cwd, path));
  }
});

test('submission rejects missing, changed or unclassified inputs before offline receipt verification', async t => {
  const verdict = 'submission/evidence/verdict.json';
  const release = 'submission/evidence/release.json';
  const patch = 'submission/detention.patch';
  const { root, cwd, put, run, commit, original } = await workspace(t, submission.required);
  const output = join(root, 'must not stage submission');
  const ownerCopy = 'Private owner fixture, not for submission';
  for (const path of ['docs/buidl-draft.md', 'docs/submission-checklist.md']) {
    await put(path, `${ownerCopy}\0`);
  }
  const appendNewline = async path => Buffer.concat([await original(path), Buffer.from('\n')]);
  const changed = /changed reviewed submission input/;
  const cases = [
    [verdict, null, /Missing required submission source: submission\/evidence\/verdict\.json/],
    [verdict, await appendNewline(verdict), changed],
    [verdict, await original(localReceipt), changed],
    [release, await appendNewline(release), changed],
    [patch, (await original(patch)).toString('utf8').replace('+MIT License', '+MIT license'), changed],
    ['submission/unreviewed.md', 'Unreviewed submission copy', /Unclassified committed path/],
  ];
  for (const [path, content, reason] of cases) {
    if (content === null) await unlink(join(cwd, path));
    else await put(path, content);
    const revision = commit();
    for (const command of ['stage-submission', 'verify-submission']) {
      const result = run(command, revision, output);
      refused(result, reason);
      assert.ok(result.stderr.includes(path), `${command} did not identify ${path}: ${result.stderr}`);
      assert.ok(!(result.stdout + result.stderr).includes(ownerCopy), command);
    }
    await assert.rejects(readdir(output), { code: 'ENOENT' });
    if (submission.required.has(path)) await put(path, await original(path));
    else await unlink(join(cwd, path));
  }
});
