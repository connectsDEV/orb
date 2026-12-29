import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { link, mkdir, mkdtemp, readFile, readdir, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { exampleDigest } from './proof.mjs';

const cli = fileURLToPath(new URL('./cli.mjs', import.meta.url));
const local = fileURLToPath(new URL('./evidence/local.json', import.meta.url));
const exec = promisify(execFile);

async function command(args, options) {
  try {
    return { code: 0, ...await exec(process.execPath, [cli, ...args], { timeout: 10_000, ...options }) };
  } catch (error) {
    if (!Number.isInteger(error.code) || error.killed) throw error;
    return { code: error.code, stdout: error.stdout, stderr: error.stderr };
  }
}

async function workspace(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'bagle-cli-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  return cwd;
}

function success(result) {
  assert.equal(result.code, 0, result.stderr);
  return result.stdout;
}

test('an empty starter destination runs the real kit check and a second init leaves edits alone', async t => {
  const cwd = await workspace(t);
  const sample = join(cwd, 'my council');
  await mkdir(sample);
  success(await command(['init', 'my council'], { cwd }));
  assert.deepEqual((await readdir(sample)).sort(), ['client.mjs', 'council.css', 'game.mjs', 'index.html']);
  assert.match(success(await command(['check', 'my council'], { cwd })), /Guest and replacement policy moves accepted/);
  const file = join(sample, 'game.mjs');
  await writeFile(file, 'author changes');
  const blocked = await command(['init', 'my council'], { cwd });
  assert.equal(blocked.code, 1);
  assert.match(blocked.stderr, /destination must be empty/);
  assert.equal(await readFile(file, 'utf8'), 'author changes');
});

test('check refuses a game that applies a submission twice', async t => {
  const cwd = await workspace(t);
  await writeFile(join(cwd, 'game.mjs'), `
    export const gameId = 'unsafe-game', rules = 'plurality-7-v1', guestSeat = 1;
    export function createGame() {
      const points = [];
      return {
        readSeat: seat => ({ seat, meetingId: '1', revision: 1, choices: ['seat-2'], observations: [] }),
        tryApply(proposal) { points.push(proposal.choiceId); return true; }
      };
    }
  `);
  const result = await command(['check', '.'], { cwd });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /tryApply must reject a duplicate submission/);
});

test('install-skill selects the project root and never replaces the installed skill', async t => {
  const cwd = await workspace(t);
  success(await command(['install-skill', 'codex'], { cwd }));
  success(await command(['install-skill', 'claude'], { cwd }));
  const codex = join(cwd, '.agents', 'skills', 'bagle-game-kit', 'SKILL.md');
  const claude = join(cwd, '.claude', 'skills', 'bagle-game-kit', 'SKILL.md');
  assert.match(await readFile(codex, 'utf8'), /^name: bagle-game-kit$/m);
  assert.deepEqual(await readFile(claude), await readFile(codex));
  await writeFile(codex, 'project changes');
  const refused = await command(['install-skill', 'codex'], { cwd });
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /Bagle skill: already exists/);
  assert.equal(await readFile(codex, 'utf8'), 'project changes');
});

test('init and install-skill do not follow linked destinations', async t => {
  const cwd = await workspace(t);
  const other = join(cwd, 'other');
  await mkdir(other);
  await symlink(other, join(cwd, 'sample'), 'junction');
  await symlink(other, join(cwd, '.agents'), 'junction');
  for (const args of [['init', 'sample'], ['install-skill', 'codex']]) {
    const result = await command(args, { cwd });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /expected a real directory/);
  }
  assert.deepEqual(await readdir(other), []);
});

test('doctor reports missing settings without reading a release file or printing setting values', async () => {
  const env = { BAGLE_RELEASE_CONFIG: 'private-config-marker.json', BAGLE_RPC_URL: 'https://private-rpc-marker.example' };
  const output = success(await command(['doctor'], { env }));
  assert.match(output, /Testnet checkout: disabled; missing BAGLE_CONTRACT_ID, BAGLE_MAX_FEE_STROOPS, BAGLE_EXPIRES_AT/);
  assert.match(output, /Testnet RPC: override present; not contacted/);
  assert.doesNotMatch(output, /private-config-marker|private-rpc-marker/);
});

test('verify checks the genuine local proof with a digest and rejects a different context', async () => {
  const args = ['verify', local, '--sha256', exampleDigest];
  assert.match(success(await command(args)), /Proof valid; ledger inclusion not checked/);
  const wrong = await command([...args, '--context', '0'.repeat(64)]);
  assert.equal(wrong.code, 1);
  assert.match(wrong.stderr, /conflict: Wrong meeting context/);
  const wrongDigest = await command(['verify', local, '--sha256', '0'.repeat(64)]);
  assert.equal(wrongDigest.code, 1);
  assert.match(wrongDigest.stderr, /conflict: Receipt digest mismatch/);
});

