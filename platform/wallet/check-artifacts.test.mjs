import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { linkSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { CIRCUIT_DIGESTS } from './policy.mjs';

const command = fileURLToPath(new URL('./check-artifacts.mjs', import.meta.url));
const windows = process.platform === 'win32';

function refuses(candidate, expected, permissions = []) {
  const result = spawnSync(process.execPath, [...permissions, command, candidate], { encoding: 'utf8', timeout: 4000 });
  if (result.error) throw result.error;
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, expected);
}

function workspace(t) {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'bagle-artifacts-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function stage(directory, except) {
  mkdirSync(join(directory, 'vks'), { recursive: true });
  for (const path of Object.keys(CIRCUIT_DIGESTS)) {
    if (path !== except) writeFileSync(join(directory, path), 'not a circuit');
  }
}

test('artifact CLI refuses prohibited path syntax before candidate filesystem access', () => {
  // The child cannot access the supplied path even if the CLI regresses.
  const permissions = ['--permission', `--allow-fs-read=${dirname(command)}`,
    `--allow-fs-read=${join(dirname(command), '../local-artifacts.mjs')}`];
  for (const candidate of [
    String.raw`\\reserved.invalid\share\circuits`, '//reserved.invalid/share/circuits',
    String.raw`\\?\GLOBALROOT\Device\Null`, String.raw`\\.\NUL`, 'file:///circuits', 'a/../circuits',
    ...(windows ? ['NUL.txt', 'a/COM¹.txt/circuits', 'C:drive-relative', String.raw`\drive-root-relative`] : ['/dev/null', '/proc/self/fd']),
  ]) {
    refuses(candidate, /without UNC, device, or parent components/, permissions);
  }
});

test('artifact CLI refuses redirects used as the root or as an ancestor of the root', (t) => {
  const work = workspace(t);
  const actual = join(work, 'actual');
  mkdirSync(join(actual, 'circuits'), { recursive: true });
  const redirect = join(work, 'redirect');
  symlinkSync(actual, redirect, windows ? 'junction' : 'dir');
  const expected = /Symbolic links and junctions are not allowed/;
  refuses(redirect, expected);
  refuses(join(redirect, 'circuits'), expected);
});

test('artifact CLI checks the complete path layout before reading any bytes', (t) => {
  const work = workspace(t);
  const root = join(work, 'circuits');
  const target = join(work, 'other');
  mkdirSync(root);
  mkdirSync(target);
  // If the CLI hashes the first file before checking the VK directory, it reports a digest error instead.
  for (const path of Object.keys(CIRCUIT_DIGESTS)) {
    if (!path.startsWith('vks/')) writeFileSync(join(root, path), 'not a circuit');
  }
  symlinkSync(target, join(root, 'vks'), windows ? 'junction' : 'dir');
  refuses(root, /Symbolic links and junctions are not allowed/);
});

test('artifact CLI refuses an individual linked artifact even if its target stays in the root', (t) => {
  const root = workspace(t);
  const linked = 'vks/clawback.vk.bin';
  stage(root, linked);
  try {
    symlinkSync(join(root, 'vks', 'register.vk.bin'), join(root, linked), 'file');
  } catch (error) {
    if (windows && error.code === 'EPERM') {
      t.skip('The Windows account cannot create file symlinks; directory junction controls still run.');
      return;
    }
    throw error;
  }
  refuses(root, /Symbolic links and junctions are not allowed/);
});

test('artifact CLI refuses a hard-linked file before hashing earlier artifacts', (t) => {
  const root = workspace(t);
  const linked = 'vks/clawback.vk.bin';
  stage(root, linked);
  linkSync(join(root, 'vks', 'register.vk.bin'), join(root, linked));
  refuses(root, /Hard-linked artifact files are not allowed/);
});

test('ordinary local staging still requires the exact circuit digests', (t) => {
  const root = workspace(t);
  stage(root);
  refuses(root, /register\.json: SHA-256 mismatch/);
});
