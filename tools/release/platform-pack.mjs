import { lstat, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { verifyNpmPack } from './kit-pack.mjs';

const utf8 = new TextDecoder('utf-8', { fatal: true });
const localPath = /^(?!.*(?:^|\/)\.{1,2}(?:\/|$))[a-z\d_.-]+(?:\/[a-z\d_.-]+)*\/?$/iu;
const npmDocs = /^(?:readme|licen[cs]e|copying)(?:\.[^/]+)?$/iu;
const manifestName = 'package.json';

function entryPoints(root, manifest, expected, packable) {
  const check = (target, prefix) => {
    if (typeof target !== 'string' || (prefix && !target.startsWith('./')) ||
        !expected.has(target.replace(/^\.\//u, ''))) {
      throw new Error(`${root}: entry point is not ${packable ? 'packed' : 'in reviewed source'}: ${JSON.stringify(target)}`);
    }
  };
  const checkExports = value => {
    if (value === null) return;
    if (typeof value === 'object') {
      for (const target of Object.values(value)) checkExports(target);
    } else check(value, true);
  };
  if (manifest.exports !== undefined) checkExports(manifest.exports);
  for (const key of ['main', 'types', 'typings', 'module']) {
    if (manifest[key] !== undefined) check(manifest[key], false);
  }
  if (typeof manifest.bin === 'string') check(manifest.bin, false);
  else if (manifest.bin !== undefined) {
    for (const target of Object.values(manifest.bin)) check(target, false);
  }
}

function packedFiles(root, source, manifest) {
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    throw new Error(`${root}: expected an explicit npm files inventory`);
  }
  const expected = new Map([[manifestName, source.get(manifestName)]]);
  const added = new Set();
  const add = path => {
    if (added.has(path)) throw new Error(`${root}: duplicate npm files member: ${path}`);
    added.add(path);
    expected.set(path, source.get(path));
  };
  for (const path of manifest.files) {
    if (typeof path !== 'string' || !localPath.test(path)) throw new Error(`${root}: invalid npm files path`);
    if (path.endsWith('/')) {
      const members = [...source.keys()].filter(member => member.startsWith(path));
      if (!members.length) throw new Error(`${root}: missing npm files directory: ${path}`);
      for (const member of members) add(member);
    } else {
      if (!source.has(path)) throw new Error(`${root}: missing npm files member: ${path}`);
      add(path);
    }
  }
  for (const [path, bytes] of source) if (npmDocs.test(path)) expected.set(path, bytes);
  return expected;
}

// Project npm's explicit files list onto committed, reviewed paths only. A
// package without its own reviewed packing contract stays source-only.
export function packageInventory(selected, packRoots) {
  const packages = [];
  for (const { path, bytes } of selected) {
    if (!path.endsWith(`/${manifestName}`)) continue;
    const root = path.slice(0, -manifestName.length - 1);
    const manifest = JSON.parse(utf8.decode(bytes));
    const packable = packRoots.has(root);
    if (manifest?.private !== true || typeof manifest.name !== 'string' || !manifest.name ||
        (packable && (typeof manifest.version !== 'string' || !manifest.version))) {
      throw new Error(`${root}: expected a named private${packable ? ', versioned' : ''} npm package`);
    }
    const source = new Map();
    for (const entry of selected) {
      if (entry.path.startsWith(`${root}/`)) source.set(entry.path.slice(root.length + 1), entry.bytes);
    }
    const expected = packable ? packedFiles(root, source, manifest) : null;
    entryPoints(root, manifest, expected ?? source, packable);
    const { name, version = null, engines, license, packageManager, exports, bin, dependencies, devDependencies,
      peerDependencies, optionalDependencies } = manifest;
    packages.push({ manifest, expected, record: { root, name, version, mode: packable ? 'pack-check' : 'source-only',
      engines, license, packageManager, exports, bin, dependencies, devDependencies, peerDependencies, optionalDependencies,
      ...(expected ? { files: [...expected.keys()].sort() } : {}) } });
  }
  return packages;
}

async function verifyUnpacked(selected, directory) {
  if (!(await lstat(directory)).isDirectory()) throw new Error('Unpacked source must be a real directory');
  const tree = new Map();
  for (const { path, bytes } of selected) {
    const parts = path.split('/');
    const name = parts.pop();
    let dir = tree;
    for (const part of parts) {
      if (!dir.has(part)) dir.set(part, new Map());
      dir = dir.get(part);
    }
    dir.set(name, bytes);
  }
  async function check(tree, parent, prefix) {
    const entries = await readdir(parent, { withFileTypes: true });
    for (const entry of entries) {
      const expected = tree.get(entry.name);
      const path = `${prefix}${entry.name}`;
      if (expected === undefined) throw new Error(`Unexpected unpacked path: ${path}`);
      const actual = join(parent, entry.name);
      if (expected instanceof Map && entry.isDirectory()) await check(expected, actual, `${path}/`);
      else if (!entry.isFile() || expected instanceof Map || (await lstat(actual)).size !== expected.length ||
          !(await readFile(actual)).equals(expected)) throw new Error(`Unpacked file differs from verified source: ${path}`);
    }
    if (entries.length !== tree.size) throw new Error(`Missing unpacked source under ${prefix || '.'}`);
  }
  await check(tree, directory, '');
}

export async function verifyPlatformPack({ selected, packages }, unpackedDirectory, root, packDirectory) {
  const pkg = packages.find(({ record }) => record.root === root);
  if (!pkg?.expected) throw new Error(`${root}: not a reviewed platform npm package`);
  await verifyUnpacked(selected, unpackedDirectory);
  return verifyNpmPack(pkg.manifest, pkg.expected, packDirectory);
}
