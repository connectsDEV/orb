import { lstat, mkdir, realpath, symlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';

// A clean source tree uses the same package exports as external consumers.
// Never replace an existing installation or follow a redirected package scope.
const root = resolve(import.meta.dirname, '..');
let scope = root;
for (const part of ['node_modules', '@bagle']) {
  scope = join(scope, part);
  try { await mkdir(scope); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  if (!(await lstat(scope)).isDirectory()) throw new Error(`Expected a directory: ${scope}`);
}
for (const [name, directory] of Object.entries({
  room: 'room', lobby: 'lobby', tournament: 'tournament', treasury: 'treasury', practice: 'practice',
  'practice-policy': 'practice/policy', 'rival-policy': 'tournament/rival',
})) {
  const path = join(scope, name);
  const source = join(root, 'platform', directory);
  try { await symlink(source, path, process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (error) {
    if (error.code !== 'EEXIST' || await realpath(path) !== await realpath(source)) throw error;
  }
}
