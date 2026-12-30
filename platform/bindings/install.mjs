import { execFileSync } from 'node:child_process';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

if (process.argv.length !== 3) throw new Error('Usage: node platform/bindings/install.mjs NEW_DIRECTORY');
const start = performance.now();
const cwd = resolve(process.argv[2]);
const here = import.meta.dirname;
execFileSync(process.execPath, [join(here, '../install-web.mjs'), cwd], { stdio: 'inherit' });
const read = async name => JSON.parse(await readFile(join(cwd, name), 'utf8'));
const write = (name, data) => writeFile(join(cwd, name), `${JSON.stringify(data, null, 2)}\n`);
const app = await read('package.json');
const lock = await read('package-lock.json');
const renderer = JSON.parse(await readFile(new URL('../renderers/package-lock.json', import.meta.url), 'utf8'));
// Carry over the seven integrity-pinned browser dependencies, never the source links.
for (const name of ['react', 'react-dom', 'scheduler', 'three', 'phaser', 'eventemitter3', '@esbuild/win32-x64']) {
  const key = `node_modules/${name}`;
  const pin = renderer.packages[key];
  if (!pin.integrity.startsWith('sha512-') || !pin.resolved.startsWith('https://registry.npmjs.org/')) throw new Error(`Unpinned ${name}`);
  lock.packages[key] = pin;
  app.dependencies[name] = pin.version;
}
const scratch = await mkdtemp(join(tmpdir(), 'bagle-renderer-'));
const { SystemRoot, PATH } = process.env;
function npm(...args) {
  return execFileSync(process.execPath, [join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'), ...args,
    '--ignore-scripts', '--no-audit', '--no-fund', '--no-update-notifier', '--fetch-retries=0',
    '--registry=https://registry.npmjs.org/', `--cache=${join(scratch, 'cache')}`,
    `--userconfig=${join(scratch, 'user')}`, `--globalconfig=${join(scratch, 'global')}`,
  ], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'],
    env: { SystemRoot, PATH, USERPROFILE: scratch, TEMP: scratch, TMP: scratch } });
}
try {
  const names = ['react', 'phaser', 'three'];
  const packs = JSON.parse(npm('pack', '--offline', '--json', ...names.map(name => join(here, name))));
  for (const { name, version, filename, integrity } of packs) {
    const source = join(here, name.slice('@bagle/'.length), 'package.json');
    const { peerDependencies, dependencies } = JSON.parse(await readFile(source, 'utf8'));
    const resolved = `file:${filename}`;
    app.dependencies[name] = resolved;
    lock.packages[`node_modules/${name}`] = { version, resolved, integrity, peerDependencies, dependencies };
  }
  lock.packages[''].dependencies = app.dependencies;
  await write('package.json', app);
  await write('package-lock.json', lock);
  npm('ci', '--strict-peer-deps');
  for (const name of names) await copyFile(join(here, name, 'demo.mjs'), join(cwd, `${name}.mjs`));
  for (const file of ['bindings.mjs', 'switch.mjs']) await copyFile(join(here, file), join(cwd, file));
} finally { await rm(scratch, { recursive: true, force: true }); }
console.log(`Bindings installed in ${Math.round(performance.now() - start)} ms. Run node bindings.mjs in ${cwd}.`);
