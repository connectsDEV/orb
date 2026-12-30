import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

if (process.argv.length !== 3) throw new Error('Usage: node platform/install-web.mjs NEW_DIRECTORY');
const cwd = resolve(process.argv[2]);
await mkdir(cwd);
for (const file of ['package.json', 'check.mjs', 'host.mjs', 'game.mjs', 'index.html', 'play.mjs']) {
  await copyFile(join(import.meta.dirname, 'web', file), join(cwd, file));
}
const scratch = await mkdtemp(join(tmpdir(), 'bagle-npm-'));
const { SystemRoot, PATH } = process.env;
function npm(...args) {
  execFileSync(process.execPath, [join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'), ...args,
    '--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--no-update-notifier',
    `--cache=${join(scratch, 'cache')}`, `--userconfig=${join(scratch, 'user')}`, `--globalconfig=${join(scratch, 'global')}`,
  ], { cwd, stdio: 'inherit', env: { SystemRoot, PATH, USERPROFILE: scratch, TEMP: scratch, TMP: scratch } });
}
try {
  npm('pack', join(import.meta.dirname, 'room'), join(import.meta.dirname, 'lobby'));
  npm('install');
} finally { await rm(scratch, { recursive: true, force: true }); }
console.log(`In ${cwd}, run npm start. Open the printed address in two tabs.`);
