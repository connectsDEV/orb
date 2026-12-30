import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, unlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { kitPaths, kitPins, kitToolPaths, localReceipt } from './kit-policy.mjs';

const cli = fileURLToPath(new URL('./source.mjs', import.meta.url));
const archiveName = 'bagle-source.zip';
const fixture = 'examples/crew/artifacts/0ff6d7deab3dc399f981c365663155f82467620c115a00b4fb30b3cc09912c63.bin';
const fixtureBytes = await readFile(new URL(`../../${fixture}`, import.meta.url));
const files = [archiveName, `${archiveName}.sha256`, 'manifest.json'];
const invoke = (cwd, script, args) =>
  spawnSync(process.execPath, [script, ...args], { cwd, encoding: 'utf8', windowsHide: true });
const run = (cwd, ...args) => invoke(cwd, cli, args);
const expectOk = result => assert.equal(result.status, 0, result.stderr);
const expectFailure = (result, message) => {
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, message);
};

async function workspace(t) {
  const root = await mkdtemp(join(tmpdir(), 'bagle source '));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, 'checkout');
  await mkdir(cwd);
  const git = (...args) => {
    const result = spawnSync('git', ['-c', 'core.autocrlf=false', '-c', 'user.name=Rehearsal',
      '-c', 'user.email=rehearsal@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
      cwd, encoding: 'utf8', windowsHide: true,
    });
    expectOk(result);
    return result.stdout.trim();
  };
  git('init', '-q');
  const put = async (path, bytes) => {
    const full = join(cwd, path);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, bytes);
  };
  const commit = () => (git('add', '--all'), git('commit', '-qm', 'local fixture'), git('rev-parse', 'HEAD'));
  return { root, cwd, put, commit, git };
}

async function kitWorkspace(t) {
  const work = await workspace(t);
  const { cwd, put } = work;
  const readSource = path => readFile(new URL(`../../${path}`, import.meta.url));
  for (const path of kitPaths) {
    await put(path, kitPins.has(path) || kitToolPaths.includes(path)
      ? await readSource(path) : `Private rehearsal test input: ${path}\n`);
  }
  const runKit = (...args) => invoke(cwd, join(cwd, 'tools/release/source.mjs'), args);
  return { ...work, readSource, runKit };
}

// Independently consume the ZIP directory and extract its stored files.
async function unpack(bytes, directory) {
  const end = bytes.length - 22;
  assert.equal(bytes.readUInt32LE(end), 0x06054b50);
  const count = bytes.readUInt16LE(end + 10);
  let index = bytes.readUInt32LE(end + 16);
  await mkdir(directory);
  for (let i = 0; i < count; ++i) {
    assert.equal(bytes.readUInt32LE(index), 0x02014b50);
    assert.equal(bytes.readUInt16LE(index + 10), 0);
    const size = bytes.readUInt32LE(index + 24);
    const nameLength = bytes.readUInt16LE(index + 28);
    const path = bytes.toString('utf8', index + 46, index + 46 + nameLength);
    const offset = bytes.readUInt32LE(index + 42);
    assert.equal(bytes.readUInt32LE(offset), 0x04034b50);
    assert.equal(bytes.toString('utf8', offset + 30, offset + 30 + nameLength), path);
    const data = offset + 30 + nameLength + bytes.readUInt16LE(offset + 28);
    const output = join(directory, path);
    await mkdir(dirname(output), { recursive: true });
    await writeFile(output, bytes.subarray(data, data + size), { flag: 'wx' });
    index += 46 + nameLength + bytes.readUInt16LE(index + 30) + bytes.readUInt16LE(index + 32);
  }
  assert.equal(index, end);
}

