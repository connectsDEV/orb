import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, readFile, readdir, rmdir, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { workspace } from './export-fixture.mjs';
import { platform } from './platform-policy.mjs';

const archiveName = 'bagle-source.zip';
const ok = result => assert.equal(result.status, 0, result.stderr);
function rejected(result, message) {
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, message);
}

async function unpack(bytes, directory) {
  await mkdir(directory);
  let offset = 0;
  while (bytes.readUInt32LE(offset) === 0x04034b50) {
    assert.equal(bytes.readUInt16LE(offset + 8), 0); // Stored file.
    const size = bytes.readUInt32LE(offset + 18);
    const name = offset + 30;
    const end = name + bytes.readUInt16LE(offset + 26);
    const path = join(directory, bytes.toString('utf8', name, end));
    offset = end + bytes.readUInt16LE(offset + 28);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, bytes.subarray(offset, offset + size), { flag: 'wx' });
    offset += size;
  }
  assert.equal(bytes.readUInt32LE(offset), 0x02014b50);
}

test('the pinned platform profile stages identical private exports and rejects a changed manifest', async t => {
  const { root, put, original, commit, run } = await workspace(t, platform.required);
  const excluded = ['.agents/private.md', 'artifacts/live-receipt.json', 'submission/evidence/verdict.json',
    'games/ship/game.mjs', 'evidence/operator.json', '.env'];
  for (const path of excluded) await put(path, `${['api', 'key'].join('_')}: 'private fixture'\n`);
  const revision = commit();
  const first = join(root, 'first'), second = join(root, 'second');
  ok(run('stage-platform', revision, first));
  await put('platform/room/client.mjs', 'Uncommitted source must not leak');
  ok(run('stage-platform', revision, second));
  for (const file of [archiveName, `${archiveName}.sha256`, 'manifest.json']) {
    assert.deepEqual(await readFile(join(first, file)), await readFile(join(second, file)));
  }
  const archive = await readFile(join(first, archiveName));
  const manifestPath = join(first, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  assert.equal(manifest.revision, revision);
  assert.equal(manifest.profile, 'platform');
  assert.match(manifest.scope, /LOCAL-ONLY/);
  assert.deepEqual(manifest.evidence, { local: 'kit/evidence/local.json', live: null });
  assert.deepEqual(manifest.packages.find(p => p.root === 'platform/room').exports['./node'], {
    types: './node.d.mts', node: './node.mjs',
  });
  assert.equal(manifest.packages.find(p => p.root === 'platform/rooms').mode, 'source-only');
  const unpacked = join(root, 'unpacked source');
  await unpack(archive, unpacked);
  for (const path of ['platform/room/client.mjs', 'platform/godot/package.json', 'platform/rooms/package-lock.json',
    'kit/LICENSE', 'contracts/verdict/NOTICE']) {
    assert.deepEqual(await readFile(join(unpacked, path)), await original(path));
  }
  for (const path of excluded) await assert.rejects(readFile(join(unpacked, path)), { code: 'ENOENT' });
  ok(run('verify-platform', revision, first));
  manifest.files = manifest.files.slice(1);
  await writeFile(manifestPath, JSON.stringify(manifest));
  rejected(run('verify-platform', revision, first), /manifest\.json: modified/);
});

test('staging refuses missing, unclassified or forbidden committed platform inputs', async t => {
  const { root, cwd, put, original, commit, run } = await workspace(t, platform.required);
  commit();
  const transport = 'platform/rooms/transport.test.mjs';
  const template = 'https://rooms.example/parties/room/${roomName(a)}';
  const source = (await original(transport)).toString();
  assert.ok(source.includes(template));
  const cases = [
    [transport, source.replace(template, `${template}?extra`), /changed reviewed transport fixture/],
    ['platform/room/node.d.mts', null, /Missing required platform source: platform\/room\/node\.d\.mts/],
    ['platform/room/sidecar.mjs', 'export default 1;\n', /Unclassified committed path/],
    ['kit/evidence/verdict.json', '{}', /not admitted to the platform profile/],
    ['platform/room/client.mjs', `${['api', 'key'].join('_')}: 'fixture-for-rejection'`, /possible credential/],
    ['kit/evidence/local.json', '{"changed":true}', /changed reviewed kit artifact/],
  ];
  for (const [path, bytes, error] of cases) {
    if (bytes === null) await unlink(join(cwd, path));
    else await put(path, bytes);
    const output = join(root, 'must not stage');
    rejected(run('stage-platform', commit(), output), error);
    await assert.rejects(readdir(output), { code: 'ENOENT' });
    if (platform.required.has(path)) await put(path, await original(path));
    else await unlink(join(cwd, path));
  }
  const pkg = JSON.parse(await original('platform/room/package.json'));
  pkg.files = pkg.files.filter(path => path !== 'node.d.mts');
  await put('platform/room/package.json', JSON.stringify(pkg));
  rejected(run('stage-platform', commit(), join(root, 'invalid exports')), /entry point is not packed: "\.\/node\.d\.mts"/);
});

test('platform package verification compares the unpack, npm report and tarball to the pinned source', async t => {
  const { root, commit, run } = await workspace(t, platform.required);
  const revision = commit();
  const staged = join(root, 'platform export'), unpacked = join(root, 'unpacked platform');
  const output = join(root, 'pack-output');
  ok(run('stage-platform', revision, staged));
  await unpack(await readFile(join(staged, archiveName)), unpacked);
  await mkdir(output);
  const packageRoot = 'platform/room';
  async function pack() {
    const result = spawnSync('npm pack --json --offline --ignore-scripts --pack-destination ../../../pack-output', {
      cwd: join(unpacked, packageRoot), encoding: 'utf8', shell: true, windowsHide: true,
    });
    ok(result);
    await writeFile(join(output, 'pack.json'), result.stdout);
  }
  const check = (root = packageRoot) => run('verify-platform-pack', revision, staged, unpacked, root, output);
  await pack();
  const verified = check();
  ok(verified);
  assert.match(verified.stdout, /Verified bagle-room-[\d.]+\.tgz: sha256 [a-f0-9]{64}/);
  const reportPath = join(output, 'pack.json');
  const reportBytes = await readFile(reportPath);
  const report = JSON.parse(reportBytes);
  Object.values(report)[0].shasum = '0'.repeat(40);
  await writeFile(reportPath, JSON.stringify(report));
  rejected(check(), /npm pack report digests differ/);
  await writeFile(reportPath, reportBytes);
  rejected(check('platform/rooms'), /not a reviewed platform npm package/);
  const extraDir = join(unpacked, '.agents');
  await mkdir(extraDir);
  rejected(check(), /Unexpected unpacked path/);
  await rmdir(extraDir);
  const target = join(unpacked, packageRoot, 'node.d.mts');
  const bytes = await readFile(target);
  await unlink(target);
  rejected(check(), /Missing unpacked source/);
  const modified = Buffer.from(bytes);
  modified[0] ^= 1;
  await writeFile(target, modified);
  rejected(check(), /Unpacked file differs/);
  await pack();
  await writeFile(target, bytes);
  rejected(check(), /Packed file missing, extra, duplicated, or changed/);
});
