import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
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
