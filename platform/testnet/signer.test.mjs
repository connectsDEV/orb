import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { assertPrivate, projectRoot, signerChild } from './signer.mjs';

const cannotSign = /Private Testnet signer unavailable or refused/;
const script = fileURLToPath(new URL('./identities.ps1', import.meta.url));

test('refuses to read a signing or identity-generation request without process confinement', async () => {
  await assert.rejects(signerChild(null, null), cannotSign);
});

test('checks owner-only run storage, rejects a substituted bootstrap and rejects a widened DACL', {
  skip: process.platform !== 'win32',
}, async t => {
  const project = projectRoot();
  const run = join(project, `w-authorization-test-${randomUUID()}`);
  t.after(() => rmSync(run, { recursive: true, force: true }));
  const powershell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  function ps(...args) {
    return spawnSync(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', ...args], {
      env: { SystemRoot: process.env.SystemRoot, BAGLE_TEST_PATH: run },
      timeout: 8000, encoding: 'utf8', windowsHide: true,
    });
  }
  const badBootstrap = ps('-File', script, '-Mode', 'Bootstrap', '-IdentityDirectory', run,
    '-NodePath', process.execPath, '-BootstrapHash', '0'.repeat(64), '-SignerHash', '0'.repeat(64),
    '-NodeHash', '0'.repeat(64), '-SdkPackageHash', '0'.repeat(64), '-SdkLockHash', '0'.repeat(64));
  assert.equal(badBootstrap.status, 1);
  assert.equal(badBootstrap.stdout, '');
  assert.equal(existsSync(run), false);
  const setup = ps('-File', script, '-Mode', 'RunDirectory', '-IdentityDirectory', run);
  assert.equal(setup.status, 0, setup.stderr);
  assert.equal(setup.stdout, 'private\n');
  const digest = path => createHash('sha256').update(readFileSync(path)).digest('hex');
  const startup = ps('-File', script, '-Mode', 'Preflight', '-IdentityDirectory', run,
    '-NodePath', process.execPath, '-BootstrapHash', digest(script), '-SignerHash', digest(new URL('./signer.mjs', import.meta.url)),
    '-NodeHash', digest(process.execPath), '-SdkPackageHash', digest(new URL('../../tools/stellar/package.json', import.meta.url)),
    '-SdkLockHash', digest(new URL('../../tools/stellar/package-lock.json', import.meta.url)));
  assert.equal(startup.status, 0, startup.stderr);
  assert.equal(startup.stdout, 'isolated\n');
  assert.equal(existsSync(join(run, 'public.json')), false);
  const bootstrapHash = createHash('sha256').update(readFileSync(script)).digest('hex');
  await assertPrivate(project, bootstrapHash);
  await assertPrivate(run, bootstrapHash);
  await assert.rejects(assertPrivate(run, '0'.repeat(64)), cannotSign);

  const widened = ps('-Command', `
    $ErrorActionPreference = 'Stop'
    $path = $env:BAGLE_TEST_PATH
    $acl = [IO.Directory]::GetAccessControl($path)
    $other = [Security.Principal.SecurityIdentifier]::new('S-1-5-11')
    $rule = [Security.AccessControl.FileSystemAccessRule]::new($other, 'ReadAndExecute', 'Allow')
    $acl.AddAccessRule($rule)
    [IO.Directory]::SetAccessControl($path, $acl)
  `);
  assert.equal(widened.status, 0, widened.stderr);
  await assert.rejects(assertPrivate(run, bootstrapHash), cannotSign);
});