test('named revisions pack byte-identically despite dirty files and changed mtimes, and unpack only source', async t => {
  const { root, cwd, put, commit, git } = await workspace(t);
  await put('README.md', 'Committed rehearsal notes\n');
  await put(fixture, fixtureBytes);
  await put('AGENTS.md', 'Private contributor index, not for export\n');
  await put('.agents/private.md', 'Not for export\n');
  await put('docs/room-v2.md', 'Platform contract, not part of the Ship archive\n');
  await put('docs/beacon-v2.json', '{"fixture":"platform-only"}\n');
  await put('platform/identity/store.mjs', 'Private platform source, not part of Ship\n');
  for (const name of ['policy', 'fleet', 'market', 'metering-host']) {
    await put(`contracts/${name}/Cargo.toml`, 'Private platform contract, not part of Ship\n');
  }
  await put('artifacts/live.json', '{"capture":"not for export"}\n');
  const revision = commit();
  git('tag', 'pinned');
  const one = join(root, 'output one'), two = join(root, 'output two');
  expectOk(run(cwd, 'stage', 'pinned', one));
  await utimes(join(cwd, fixture), new Date('2010-01-01'), new Date('2025-01-01'));
  await put('README.md', 'Dirty working copy\n');
  await put('untracked.md', 'Must not be read\n');
  expectOk(run(cwd, 'stage', revision, two));
  assert.deepEqual((await readdir(one)).sort(), [...files].sort());
  for (const name of files) assert.deepEqual(await readFile(join(one, name)), await readFile(join(two, name)));
  const archive = await readFile(join(one, archiveName));
  const digest = createHash('sha256').update(archive).digest('hex');
  assert.equal(await readFile(join(one, `${archiveName}.sha256`), 'utf8'), `${digest}  ${archiveName}\n`);
  const manifest = JSON.parse(await readFile(join(one, 'manifest.json'), 'utf8'));
  assert.equal(manifest.revision, revision);
  assert.deepEqual(manifest.files.map(({ path }) => path), ['README.md', fixture]);
  const unpacked = join(root, 'clean unpack');
  await unpack(archive, unpacked);
  assert.deepEqual((await readdir(unpacked)).sort(), ['README.md', 'examples']);
  assert.equal(await readFile(join(unpacked, 'README.md'), 'utf8'), 'Committed rehearsal notes\n');
  assert.deepEqual(await readFile(join(unpacked, fixture)), fixtureBytes);
  expectOk(run(cwd, 'verify', revision, one));
  await writeFile(join(one, 'extra'), 'injected');
  expectFailure(run(cwd, 'verify', revision, one), /unexpected/);
  await unlink(join(one, 'extra'));
  archive[archive.indexOf('Committed rehearsal notes')] = 0;
  await writeFile(join(one, archiveName), archive);
  // Even replacing the detached checksum doesn't make an altered ZIP valid.
  await writeFile(join(one, `${archiveName}.sha256`), `${createHash('sha256').update(archive).digest('hex')}  ${archiveName}\n`);
  expectFailure(run(cwd, 'verify', revision, one), /modified/);
});

test('rehearsal refuses unknown committed files, private content and replacement evidence', async t => {
  const cases = [
    ['src/Bagle.Cli/Unknown.cs', '// unreviewed', /Unclassified/],
    ['docs/unreviewed.json', '{}', /Unclassified/],
    ['README.md', `private endpoint: https:${'//'}judges.corp.invalidt/session`, /unapproved URL/],
    ['README.md', `${['api', 'key'].join('_')}: 'not-a-public-fixture'`, /credential/],
    ['examples/runtime/dmr.agent.yaml', `${['api', 'key'].join('_')}: local-only-value`, /credential/],
    ['games/ship/upstream/LICENSE', '', /changed reviewed rules/],
    ['games/ship/upstream/rules.mjs', 'export const modified = true;', /changed reviewed rules/],
    ['README.md', `embedded archive: ${Buffer.from([80, 75, 3, 4, ...Array(16).fill(0)]).toString('base64')}`, /embedded binary/],
    ['evidence/synthetic.json', '{"kind":"synthetic","records":["not the reviewed sample"]}', /changed reviewed synthetic/],
  ];
  for (const [path, content, message] of cases) {
    const { root, cwd, put, commit } = await workspace(t);
    if (path.startsWith('games/ship/upstream/')) {
      for (const file of ['LICENSE', 'rules.mjs']) {
        const input = `games/ship/upstream/${file}`;
        if (path !== input) await put(input, await readFile(new URL(`../../${input}`, import.meta.url)));
      }
    }
    await put(path, content);
    const out = join(root, 'must not appear');
    expectFailure(run(cwd, 'stage', commit(), out), message);
    await assert.rejects(readdir(out), { code: 'ENOENT' });
  }
});

