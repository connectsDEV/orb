import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, open, readFile, readdir, realpath, rmdir, unlink } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyKitPack } from './kit-pack.mjs';
import { kitPathspecs, kitPaths, kitToolPaths, liveReceipt, localReceipt } from './kit-policy.mjs';
import { review, select, sha256, upstream } from './policy.mjs';
import { zip } from './zip.mjs';

const usage = `Private source rehearsal (Node 26, Git, from the source checkout):
  node tools/release/source.mjs stage <revision> <new-output-directory>
  node tools/release/source.mjs verify <revision> <output-directory>
  node tools/release/source.mjs stage-kit <revision> <new-output-directory>
  node tools/release/source.mjs verify-kit <revision> <output-directory>
  node tools/release/source.mjs stage-combined <revision> <new-output-directory>
  node tools/release/source.mjs verify-combined <revision> <output-directory>
  node tools/release/source.mjs stage-submission <revision> <new-output-directory>
  node tools/release/source.mjs verify-submission <revision> <output-directory>
  node tools/release/source.mjs verify-kit-pack <revision> <output-directory> <unpacked-directory> <private-pack-directory>
  node tools/release/source.mjs stage-platform <revision> <new-output-directory>
  node tools/release/source.mjs verify-platform <revision> <output-directory>
  node tools/release/source.mjs verify-platform-pack <revision> <output-directory> <unpacked-directory> <package-root> <private-pack-directory>
The private pack directory must contain exactly the tarball and its npm pack --json
output (pack.json). Pack from the verified unpack with --offline and --ignore-scripts.
Use the printed full commit ID to verify. Only committed blobs are archived. The named
profiles require the checkout's exporter, policies, and ZIP code to match the revision.
The combined and platform profiles never include live receipts. The platform pack
check requires the complete clean unpack and a package root listed as "pack-check"
in the manifest. See tools/release/PLATFORM.md for the private workflow.
Submission requires locked Kit dependencies for the offline proof and signed receipt check.
Use a private output location outside the checkout.
Creates bagle-source.zip, bagle-source.zip.sha256 and manifest.json.
No publication, release or licensing approval, build verification, or ledger checks.`;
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
  const result = spawnSync('git', ['--no-replace-objects', '--no-lazy-fetch', '--literal-pathspecs', ...args], {
    env: gitEnv, input, maxBuffer, windowsHide: true,
  });
  if (result.status !== 0) throw new Error(`git ${args[0]} failed${result.error ? ` (${result.error.code ?? 'I/O error'})` : ''}`);
  return result.stdout;
}

function readRevision(ref, profile) {
  const revision = git(['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]).toString('ascii').trim();
  if (!new RegExp(`^${oid}$`, 'u').test(revision)) throw new Error('Revision did not resolve to a commit');
  const paths = new Set();
  const selected = [];
  const listing = decoder.decode(git(['ls-tree', '-rz', '--full-tree', revision,
    ...(profile ? ['--', ...profile.pathspecs] : [])])).split('\0');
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
    if (profile ? profile.select(path) : select(path, false)) {
      selected.push({ path, executable: mode === '100755', object });
    }
  }
  if (profile) {
    const present = new Set(selected.map(({ path }) => path));
    const missing = [...profile.required].filter(path => !present.has(path));
    if (missing.length) throw new Error(`Missing required ${profile.name} source: ${missing.join(', ')}`);
  }
  if (selected.length === 0) throw new Error('Revision has no allowlisted source');
  const hasShip = !profile && selected.some(({ path }) => path.startsWith('games/ship/'));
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
    if (profile) profile.inspect(entry.path, bytes, digest);
    else review(entry.path, bytes, digest, false);
    Object.assign(entry, { bytes, digest });
  }
  if (position !== blobs.length) throw new Error('Unexpected committed blob data');
  const packages = profile?.checkSource?.(selected);
  return { revision, selected, hasShip, packages };
}

async function checkExporter({ revision, selected }, profile, live) {
  const root = decoder.decode(git(['rev-parse', '--path-format=absolute', '--show-toplevel'])).replace(/\r?\n$/u, '');
  const invoked = fileURLToPath(import.meta.url);
  const expected = join(root, 'tools/release/source.mjs');
  if (relative(await realpath(expected), invoked)) throw new Error(`Run the ${profile.name} exporter from the named source checkout`);
  const checked = live ? [...profile.tools, 'kit/package.json', 'kit/package-lock.json',
    'kit/receipt.mjs', 'kit/ledger.mjs', 'kit/proof.mjs', 'kit/verify.mjs',
    'kit/parameters/plurality-7-v1/manifest.json', 'kit/parameters/plurality-7-v1/verification_key.json',
    'kit/parameters/plurality-7-v1/vk-contract.json'] : profile.tools;
  for (const path of checked) {
    const { bytes } = selected.find(entry => entry.path === path);
    const file = join(root, path);
    if (!(await lstat(file)).isFile() || !(await readFile(file)).equals(bytes)) {
      throw new Error(`${path}: exporter differs from named revision`);
    }
  }
  if (git(['diff-index', '--cached', '--name-only', '-z', revision, '--', ...checked]).length) {
    throw new Error('Staged exporter differs from named revision');
  }
}

