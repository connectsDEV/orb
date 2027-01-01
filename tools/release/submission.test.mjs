import assert from 'node:assert/strict';
import { readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { submission } from './combined-policy.mjs';
import { workspace } from './export-fixture.mjs';
import { localReceipt } from './kit-policy.mjs';

const refused = (result, reason) => {
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, reason);
};

test('submission rejects missing, changed or unclassified inputs before offline receipt verification', async t => {
  const verdict = 'submission/evidence/verdict.json';
  const release = 'submission/evidence/release.json';
  const patch = 'submission/detention.patch';
  const creator = 'submission/evidence/creator-split.md';
  const exercise = 'submission/evidence/guarded-markets.md';
  const explorer = 'https://stellar.expert/explorer/testnet/tx/211d989b18f005fd32f447d17c8447378b99001b434af7a17461cfc648346fac';
  const { root, cwd, put, run, commit, original } = await workspace(t, submission.required);
  const output = join(root, 'must not stage submission');
  const ownerCopy = 'Private owner fixture, not for submission';
  for (const path of ['docs/buidl-draft.md', 'docs/submission-checklist.md']) {
    await put(path, `${ownerCopy}\0`);
  }
  const append = async (path, content) => Buffer.concat([await original(path), Buffer.from(content)]);
  const appendNewline = path => append(path, '\n');
  const changed = /changed reviewed submission input/;
  const url = /unapproved URL/;
  const cases = [
    ['examples/detention/school/guest.js', await appendNewline('examples/detention/school/guest.js'), /changed reviewed Detention snapshot/],
    [verdict, null, /Missing required submission source: submission\/evidence\/verdict\.json/],
    [verdict, await appendNewline(verdict), changed],
    [verdict, await original(localReceipt), changed],
    [release, await appendNewline(release), changed],
    [patch, (await original(patch)).toString('utf8').replace('+MIT License', '+MIT license'), changed],
    [exercise, null, /Missing required submission source: submission\/evidence\/guarded-markets\.md/],
    [creator, await append(creator, `\n[Altered explorer URL](${explorer}?unreviewed=1)\n`), url],
    [exercise, await append(exercise, `\n[Out-of-scope explorer URL](${explorer})\n`), url],
    [exercise, await append(exercise, '\n[Out-of-scope reference](https://www.spawn.co/)\n'), url],
    ['submission/evidence/guarded-markets/unreviewed.json', '{}', /Unclassified committed path/],
    ['submission/unreviewed.md', 'Unreviewed submission copy', /Unclassified committed path/],
  ];
  for (const [path, content, reason] of cases) {
    if (content === null) await unlink(join(cwd, path));
    else await put(path, content);
    const revision = commit();
    for (const command of ['stage-submission', 'verify-submission']) {
      const result = run(command, revision, output);
      refused(result, reason);
      assert.ok(result.stderr.includes(path.split('/school/')[0]), `${command} did not identify ${path}: ${result.stderr}`);
      assert.ok(!(result.stdout + result.stderr).includes(ownerCopy), command);
    }
    await assert.rejects(readdir(output), { code: 'ENOENT' });
    if (submission.required.has(path)) await put(path, await original(path));
    else await unlink(join(cwd, path));
  }
});