test('a committed symlink cannot substitute for source on Windows or Unix', async t => {
  const { root, cwd, put, git } = await workspace(t);
  await put('README.md', 'outside-file');
  const object = git('hash-object', '-w', 'README.md');
  git('update-index', '--add', '--cacheinfo', `120000,${object},README.md`);
  git('commit', '-qm', 'symlink fixture');
  expectFailure(run(cwd, 'stage', 'HEAD', join(root, 'no output')), /Not a committed regular file/);
});

test('kit stages only its allowlist, explicitly labels local evidence, and verifies the same bytes', async t => {
  const { root, put, commit, readSource, runKit } = await kitWorkspace(t);
  await put('README.md', 'Unapproved internal link: https:\u002f\u002fprivate.corp.invalidt/');
  await put('games/ship/server.mjs', 'Unrelated Ship source with its own policy');
  await put('examples/operator-notes.json', 'An unrelated unclassified committed file');
  const revision = commit();
  const one = join(root, 'kit one'), two = join(root, 'kit two');
  const staged = runKit('stage-kit', revision, one);
  expectOk(staged);
  assert.match(staged.stdout, /LOCAL-ONLY.*no live Stellar receipt/);
  expectOk(runKit('stage-kit', revision, two));
  for (const name of files) assert.deepEqual(await readFile(join(one, name)), await readFile(join(two, name)));
  const verified = runKit('verify-kit', revision, one);
  expectOk(verified);
  assert.match(verified.stdout, /Verified.*LOCAL-ONLY/);
  const manifest = JSON.parse(await readFile(join(one, 'manifest.json'), 'utf8'));
  assert.deepEqual(manifest.evidence, { local: localReceipt, live: null });
  const unpacked = join(root, 'kit unpacked');
  await unpack(await readFile(join(one, archiveName)), unpacked);
  assert.deepEqual(await readFile(join(unpacked, localReceipt)), await readSource(localReceipt));
  for (const path of ['README.md', 'games/ship/server.mjs', 'examples/operator-notes.json', 'kit/evidence/verdict.json']) {
    await assert.rejects(readFile(join(unpacked, path)), { code: 'ENOENT' });
  }
});

test('both kit commands reject dirty exporter code and an exporter from a different revision', async t => {
  const { root, put, commit, git, readSource, runKit } = await kitWorkspace(t);
  const revision = commit();
  const output = join(root, 'kit export');
  expectOk(runKit('stage-kit', revision, output));
  for (const path of kitToolPaths) {
    const bytes = await readSource(path);
    await put(path, Buffer.concat([bytes, Buffer.from('\n// changed exporter\n')]));
    expectFailure(runKit('stage-kit', revision, join(root, 'dirty output')), /exporter differs/);
    expectFailure(runKit('verify-kit', revision, output), /exporter differs/);
    await put(path, bytes);
  }
  const policy = 'tools/release/policy.mjs';
  const bytes = await readSource(policy);
  const changed = Buffer.concat([bytes, Buffer.from('\n// different revision\n')]);
  await put(policy, changed);
  git('add', policy);
  await put(policy, bytes);
  expectFailure(runKit('verify-kit', revision, output), /Staged exporter differs/);
  await put(policy, changed);
  commit();
  expectFailure(runKit('verify-kit', revision, output), /exporter differs/);
});