async function checkLiveReceipt({ bytes, digest }, profile, selected) {
  const receipt = JSON.parse(decoder.decode(bytes));
  if (receipt?.networkPassphrase === 'local' || receipt?.contractId === 'local') {
    throw new Error('A local proof cannot be exported as a live verdict');
  }
  const { verifyReceipt } = await import('../../kit/receipt.mjs');
  const pins = profile.release
    ? JSON.parse(decoder.decode(selected.find(entry => entry.path === profile.release).bytes))
    : undefined;
  await verifyReceipt(bytes, { digest, context: profile.context, pins });
}

function prepare({ revision, selected, hasShip, packages }, scope, profile, live) {
  if (profile?.destination) {
    const outputs = new Set();
    selected = selected.flatMap(entry => {
      const path = profile.destination(entry.path);
      if (path === null) return [];
      if (outputs.has(path.toLowerCase())) throw new Error(`Duplicate export path: ${path}`);
      outputs.add(path.toLowerCase());
      return path === entry.path ? entry : [{ ...entry, path, source: entry.path }];
    }).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  }
  const archive = zip(selected);
  const digest = sha256(archive);
  const manifest = {
    format: 'bagle-source-rehearsal/v1', scope, revision, archive: { name: archiveName, sha256: digest },
    adaptedUpstream: hasShip ? [upstream] : [],
    ...(profile ? { profile: profile.name, evidence: { local: localReceipt,
      live: live ? (profile.destination ? profile.destination(live.path) : live.path) : null,
      ...(profile.release ? { release: profile.destination(profile.release), context: profile.context } : {}) } } : {}),
    ...(packages ? { packages: packages.map(({ record }) => record) } : {}),
    files: selected.map(({ path, source, object, executable, bytes, digest }) => ({
      path, source, blob: object, mode: executable ? '100755' : '100644', size: bytes.length, sha256: digest,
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

const kitProfile = {
  name: 'kit', pathspecs: kitPathspecs, required: kitPaths, tools: kitToolPaths,
  select: path => select(path, true),
  inspect: (path, bytes, digest) => review(path, bytes, digest, true),
};

const args = process.argv.slice(2);
const [command, ref, directory, unpackedDirectory, packArg, platformPackDirectory] = args;
const checkingKitPack = command === 'verify-kit-pack';
const checkingPlatformPack = command === 'verify-platform-pack';
if (args.length === 1 && ['--help', '-h'].includes(command)) {
  console.log(usage);
} else if ((checkingKitPack ? args.length !== 5 : checkingPlatformPack ? args.length !== 6
  : args.length !== 3 || !['stage', 'verify', 'stage-kit', 'verify-kit', 'stage-combined', 'verify-combined',
    'stage-submission', 'verify-submission', 'stage-platform', 'verify-platform'].includes(command)) || args.some(arg => !arg)) {
  console.error(usage);
  process.exitCode = 2;
} else {
  try {
    const profile = checkingKitPack || command.endsWith('-kit') ? kitProfile
      : command.endsWith('-combined') ? (await import('./combined-policy.mjs')).combined
      : command.endsWith('-submission') ? (await import('./combined-policy.mjs')).submission
      : checkingPlatformPack || command.endsWith('-platform') ? (await import('./platform-policy.mjs')).platform : undefined;
    const source = readRevision(ref, profile);
    const receiptPath = profile === kitProfile ? liveReceipt : profile?.receipt;
    const live = receiptPath && source.selected.find(({ path }) => path === receiptPath);
    if (profile) await checkExporter(source, profile, live);
    if (live) await checkLiveReceipt(live, profile, source.selected);
    const description = !profile ? scope : (live
      ? `private ${profile.name} source rehearsal; pinned live receipt included; ledger not checked here`
      : `LOCAL-ONLY private ${profile.name} source rehearsal; local proof only, no live Stellar receipt`)
      + '; not a release, rights approval, or build result';
    const files = prepare(source, description, profile, live);
    const writing = command.startsWith('stage');
    await (writing ? stage(directory, files) : verify(directory, files));
    if (checkingKitPack || checkingPlatformPack) {
      const { filename, sha256: digest } = checkingKitPack
        ? await verifyKitPack(source.selected, unpackedDirectory, packArg)
        : await (await import('./platform-pack.mjs')).verifyPlatformPack(source, unpackedDirectory, packArg, platformPackDirectory);
      console.log(`Verified ${filename}: sha256 ${digest}; inventory and contents match the verified unpack.`);
    }
    console.log(`${writing ? 'Staged' : 'Verified'} ${source.revision}: ${description}.`);
  } catch (error) {
    console.error(`Source rehearsal failed: ${error.message}`);
    process.exitCode = 1;
  }
}
