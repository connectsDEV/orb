import assert from 'node:assert/strict';
import { readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { combined } from './combined-policy.mjs';
import { workspace } from './export-fixture.mjs';
import { liveReceipt, localReceipt } from './kit-policy.mjs';

const ok = result => assert.equal(result.status, 0, result.stderr);
const refused = (result, reason) => {
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, reason);
};

test('combined archive is reproducible and local-only, with the runnable entry rather than the Ship project', async t => {
  const { root, put, run, commit, original } = await workspace(t, combined.required);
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
  // The Room guide ships both installers. Their packed modules must work
  // without reaching back into the private checkout.
  for (const path of ['platform/install-web.mjs', 'platform/bindings/install.mjs', 'platform/web/host.mjs',
    'platform/bindings/phaser/demo.mjs', 'platform/bindings/react/demo.mjs', 'platform/bindings/three/demo.mjs']) {
    assert.ok(paths.includes(path), path);
  }
  for (const name of ['room', 'lobby', 'practice', 'bindings/react', 'bindings/phaser', 'bindings/three']) {
    const dir = `platform/${name}/`;
    const pkg = JSON.parse(await original(`${dir}package.json`));
    for (const file of pkg.files) {
      const path = dir + file;
      assert.ok(file.endsWith('/') ? paths.some(item => item.startsWith(path)) : paths.includes(path), path);
    }
  }
  for (const path of [...excluded, liveReceipt]) assert.ok(!paths.includes(path), path);
  refused(run('verify-kit', revision, one), /modified/);
  await writeFile(join(one, 'bagle-source.zip.sha256'), 'wrong digest');
  refused(run('verify-combined', revision, one), /modified/);
});

test('combined refuses missing or unreviewed entry source, credentials and live evidence', async t => {
  const { root, cwd, put, run, commit, original } = await workspace(t, combined.required);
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
