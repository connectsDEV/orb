import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

export async function workspace(t, paths) {
  const root = await mkdtemp(join(tmpdir(), 'bagle combined '));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, 'source');
  await mkdir(cwd);
  const git = (...args) => {
    const result = spawnSync('git', ['-c', 'core.autocrlf=false', '-c', 'user.name=Rehearsal',
      '-c', 'user.email=rehearsal@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
      cwd, encoding: 'utf8', windowsHide: true,
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git('init', '-q');
  const put = async (path, bytes) => {
    const full = join(cwd, path);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, bytes);
  };
  const original = path => readFile(new URL(`../../${path}`, import.meta.url));
  await Promise.all([...paths].map(async path => put(path, await original(path))));
  return {
    root, cwd, put, original,
    // The fixture owns this entire temporary tree. Global ignores such as *~
    // must not remove explicitly selected package inputs like Unity's Samples~.
    commit: () => (git('add', '--force', '--all'), git('commit', '-qm', 'local fixture'), git('rev-parse', 'HEAD')),
    run: (...args) => spawnSync(process.execPath, ['tools/release/source.mjs', ...args], {
      cwd, encoding: 'utf8', windowsHide: true,
    }),
  };
}
