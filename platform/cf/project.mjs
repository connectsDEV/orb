import { copyFile, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const cf = dirname(fileURLToPath(import.meta.url));
const rooms = resolve(cf, '../rooms');
const argv = process.argv.slice(2);
if (argv.length < 1 || argv.length > 2) throw new Error('Usage: node project.mjs new-project-directory [worker-bundle]');
const staged = resolve(argv[0]);
const bundle = argv[1] ? resolve(argv[1]) : join(rooms, 'dist', 'worker.mjs');
const cfModules = resolve(process.env.BAGLE_CF_NODE_MODULES ?? join(cf, 'node_modules'));
const roomsModules = resolve(process.env.BAGLE_ROOMS_NODE_MODULES ?? join(rooms, 'node_modules'));
const toolchain = [[cfModules, 'cf', '1.4.0'], [roomsModules, 'wrangler', '4.177.0']];
for (const [modules, name, version] of toolchain) {
  const manifest = JSON.parse(await readFile(join(modules, name, 'package.json'), 'utf8'));
  if (manifest.name !== name || manifest.version !== version) throw new Error(`Expected separately locked ${name}@${version}`);
}
await mkdir(staged);
await mkdir(join(staged, 'node_modules'));
await Promise.all([
  copyFile(bundle, join(staged, 'worker.mjs')),
  copyFile(join(cf, 'cloudflare.config.ts'), join(staged, 'cloudflare.config.ts')),
  copyFile(join(cf, 'wrangler.config.ts'), join(staged, 'wrangler.config.ts')),
  writeFile(join(staged, 'package.json'), `${JSON.stringify({ name: 'bagle-room-conformance', private: true, type: 'module',
    devDependencies: Object.fromEntries(toolchain.map(([, name, version]) => [name, version])) }, null, 2)}\n`),
  ...toolchain.map(([modules, name]) => symlink(join(modules, name), join(staged, 'node_modules', name),
    process.platform === 'win32' ? 'junction' : 'dir')),
]);
console.log(staged);
