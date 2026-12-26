import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, open, readFile, readdir, rmdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { review, select, sha256, upstream } from './policy.mjs';
import { zip } from './zip.mjs';

const usage = `Private source rehearsal (Node 26, Git, from the source checkout):
  node tools/release/source.mjs stage <revision> <new-output-directory>
  node tools/release/source.mjs verify <revision> <output-directory>
Use the printed full commit ID to verify. Only committed blobs are used; local edits and
file timestamps are not inputs. Use a private output location outside the checkout.
Creates bagle-source.zip, bagle-source.zip.sha256 and manifest.json.
No publication, release or licensing approval, build verification, or live evidence.`;
const scope = 'private source-only rehearsal; not a release, rights approval, build result, or live evidence';
const archiveName = 'bagle-source.zip';
const maxBuffer = 32 * 1024 * 1024;
const oid = '(?:[a-f0-9]{40}|[a-f0-9]{64})';
const treeEntry = new RegExp(`^([0-7]{6}) ([a-z]+) (${oid})\\t([\\s\\S]+)$`, 'u');
const blobHeader = new RegExp(`^(${oid}) blob ([0-9]+)$`, 'u');
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/iu.test(key)));
Object.assign(gitEnv, { GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1' });

function git(args, input) {
  const result = spawnSync('git', ['--no-replace-objects', '--no-lazy-fetch', ...args], {
    env: gitEnv, input, maxBuffer, windowsHide: true,
  });
  if (result.status !== 0) throw new Error(`git ${args[0]} failed${result.error ? ` (${result.error.code ?? 'I/O error'})` : ''}`);
  return result.stdout;
}

function readRevision(ref) {
  const revision = git(['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]).toString('ascii').trim();
  if (!new RegExp(`^${oid}$`, 'u').test(revision)) throw new Error('Revision did not resolve to a commit');
  const paths = new Set();
  const selected = [];
  const listing = decoder.decode(git(['ls-tree', '-rz', '--full-tree', revision])).split('\0');
  if (listing.pop() !== '') throw new Error('Malformed committed tree');
  for (const line of listing) {
    const match = treeEntry.exec(line);
    if (!match) throw new Error('Malformed committed tree entry');
    const [, mode, type, object, path] = match;
    if (type !== 'blob' || !['100644', '100755'].includes(mode)) {
      throw new Error(`Not a committed regular file: ${JSON.stringify(path)}`);
    }
    if (path.split('/').some(part => !part || part === '.' || part === '..' || /[\\:\u0000-\u001f]/u.test(part))) {
      throw new Error('Unsafe committed path');
    }
    const key = path.toLowerCase();
    if (paths.has(key)) throw new Error(`Duplicate committed path: ${JSON.stringify(path)}`);
    paths.add(key);
    if (select(path)) selected.push({ path, executable: mode === '100755', object });
  }
  if (selected.length === 0) throw new Error('Revision has no allowlisted source');
  const hasShip = selected.some(({ path }) => path.startsWith('games/ship/'));
  if (hasShip && ![upstream.notice, ...upstream.files].every(path => selected.some(entry => entry.path === path))) {
    throw new Error('Ship source requires its adapted rules and upstream MIT notice');
  }
  selected.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const blobs = git(['cat-file', '--batch'], selected.map(entry => `${entry.object}\n`).join(''));
  let position = 0;
  for (const entry of selected) {
    const end = blobs.indexOf(10, position);
    const header = end < 0 ? null : blobHeader.exec(blobs.toString('ascii', position, end));
    if (header?.[1] !== entry.object) throw new Error(`${entry.path}: missing committed blob`);
    const size = Number(header[2]);
    position = end + 1 + size;
    if (!Number.isSafeInteger(size) || position >= blobs.length || blobs[position++] !== 10) {
      throw new Error(`${entry.path}: invalid committed blob length`);
    }
    const bytes = blobs.subarray(end + 1, position - 1);
    const hash = createHash(revision.length === 40 ? 'sha1' : 'sha256');
    if (hash.update(`blob ${size}\0`).update(bytes).digest('hex') !== entry.object) {
      throw new Error(`${entry.path}: committed blob changed`);
    }
    const digest = sha256(bytes);
    review(entry.path, bytes, digest);
    Object.assign(entry, { bytes, digest });
  }
  if (position !== blobs.length) throw new Error('Unexpected committed blob data');
  return { revision, selected, hasShip };
}

function prepare({ revision, selected, hasShip }) {
  const archive = zip(selected);
  const digest = sha256(archive);
  const manifest = {
    format: 'bagle-source-rehearsal/v1', scope, revision, archive: { name: archiveName, sha256: digest },
    adaptedUpstream: hasShip ? [upstream] : [],
    files: selected.map(({ path, object, executable, bytes, digest }) => ({
      path, blob: object, mode: executable ? '100755' : '100644', size: bytes.length, sha256: digest,
    })),
  };
  return new Map([
    [archiveName, archive],
    [`${archiveName}.sha256`, Buffer.from(`${digest}  ${archiveName}\n`)],
    ['manifest.json', Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`)],
  ]);
}

async function stage(directory, files) {
  await mkdir(directory, { mode: 0o700 });
  const created = [];
  try {
    for (const [name, bytes] of files) {
      const path = join(directory, name);
      const handle = await open(path, 'wx', 0o600);
      created.push(path);
      try { await handle.writeFile(bytes); }
      finally { await handle.close(); }
    }
  } catch (error) {
    await Promise.allSettled(created.map(path => unlink(path)));
    await rmdir(directory).catch(() => {});
    throw error;
  }
}

async function verify(directory, files) {
  if (!(await lstat(directory)).isDirectory()) throw new Error('Output must be a real directory');
  const actual = await readdir(directory);
  if (actual.length !== files.size || actual.some(name => !files.has(name))) {
    throw new Error('Missing or unexpected rehearsal outputs');
  }
  for (const [name, expected] of files) {
    const path = join(directory, name);
    const stat = await lstat(path);
    if (!stat.isFile() || stat.size !== expected.length || !(await readFile(path)).equals(expected)) {
      throw new Error(`${name}: modified or not a regular file`);
    }
  }
}

const args = process.argv.slice(2);
if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
  console.log(usage);
} else if (args.length !== 3 || !['stage', 'verify'].includes(args[0]) || !args[1] || !args[2]) {
  console.error(usage);
  process.exitCode = 2;
} else {
  const [command, ref, directory] = args;
  try {
    const source = readRevision(ref);
    const files = prepare(source);
    await (command === 'stage' ? stage(directory, files) : verify(directory, files));
    console.log(`${command === 'stage' ? 'Staged' : 'Verified'} ${source.revision}: ${scope}.`);
  } catch (error) {
    console.error(`Source rehearsal failed: ${error.message}`);
    process.exitCode = 1;
  }
}
