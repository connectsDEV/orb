import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

if (process.env.BAGLE_HELPER_LIFECYCLE !== '1') throw new Error('Requires a separately approved offline package rehearsal.');

// Private history only. Never pack a working tree or accept a caller-selected revision.
const previous = '9d3ab1f9f91a286e144c761de389310659375049';
const current = '6c2d1390b94cd6f869e3e9c45b0b5dc1a2336380';
const root = resolve(import.meta.dirname, '../..');
const scratch = mkdtempSync(join(tmpdir(), 'bagle-lifecycle-'));
const cwd = join(scratch, 'consumer');
const env = { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, USERPROFILE: scratch, TEMP: scratch, TMP: scratch };
const npmCli = join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
const helpers = ['@bagle/room', '@bagle/lobby'];
const independent = '@bagle/practice-policy';
const file = name => join(cwd, name);
const json = name => JSON.parse(readFileSync(file(name), 'utf8'));
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function npm(...args) {
  return execFileSync(process.execPath, [npmCli, ...args, '--offline', '--ignore-scripts', '--no-audit', '--no-fund',
    '--no-update-notifier', `--cache=${join(scratch, 'cache')}`, `--userconfig=${join(scratch, 'user')}`,
    `--globalconfig=${join(scratch, 'global')}`], { cwd, env, encoding: 'utf8' });
}

function pack(revision, paths) {
  const directory = join(scratch, revision);
  mkdirSync(directory);
  const input = execFileSync('git', ['archive', '--format=tar', revision, '--', ...paths], { cwd: root, maxBuffer: 16 * 1024 * 1024 });
  execFileSync('tar', ['-xf', '-'], { cwd: directory, input });
  const reports = JSON.parse(npm('pack', '--json', ...paths.map(path => join(directory, path))));
  assert.equal(reports.length, paths.length);
  return new Map(reports.map(({ name, version, filename, integrity }) => {
    assert.equal(filename, `${name.slice(1).replace('/', '-')}-${version}.tgz`);
    const bytes = readFileSync(file(filename));
    assert.equal(integrity, `sha512-${createHash('sha512').update(bytes).digest('base64')}`);
    console.log(revision, name, version, sha256(bytes));
    return [name, `./${filename}`];
  }));
}

try {
  mkdirSync(cwd);
  const started = performance.now();
  const paths = ['platform/room', 'platform/lobby'];
  const legacy = pack(previous, paths);
  const latest = pack(current, [...paths, 'platform/practice/policy']);
  writeFileSync(file('package.json'), JSON.stringify({ name: 'private-consumer', private: true, type: 'module' }));
  copyFileSync(join(import.meta.dirname, 'helper-consumer.mjs'), file('consumer.mjs'));
  const source = readFileSync(file('consumer.mjs'));
  const check = version => {
    assert.deepEqual(readFileSync(file('consumer.mjs')), source);
    execFileSync(process.execPath, ['consumer.mjs', version], { cwd, env, stdio: 'inherit' });
    console.log(version, Math.round(performance.now() - started), 'ms elapsed');
  };
  const policyTarball = latest.get(independent);
  npm('install', ...helpers.map(name => legacy.get(name)), policyTarball);
  check('0.1.0');
  const dependency = `node_modules/${independent}`;
  const retained = json('package-lock.json').packages[dependency];
  assert.ok(retained?.integrity);
  npm('install', ...helpers.map(name => latest.get(name)));
  check('0.2.0');
  npm('uninstall', ...helpers);
  check('removed');
  const manifest = json('package.json');
  const { packages } = json('package-lock.json');
  assert.equal(manifest.name, 'private-consumer');
  assert.deepEqual(manifest.dependencies, { [independent]: `file:${policyTarball.slice(2)}` });
  assert.deepEqual(packages[''].dependencies, manifest.dependencies);
  assert.deepEqual(Object.keys(packages).sort(), ['', dependency]);
  assert.deepEqual(packages[dependency], retained);
} finally {
  rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
}
