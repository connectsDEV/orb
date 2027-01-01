import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { exerciseWallet } from './exercise.mjs';
import { connectWalletHost } from './pipe.mjs';

const marker = 'private-operation-detail';
const fail = () => { throw new Error(marker); };
function inputs() {
  const profiles = Object.fromEntries(['a', 'b', 'auditor', 'control'].map((role, i) => [role,
    async operation => operation === 'publicKey' ? '1'.repeat(128) : { role, consent: String(i + 1).repeat(32) }]));
  return { profiles, review: 'a'.repeat(64), expiresAt: Date.now() + 30000, startHost: fail };
}

for (const [reason, consent] of [['array', ['a'.repeat(32)]], ['boxed', Object('b'.repeat(32))],
  ['duplicate', '1'.repeat(32)], ['partial', 'f'.repeat(31)]]) {
  test(`${reason} consent cannot start the private wallet host`, async () => {
    const config = inputs();
    let started = false;
    config.profiles.b = async () => ({ role: 'b', consent });
    config.startHost = () => { started = true; fail(); };
    await assert.rejects(exerciseWallet(config), /refused/);
    assert.equal(started, false);
  });
}

for (const failure of ['profile', 'host setup', 'async startup', 'host reply', 'stop']) {
  test(`a ${failure} failure never exposes controller arguments`, async () => {
    const config = inputs();
    if (failure === 'profile') config.profiles.a = fail;
    if (failure === 'async startup') config.startHost = async () => fail();
    if (failure === 'host reply') config.startHost = () => fail;
    if (failure === 'stop') config.startHost = (_signal, stop) => () => stop(marker);
    await assert.rejects(exerciseWallet(config), error => {
      assert.equal(error.message, failure === 'stop' ? 'Wallet host stopped unexpectedly.' : 'Wallet rehearsal refused.');
      assert.ok(!error.stack.includes(marker));
      assert.equal(error.cause, undefined);
      return true;
    });
  });
}

test('a clean exit before the first receipt cancels the trial', async t => {
  const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { env: {}, stdio: 'pipe' });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const closed = once(child, 'close');
  const controller = new AbortController();
  connectWalletHost(child, controller.signal, () => controller.abort());
  const [exit] = await closed;
  assert.equal(exit, 0);
  assert.equal(controller.signal.aborted, true);
});