test('private npm pack check binds tar membership and bytes to the verified unpack', async t => {
  const { root, put, commit, runKit } = await kitWorkspace(t);
  await put('kit/package.json', JSON.stringify({
    name: '@bagle/game-kit', version: '0.0.1', private: true, files: ['client.mjs', 'README.md', 'LICENSE', 'skills/bagle-game-kit/SKILL.md'],
  }));
  const revision = commit();
  const staged = join(root, 'staged source');
  const unpacked = join(root, 'unpacked source');
  const packages = join(root, 'package-output');
  expectOk(runKit('stage-kit', revision, staged));
  await unpack(await readFile(join(staged, archiveName)), unpacked);
  await mkdir(packages);
  const pack = async () => {
    const result = spawnSync('npm pack --json --offline --ignore-scripts --pack-destination ../../package-output', {
      cwd: join(unpacked, 'kit'), encoding: 'utf8', shell: true, windowsHide: true,
    });
    expectOk(result);
    await writeFile(join(packages, 'pack.json'), result.stdout);
  };
  const check = () => runKit('verify-kit-pack', revision, staged, unpacked, packages);
  await pack();
  const verified = check();
  expectOk(verified);
  assert.match(verified.stdout, /sha256 [a-f0-9]{64}; inventory and contents match/);
  for (const directory of [join(unpacked, '.agents'), join(unpacked, 'kit', '.claude')]) {
    const unexpected = join(directory, 'skills', 'sidecar');
    await mkdir(unexpected, { recursive: true });
    await writeFile(join(unexpected, 'SKILL.md'), 'Not part of the packed Kit');
    expectFailure(check(), /Unexpected project skill root/);
    await rm(directory, { recursive: true });
  }
  const extra = join(unpacked, 'kit', 'skills', 'unexpected');
  await mkdir(extra);
  await writeFile(join(extra, 'SKILL.md'), 'Not in the frozen setup');
  expectFailure(check(), /Unexpected Kit skill directory/);
  await rm(extra, { recursive: true });
  const hidden = join(unpacked, 'kit', 'skills', 'bagle-game-kit', 'extra.md');
  await writeFile(hidden, 'Not in the frozen setup');
  expectFailure(check(), /Unexpected Kit skill contents/);
  await unlink(hidden);
  const client = join(unpacked, 'kit', 'client.mjs');
  const original = await readFile(client);
  const modified = Buffer.from(original);
  modified[0] ^= 1;
  await writeFile(client, modified);
  expectFailure(check(), /Unpacked file differs/);
  await pack();
  await writeFile(client, original);
  expectFailure(check(), /Packed file missing, extra, duplicated, or changed/);
});

test('pinning local proof bytes cannot enroll them as a live verdict, and an enrolled receipt must be present', async t => {
  const { root, put, commit, readSource, runKit } = await kitWorkspace(t);
  const path = 'tools/release/kit-policy.mjs';
  const policy = (await readSource(path)).toString('utf8').replace('reviewedLiveReceiptDigest = undefined',
    `reviewedLiveReceiptDigest = '${kitPins.get(localReceipt)}'`);
  await put(path, policy);
  const missing = commit();
  expectFailure(runKit('stage-kit', missing, join(root, 'missing verdict output')), /Missing required kit source: kit\/evidence\/verdict\.json/);
  await put('kit/evidence/verdict.json', await readSource(localReceipt));
  expectFailure(runKit('stage-kit', commit(), join(root, 'false verdict output')), /local proof cannot be exported as a live verdict/);
});

test('kit rejects unreviewed or changed receipts, missing source, credentials, and unknown paths', async t => {
  const { root, cwd, put, commit, readSource, runKit } = await kitWorkspace(t);
  commit();
  const cases = [
    [localReceipt, '{}\n', /changed reviewed kit artifact/],
    [localReceipt, null, /Missing required kit source: kit\/evidence\/local\.json/],
    ['kit/evidence/verdict.json', await readSource(localReceipt), /no independently reviewed live receipt/],
    ['kit/evidence/unreviewed.json', '{}\n', /Unclassified committed path/],
    ['kit/LICENSE', null, /Missing required kit source: kit\/LICENSE/],
    ['examples/detention/school/moves.js', null, /Missing required kit source: examples\/detention\/school\/moves\.js/],
    ['examples/detention/school/new-game.js', 'Unreviewed source\n', /Unclassified committed path/],
    ['kit/README.md', `unapproved endpoint: https:${'//'}private.corp.invalidt/`, /unapproved URL/],
    ['kit/README.md', `${['api', 'key'].join('_')}: 'not-a-public-fixture'`, /possible credential/],
  ];
  for (const [path, content, message] of cases) {
    const previous = kitPaths.has(path) ? await readFile(join(cwd, path)) : undefined;
    if (content === null) await unlink(join(cwd, path));
    else await put(path, content);
    const output = join(root, 'must not stage kit');
    expectFailure(runKit('stage-kit', commit(), output), message);
    await assert.rejects(readdir(output), { code: 'ENOENT' });
    if (previous) await put(path, previous);
    else await unlink(join(cwd, path));
  }
});