test('verify refuses unpinned evidence and credential-bearing RPC endpoints before reading a receipt', async () => {
  const file = 'nonexistent.json';
  const unpinned = await command(['verify', file]);
  assert.equal(unpinned.code, 2);
  assert.match(unpinned.stderr, /independently pinned SHA-256/);
  const unsafe = await command(['verify', file, '--sha256', exampleDigest, '--rpc', 'https://rpc.example/?token=secret-marker']);
  assert.equal(unsafe.code, 2);
  assert.match(unsafe.stderr, /credential-free HTTPS endpoint/);
  assert.doesNotMatch(unsafe.stderr, /secret-marker/);
});

const preview = '<!doctype html><title>Lane</title>';
const server = 'throw new Error("do-not-load-marker");';
const marker = 'private-project-marker';
const scope = { tenantId: 'studio', gameId: 'lane' };
const files = [{ path: 'index.html', visibility: 'public' }, { path: 'server.mjs', visibility: 'server' }];
const descriptor = { protocol: 'bagle/room/v2', scope, entry: 'server.mjs', preview: 'index.html', files, base: null };

async function project(t) {
  const cwd = await workspace(t);
  const dir = join(cwd, 'my game');
  await mkdir(dir);
  await writeFile(join(dir, 'index.html'), preview);
  await writeFile(join(dir, 'server.mjs'), server);
  await writeFile(join(dir, '.env'), marker);
  const run = args => command(args, { cwd });
  return {
    cwd, dir,
    run,
    inspect: () => run(['import', 'my game']),
    plan: (target = 'self') => run(['release-plan', 'my game', '--target', target]),
    save: value => writeFile(join(dir, 'bagle.json'), JSON.stringify(value)),
  };
}

function projectJson(result) {
  assert.equal(result.stderr, '');
  const stdout = success(result);
  assert.doesNotMatch(stdout, /private-project-marker|do-not-load-marker/);
  return JSON.parse(stdout);
}

function projectRefusal(result, pattern, root) {
  assert.equal(result.code, 1, result.stderr);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, pattern);
  assert.doesNotMatch(result.stderr, /private-project-marker|do-not-load-marker|ENOENT|EACCES/);
  assert.ok(!result.stderr.includes(root), 'Do not expose the project root on refusal');
}

test('import proposes a descriptor without reading unrelated secrets, executing code or writing files', async t => {
  const p = await project(t);
  const imported = projectJson(await p.inspect());
  assert.deepEqual(imported, {
    status: 'proposed',
    descriptor: { ...descriptor, scope: null },
    files: files.map((entry, i) => {
      const bytes = Buffer.from([preview, server][i]);
      return { ...entry, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
    }),
  });
  assert.deepEqual((await readdir(p.dir)).sort(), ['.env', 'index.html', 'server.mjs']);
  projectRefusal(await p.plan(), /Review and save bagle\.json before planning\./, p.dir);

  await p.save({ ...imported.descriptor, scope });
  assert.deepEqual(projectJson(await p.inspect()), { ...imported, status: 'inspected', descriptor });

  const usage = success(await p.run(['--help']));
  assert.match(usage, /scope IDs.*save the reviewed descriptor as bagle\.json/);
});

test('unsigned plans retain each exact target and compare only the bytes changed since the reviewed snapshot', async t => {
  const p = await project(t);
  await p.save(descriptor);
  const first = projectJson(await p.plan());
  assert.equal(first.status, 'unsigned');
  assert.deepEqual(first.snapshot.scope, scope);
  assert.deepEqual(first.snapshot.definition, { runtime: 'tenant-vm', entry: 'server.mjs', preview: 'index.html' });
  assert.equal(first.base, null);
  assert.equal(first.rollback, null);
  assert.equal(first.requirements.status, 'isolation_unavailable');
  assert.equal(first.requirements.invocation.isolation, 'per-tenant-vm');
  assert.deepEqual(first.changes, {
    files: first.snapshot.manifest.files.map(after => ({ before: null, after })),
    dependencies: [],
  });
  assert.deepEqual(first.snapshot.manifest.dependencies, []);

  for (const target of ['cloudflare', 'managed']) {
    const plan = projectJson(await p.plan(target));
    assert.equal(plan.snapshot.target, target);
    assert.equal(plan.snapshot.definition.runtime, 'managed-js');
    assert.equal(plan.requirements.invocation.isolation, 'dynamic-worker');
    assert.equal(plan.rollback, null);
    assert.notEqual(plan.snapshot.id, first.snapshot.id);
  }

  const reviewed = { ...descriptor, base: first.snapshot };
  await p.save(reviewed);
  await writeFile(join(p.dir, 'index.html'), preview.replace('Lane', 'Lanes'));
  const next = projectJson(await p.plan());
  assert.notEqual(next.snapshot.id, first.snapshot.id);
  assert.equal(next.base, first.snapshot.id);
  assert.equal(next.rollback, first.snapshot.id);
  const [prior] = first.snapshot.manifest.files;
  const [current] = next.snapshot.manifest.files;
  assert.deepEqual(next.changes, { files: [{ before: prior, after: current }], dependencies: [] });
  assert.equal(current.path, 'index.html');
  assert.equal(current.visibility, 'public');
  assert.equal(current.bytes, prior.bytes + 1);
  assert.notEqual(current.sha256, prior.sha256);
  assert.deepEqual(JSON.parse(await readFile(join(p.dir, 'bagle.json'), 'utf8')), reviewed);

  projectRefusal(await p.plan('managed'), /Invalid release baseline\./, p.dir);
  for (const altered of [
    { ...reviewed, scope: { ...scope, gameId: 'another-game' } },
    { ...reviewed, base: { ...first.snapshot, id: '0'.repeat(64) } },
    { ...reviewed, base: { ...first.snapshot, manifest: { ...first.snapshot.manifest, version: '0'.repeat(64) } } },
  ]) {
    await p.save(altered);
    projectRefusal(await p.plan(), /Invalid release baseline\./, p.dir);
  }
});

test('preview needs a saved compatible descriptor and a separate approval for the reviewed bytes', async t => {
  const p = await project(t);
  const request = () => p.run(['preview', 'my game']);
  projectRefusal(await request(), /Review and save bagle\.json before preview/i, p.dir);
  await p.save({ ...descriptor, protocol: 'bagle/room/v99' });
  projectRefusal(await request(), /Unsupported room protocol; expected bagle\/room\/v2\./, p.dir);
  await p.save({ ...descriptor, files: files.map(file => ({ ...file, visibility: 'public' })) });
  projectRefusal(await request(), /server entry.*public.*html/i, p.dir);
  await p.save(descriptor);
  const denied = await new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [cli, 'preview', p.dir], { timeout: 5000 }, (error, stdout, stderr) => {
      if (error?.killed) reject(error);
      else resolve({ code: error?.code, stdout, stderr });
    });
    child.stdin.end('yes\n');
  });
  assert.equal(denied.code, 1);
  assert.match(denied.stderr, /cancelled/i);
  assert.doesNotMatch(denied.stderr + denied.stdout, /127\.0\.0\.1|private-project-marker|do-not-load-marker/);
  assert.deepEqual(JSON.parse(denied.stdout).files, projectJson(await p.inspect()).files);
});

