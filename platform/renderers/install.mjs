import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';

// Use npm from this Node distribution, not a global shim or the operator's
// registry settings. The direct binary needs no postinstall or platform probe.
const cwd = import.meta.dirname;
const scratch = await mkdtemp(join(cwd, '.npm-'));
const { SystemRoot, PATH } = process.env;
try {
  execFileSync(process.execPath, [join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'),
    'ci', '--ignore-scripts', '--no-audit', '--no-fund', '--no-update-notifier', '--omit=optional',
    '--fetch-retries=0', '--registry=https://registry.npmjs.org/', `--cache=${join(scratch, 'cache')}`,
    `--userconfig=${join(scratch, 'user')}`, `--globalconfig=${join(scratch, 'global')}`,
  ], { cwd, stdio: 'inherit', env: { SystemRoot, PATH, USERPROFILE: scratch, TEMP: scratch, TMP: scratch } });
} finally {
  await rm(scratch, { recursive: true, force: true });
}
