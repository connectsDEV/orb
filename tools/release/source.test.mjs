import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, unlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('./source.mjs', import.meta.url));
const archiveName = 'bagle-source.zip';
const fixture = 'examples/crew/artifacts/0ff6d7deab3dc399f981c365663155f82467620c115a00b4fb30b3cc09912c63.bin';
const fixtureBytes = await readFile(new URL(`../../${fixture}`, import.meta.url));
const files = [archiveName, `${archiveName}.sha256`, 'manifest.json'];
const run = (cwd, ...args) => spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8', windowsHide: true });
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
  await put('.agents/private.md', 'Not for export\n');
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