test('project commands distinguish malformed usage and refuse invalid descriptors without echoing their input', async t => {
  const p = await project(t);
  for (const args of [
    ['import'], ['import', 'my game', marker],
    ['preview'], ['preview', 'my game', '--yes'],
    ['release-plan', 'my game'], ['release-plan', 'my game', '--target', 'preview'],
    ['release-plan', 'my game', '--target', 'self', marker],
    ['mcp', '--project'], ['mcp', '--project', 'my game', marker],
  ]) {
    const result = await p.run(args);
    assert.equal(result.code, 2);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /^Usage: bagle-kit/m);
    assert.doesNotMatch(result.stderr, /private-project-marker/);
  }

  await rm(join(p.dir, 'server.mjs'));
  projectRefusal(await p.inspect(), /server\.mjs.*bagle\.json/i, p.dir);
  const file = join(p.dir, 'bagle.json');
  for (const malformed of [
    `{"protocol":"${marker}",`, '{"scope":null,"scope":null}',
    Buffer.from([0xff]), ' '.repeat(64 * 1024 + 1),
  ]) {
    await writeFile(file, malformed);
    projectRefusal(await p.plan(), /bagle\.json/i, p.dir);
  }
  await p.save({ ...descriptor, password: marker });
  projectRefusal(await p.plan(), /bagle\.json/i, p.dir);
  await p.save({ ...descriptor, protocol: marker });
  projectRefusal(await p.plan(), /Unsupported room protocol; expected bagle\/room\/v2\./, p.dir);
});

test('project planning refuses unsafe files and aggregate quota overflow', async t => {
  const p = await project(t);
  const asset = path => ({ path, visibility: 'public' });
  const withAsset = path => p.save({ ...descriptor, files: [...files, asset(path)] });
  await writeFile(join(p.cwd, 'outside.js'), marker);
  await writeFile(join(p.dir, 'credentials.json'), marker);
  for (const path of ['../outside.js', 'credentials.json', '.env', 'index.html:stream', 'c:outside.js', 'index.html']) {
    await withAsset(path);
    projectRefusal(await p.plan(), /Invalid project file list\./, p.dir);
  }

  const outside = join(p.cwd, 'other');
  await mkdir(outside);
  await writeFile(join(outside, 'private.js'), marker);
  await symlink(outside, join(p.dir, 'linked'), 'junction');
  await withAsset('linked/private.js');
  projectRefusal(await p.plan(), /Invalid project file list\./, p.dir);
  projectRefusal(await p.run(['import', join(p.dir, 'linked')]), /project directory/i, p.dir);

  await link(join(p.cwd, 'outside.js'), join(p.dir, 'hard.js'));
  await withAsset('hard.js');
  projectRefusal(await p.plan(), /Invalid project file list\./, p.dir);

  const big = join(p.dir, 'large.js');
  await writeFile(big, '');
  await withAsset('large.js');
  projectRefusal(await p.plan(), /Invalid project file list\./, p.dir);
  await truncate(big, 8 * 1024 * 1024 - Buffer.byteLength(preview) - Buffer.byteLength(server));
  projectRefusal(await p.plan(), /Invalid project file list\./, p.dir);
});
