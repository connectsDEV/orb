import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { artifactRoot, requirePlainPath, verifyArtifactBytes } from '../local-artifacts.mjs';

const names = ['server.mjs','rules.mjs','worker.mjs','conditional.capnp'];
const application = [
  { file: names[0], bytes: 5763, sha256: 'b6c7fa9906821fe6945a12e5327072b4828983c766a6320ee8555ec84dabc497' },
  { file: names[1], bytes: 2563, sha256: '1471cb13ddd9a37ce45072b6acc8c1da4134be23ef3e51ff0154424fc5f1c79e' },
];
const compiler = { file: 'esbuild.exe', bytes: 11694592, sha256: 'c7bee37877d0aa6a046e52783fa0a2cf1a9ce5579d68bb3083bda99d4bff18ef' };
export const runtime = { file: 'workerd.exe', bytes: 113350656, sha256: 'b1dd7d6ca3360af0a00dd9a87c4ae027abdeb786e0ce90c01007d534d79dd12c' };
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

async function stamp(directory) {
  const rows = [];
  for (const name of names) {
    const path = join(directory, name);
    const { size } = await requirePlainPath(path, false);
    if (size > 2 ** 21) throw new Error('Unexpected worker size.');
    rows.push([name, digest(await readFile(path))]);
  }
  if (application.some(({ sha256 }, i) => rows[i][1] !== sha256)) throw new Error('Unexpected game bytes.');
  return { rows, stamp: digest(JSON.stringify(rows)) };
}

export async function verifiedBundle(directory, expected) {
  const root = await artifactRoot(directory);
  const { stamp: actual } = await stamp(root);
  if (actual !== expected) throw new Error('Changed conditional worker bundle.');
  return root;
}

// No package resolution, installs, application imports or worker launches.
async function build(tools, game, output) {
  if (process.platform !== 'win32' || process.arch !== 'x64' || process.version !== 'v26.13.1') {
    throw new Error('Unreviewed local build platform.');
  }
  const binaries = await artifactRoot(tools), source = await artifactRoot(game);
  await verifyArtifactBytes(binaries, [compiler]);
  await verifyArtifactBytes(source, application);
  const root = resolve(output);
  await artifactRoot(dirname(root));
  await mkdir(root, { mode: 0o700 });
  for (const { file } of application) await writeFile(join(root, file), await readFile(join(source, file)), { flag: 'wx' });
  await writeFile(join(root, 'conditional.capnp'), await readFile(new URL('./conditional.capnp', import.meta.url)), { flag: 'wx' });
  const args = ['conditional-worker.mjs', '--bundle', '--format=esm', '--platform=neutral', '--target=es2024',
    '--external:node:*', '--external:cloudflare:*', '--external:./server.mjs', '--legal-comments=inline', '--log-level=error'];
  const { stdout, stderr } = await promisify(execFile)(join(binaries, compiler.file), args, {
    cwd: import.meta.dirname, env: { SystemRoot: process.env.SystemRoot }, windowsHide: true, timeout: 30000, maxBuffer: 2 ** 21,
  });
  if (stderr || !stdout.includes('"./server.mjs"') || stdout.includes('node:sqlite')) throw new Error('Unexpected worker imports.');
  await writeFile(join(root, 'worker.mjs'), stdout, { flag: 'wx' });
  return stamp(root);
}

if (import.meta.main) {
  if (process.argv.length !== 5) throw new Error('Usage: node conditional-build.mjs <tools> <approved-game> <new-directory>');
  console.log(JSON.stringify(await build(...process.argv.slice(2))));
}
