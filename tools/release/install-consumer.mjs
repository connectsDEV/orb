// Run from the reviewed checkout, with a verified private export and clean unpack.
// All inputs are local; never run a lifecycle script or resolve a new registry version.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const [revision, source, unpacked, output] = process.argv.slice(2);
assert.equal(process.argv.length, 6, 'Expected REVISION VERIFIED_STAGE CLEAN_UNPACK NEW_CONSUMER');
assert.match(revision, /^[a-f0-9]{40}$/u);
const stage = realpathSync(source), tree = realpathSync(unpacked), consumer = resolve(output);
const cli = join(import.meta.dirname, 'source.mjs');
const npmRoot = join(dirname(process.execPath), 'node_modules/npm');
const npm = join(npmRoot, 'bin/npm-cli.js');
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const hash = (path, method = 'sha256', format = 'hex') => createHash(method).update(readFileSync(path)).digest(format);
const write = (file, value) => writeFileSync(join(consumer, file), `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx' });
const npmRun = (cwd, ...args) => execFileSync(process.execPath, [npm, ...args, '--offline', '--ignore-scripts',
  '--no-audit', '--no-fund', '--no-update-notifier', '--strict-peer-deps'], { cwd, timeout: 300_000, maxBuffer: 8_000_000 });
const verify = (...args) => execFileSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 60_000 });
assert.equal(process.versions.node, '26.13.1');
assert.equal(read(join(npmRoot, 'package.json')).version, '12.2.3');
verify('verify-platform', revision, stage);
mkdirSync(consumer);
const packs = join(consumer, 'packs');
mkdirSync(packs);
const inputs = read(join(stage, 'manifest.json')).packages.filter(row => row.mode === 'pack-check');
const dependencies = {};
const receipts = [];
for (const { root, name, version, files } of inputs) {
  const directory = join(packs, name.split('/').at(-1));
  mkdirSync(directory);
  const bytes = npmRun(join(tree, root), 'pack', '--pack-destination', directory, '--json');
  writeFileSync(join(directory, 'pack.json'), bytes, { flag: 'wx' });
  verify('verify-platform-pack', revision, stage, tree, root, directory);
  const { filename } = JSON.parse(bytes)[name];
  const tar = join(directory, filename);
  dependencies[name] = `file:packs/${name.split('/').at(-1)}/${filename}`;
  receipts.push({ name, root, version, files, sha256: hash(tar), integrity: `sha512-${hash(tar, 'sha512', 'base64')}` });
}

// Start from the reviewed lock, including platform-specific optional packages.
// Add only the exact renderer peer closure; the renderer example's standalone
// esbuild binary and source links must not replace Kit's own locked compiler.
const kit = read(join(tree, 'kit/package.json'));
const lock = read(join(tree, 'kit/package-lock.json'));
const peers = read(join(tree, 'platform/renderers/package-lock.json'));
for (const name of ['phaser', 'eventemitter3', 'react', 'react-dom', 'scheduler', 'three']) {
  const key = `node_modules/${name}`, entry = peers.packages[key];
  assert(entry.resolved.startsWith('https://registry.npmjs.org/') && entry.integrity.startsWith('sha512-') && !entry.link);
  if (Object.hasOwn(lock.packages, key)) assert.equal(lock.packages[key].integrity, entry.integrity);
  else lock.packages[key] = entry;
  dependencies[name] = entry.version;
}
const base = { name: 'bagle-private-consumer', version: '0.0.0', private: true, type: 'module',
  dependencies: { ...kit.dependencies, ...dependencies }, devDependencies: kit.devDependencies,
  optionalDependencies: kit.optionalDependencies };
lock.name = base.name;
lock.version = base.version;
lock.packages[''] = base;
write('package.json', base);
write('package-lock.json', lock);
npmRun(consumer, 'install', '--package-lock-only');
const result = read(join(consumer, 'package-lock.json')).packages;
const identity = ({ version, resolved, integrity }) => ({ version, resolved, integrity });
for (const row of receipts) {
  const { version, integrity, name } = row;
  const key = `node_modules/${name}`;
  assert(!Object.hasOwn(lock.packages, key));
  lock.packages[key] = { version, integrity, resolved: dependencies[name] };
}
assert.deepEqual(Object.keys(result).sort(), Object.keys(lock.packages).sort());
for (const [name, record] of Object.entries(result)) {
  if (!name) continue;
  assert(!record.link && record.integrity && record.resolved);
  assert.deepEqual(identity(record), identity(lock.packages[name]), name);
}
npmRun(consumer, 'ci');
for (const { name, root, files } of receipts) {
  const installed = join(consumer, 'node_modules', name);
  assert.equal(realpathSync(installed), installed);
  for (const file of files) {
    const path = join(installed, file);
    assert(lstatSync(path).isFile() && realpathSync(path) === path);
    assert.equal(hash(path), hash(join(tree, root, file)), `${name}: ${file}`);
  }
}
copyFileSync(join(import.meta.dirname, 'optional-consumer.mjs'), join(consumer, 'optional-consumer.mjs'));
console.log(JSON.stringify({ revision, scope: 'private offline install; run optional-consumer.mjs separately',
  lock: hash(join(consumer, 'package-lock.json')), external: Object.keys(result).length - 1 - inputs.length,
  packages: receipts.map(({ name, version, sha256, files }) => ({ name, version, sha256, files: files.length })) }, null, 2));
