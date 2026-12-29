import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const root = new URL('../../', import.meta.url);
const evidence = 'kit/evidence/local.json';
const digest = '73ebf8fbdfc184b81adb805b80e8d124ed9220d4eafbfb6c6e680340766a04c0';
const context = '15a5dbaf1bfc1ae60b5105d57b43c46da2075115245bec0e835c325ad7a1fa23';

function verify(file, expected, scope, ...extra) {
  return execFileSync(process.execPath, ['kit/cli.mjs', 'verify', file, '--sha256', expected, '--context', scope, ...extra],
    {cwd:root, encoding:'utf8', stdio:['ignore', 'pipe', 'pipe']});
}

test('the pinned v1 CLI distinguishes proof validity, altered outcomes, cross-context conflict and unavailable ledger inclusion', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'bagle-receipt-cli-'));
  t.after(() => rm(directory, {recursive:true, force:true}));
  assert.match(verify(evidence, digest, context), /Proof valid; ledger inclusion not checked/i);
  assert.throws(() => verify(evidence, digest, '0'.repeat(64)), error => error.status === 1 && /conflict: Wrong meeting context/.test(error.stderr));
  // This local-proof branch returns before constructing the RPC transport.
  assert.throws(() => verify(evidence, digest, context, '--rpc', 'https://unused.invalid/'), error =>
    error.status === 2 && /unavailable: proof valid; testnet ledger inclusion could not be corroborated/.test(error.stdout));
  const statement = JSON.parse(await readFile(new URL(evidence, root), 'utf8'));
  statement.publicSignals[9] = statement.publicSignals[9] === '0' ? '1' : '0';
  const mutated = JSON.stringify(statement);
  const altered = join(directory, 'changed.json');
  await writeFile(altered, mutated);
  const newDigest = createHash('sha256').update(mutated).digest('hex');
  assert.throws(() => verify(altered, newDigest, context), error => error.status === 1 && /Invalid verdict proof/.test(error.stderr));
});
