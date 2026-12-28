import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { challenge } from './voucher.mjs';
import { makeCaptureRpc } from './fixtures/capture-rpc.mjs';
import { authorize, checkSigner, readConfig, readCredential, readRecovery, sha256 } from './operator-controls.mjs';

const configError = { message: 'Invalid or unapproved operator configuration.' };
const signerError = { message: 'Approved signer unavailable.' };
const unresolved = { message: 'Signer authorization unresolved.' };
const credentialError = { message: 'Invalid or unavailable signer credential.' };
const signature = '85fc8f662274b77689f3ade4b34316e20af67126c0c715bf50c5b21431f2b34ff833e17d90e4bd1a64ed618246299065a01a6530c93dfb76f08ce30d77378903';

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'bagle-controls-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const executable = join(dir, 'offline-fixture.exe');
  const image = Buffer.from('offline transport fixture');
  writeFileSync(executable, image, { mode: 0o700 });
  const signer = { executable, sha256: sha256(image) };
  const config = { ...makeCaptureRpc().config, purpose: 'match', candidateRevision: 'a'.repeat(40),
    rpc: 'https://example.invalid/rpc', name: 'Fixture sponsor', seatId: 'beacon', expiresAt: 1, signer,
    otari: { port: 8765, provider: 'fixture', model: 'fixture:example', servedModel: 'example',
      maximumPromptTokens: 100, maximumOutputTokens: 1, framingTokens: 2, timeoutMs: 1000 } };
  const path = join(dir, 'config.json');
  const write = (text = JSON.stringify(config)) => {
    writeFileSync(path, text);
    return sha256(text);
  };
  return { dir, path, config, signer, write };
}

function payment(pins) {
  const request = challenge({ ...pins, capStroops: '500' }, { authorizationId: 'a'.repeat(32),
    incrementStroops: '60', cumulativeStroops: '300' });
  // Only the transport is under test. The upstream zero-network signature is
  // not valid for this testnet challenge and never reaches channel acceptance.
  const credential = { challenge: request.challenge, payload: { action: 'voucher', amount: '300', signature } };
  return { request, credential };
}

function processFixture(t, signer, request, behavior) {
  const spawn = childProcess.spawn;
  const children = [];
  const { promise: started, resolve: launched } = Promise.withResolvers();
  const mock = t.mock.method(childProcess, 'spawn', (executable, args, options) => {
    assert.equal(executable, signer.executable);
    assert.deepEqual(args, []);
    assert.equal(options.shell, false);
    assert.deepEqual(options.stdio, ['pipe', 'pipe', 'ignore']);
    assert.deepEqual(Object.keys(options.env).sort(), ['SystemRoot', 'TEMP', 'TMP']);
    const child = spawn(process.execPath, ['--input-type=module', '-e', `
      import { readFileSync } from 'node:fs';
      if (readFileSync(0, 'utf8') !== ${JSON.stringify(JSON.stringify(request) + '\n')}) process.exit(41);
      ${behavior}
    `], options);
    children.push(child);
    launched(child);
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  });
  return { started, mock };
}

test('approval binds exact secret-free bytes and does not need a live gateway or signer', t => {
  const { path, config, write, signer } = setup(t);
  assert.equal(sha256(Buffer.from('abc')), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  rmSync(signer.executable);
  const digest = write();
  assert.deepEqual(readConfig(path, digest), config);
  write(JSON.stringify(config) + '\n');
  assert.throws(() => readConfig(path, digest), configError);
  const duplicate = JSON.stringify(config).replace('"purpose":"match"', '"purpose":"meter","purp\\u006fse":"match"');
  assert.throws(() => readConfig(path, write(duplicate)), configError);
  const { port, ...remoteOtari } = config.otari;
  const remote = { ...config, purpose: 'meter', otari: { ...remoteOtari, origin: 'https://example.invalid' } };
  assert.deepEqual(readConfig(path, write(JSON.stringify(remote))), remote);
});

test('an approved digest does not relax exact keys, types, or route and money pins', t => {
  const { path, config, write } = setup(t);
  const invalid = [
    c => { c.extra = true; }, c => { delete c.purpose; }, c => { c.purpose = 'game'; },
    c => { c.candidateRevision = 'ce9f98c'; }, c => { c.expiresAt = '1'; }, c => { c.seatId = 'pilot'; },
    c => { c.rpc += '?'; }, c => { c.rpc += '#fragment'; }, c => { c.rpc = c.rpc.replace('example.invalid', 'operator' + '@example.invalid'); },
    c => { c.pins.resetAnchor.extra = 1; }, c => { c.pins.resetAnchor.ledger = 1; },
    c => { c.pins.networkPassphrase = 'another network'; }, c => { c.pins.receiverCodeHash = 'a'; },
    c => { c.pins.releaseId = 'AB'.repeat(16); }, c => { c.pins.campaignId = 'not-canonical'; },
    c => { c.pins.refundDelay = '0'; }, c => { c.pins.instance = c.pins.receivingContract; },
    c => { c.salt = '00'.repeat(32); }, c => { c.depositStroops = '099'; }, c => { c.depositStroops = '99'; },
    c => { c.routes.reverse(); }, c => { c.routes[1].routeId = c.pins.routeId; },
    c => { c.routes[1].campaignId = c.pins.campaignId; }, c => { c.routes[1].treasury = c.pins.authority; },
    c => { c.routes[1].treasury = c.pins.recipient; }, c => { c.allowedSources.push(...c.allowedSources); },
    c => { c.allowedSources = ['made-up-address']; }, c => { c.otari.origin = 'https://example.invalid'; },
    c => { c.otari.maximumOutputTokens = '1'; }, c => { c.otari.extra = true; },
    c => { c.signer.executable = 'relative.exe'; }, c => { c.signer.sha256 = 'unapproved'; },
  ];
  for (const [index, edit] of invalid.entries()) {
    const modified = structuredClone(config);
    edit(modified);
    assert.throws(() => readConfig(path, write(JSON.stringify(modified))), configError, `invalid config ${index}`);
  }
});

test('recovery needs a separately approved, unexpired document bound to the original run', t => {
  const { config, dir, write } = setup(t);
  const configDigest = write();
  const releaseId = config.pins.releaseId;
  const approval = { purpose: 'recovery', configSha256: configDigest, releaseId, expiresAt: Date.now() + 60_000 };
  const error = { message: 'Missing, invalid or expired recovery approval.' };
  const { BAGLE_RECOVERY_FILE, BAGLE_RECOVERY_SHA256 } = process.env;
  t.after(() => {
    if (BAGLE_RECOVERY_FILE === undefined) delete process.env.BAGLE_RECOVERY_FILE;
    else process.env.BAGLE_RECOVERY_FILE = BAGLE_RECOVERY_FILE;
    if (BAGLE_RECOVERY_SHA256 === undefined) delete process.env.BAGLE_RECOVERY_SHA256;
    else process.env.BAGLE_RECOVERY_SHA256 = BAGLE_RECOVERY_SHA256;
  });
  delete process.env.BAGLE_RECOVERY_FILE;
  delete process.env.BAGLE_RECOVERY_SHA256;
  assert.throws(() => readRecovery(configDigest, releaseId), error);

  const path = join(dir, 'recovery.json');
  const approve = text => {
    writeFileSync(path, text);
    process.env.BAGLE_RECOVERY_FILE = path;
    process.env.BAGLE_RECOVERY_SHA256 = sha256(text);
  };
  const bytes = JSON.stringify(approval);
  approve(bytes);
  assert.deepEqual(readRecovery(configDigest, releaseId), approval);
  assert.throws(() => readRecovery('b'.repeat(64), releaseId), error);
  assert.throws(() => readRecovery(configDigest, 'b'.repeat(32)), error);
  writeFileSync(path, bytes + '\n');
  assert.throws(() => readRecovery(configDigest, releaseId), error);

  for (const changed of [{ purpose: 'match' }, { expiresAt: 1 }, { expiresAt: String(approval.expiresAt) },
    { expiresAt: Number.MAX_SAFE_INTEGER + 1 }, { releaseId: undefined }, { extra: true }]) {
    approve(JSON.stringify({ ...approval, ...changed }));
    assert.throws(() => readRecovery(configDigest, releaseId), error);
  }
  approve(bytes.replace('"purpose":"recovery"', '"purpose":"match","purp\\u006fse":"recovery"'));
  assert.throws(() => readRecovery(configDigest, releaseId), error);
});

test('signer gets exactly the private request and transport preserves one bounded credential', async t => {
  const { config, signer } = setup(t);
  const { request, credential } = payment(config.pins);
  const text = JSON.stringify(credential);
  processFixture(t, signer, request, `
    process.stdout.write(${JSON.stringify(text)});
    process.stdout.write(' '.repeat(${16 * 1024 - Buffer.byteLength(text) - 1}) + '\\n');
  `);
  assert.deepEqual(await authorize(signer, request, AbortSignal.timeout(2000)), credential);
});

test('unapproved, changed or canceled signer is not dispatched', async t => {
  const { config, signer } = setup(t);
  const { request } = payment(config.pins);
  const { mock } = processFixture(t, signer, request, 'process.exit(51);');
  checkSigner(signer);
  await assert.rejects(authorize(signer, request, AbortSignal.abort()), unresolved);
  assert.throws(() => checkSigner({ ...signer, executable: 'relative.exe' }), signerError);
  writeFileSync(signer.executable, 'changed executable');
  await assert.rejects(authorize(signer, request, AbortSignal.timeout(2000)), signerError);
  assert.equal(mock.mock.callCount(), 0);
});

test('failed, oversized, duplicate, malformed and non-UTF-8 signer replies remain unresolved', async t => {
  const { config, signer } = setup(t);
  const { request, credential } = payment(config.pins);
  const text = JSON.stringify(credential);
  const validWrite = `process.stdout.write(${JSON.stringify(text)});`;
  const cases = [
    ['nonzero exit', `process.exitCode = 1; ${validWrite}`],
    ['oversized stdout', `${validWrite} process.stdout.write(' '.repeat(${16 * 1024 - Buffer.byteLength(text) + 1}));`],
    ['second document', `${validWrite} ${validWrite}`],
    ['duplicate field', `process.stdout.write(${JSON.stringify(text.replace('"amount":"300"', '"amount":"299","amount":"300"'))});`],
    ['malformed credential', 'process.stdout.write(\'{"payload":{"action":"close"}}\');'],
    ['non-UTF-8', 'process.stdout.write(Buffer.from([0xed, 0xa0, 0x80]));'],
  ];
  for (const [name, behavior] of cases) await t.test(name, async t => {
    processFixture(t, signer, request, behavior);
    await assert.rejects(authorize(signer, request, AbortSignal.timeout(2000)), unresolved);
  });
});

test('a signer deadline after handoff kills the pending child without waiting for its reply', async t => {
  const { config, signer } = setup(t);
  const { request } = payment(config.pins);
  const { started } = processFixture(t, signer, request, `
    process.stdout.write('{');
    setTimeout(() => process.exit(0), 2000);
  `);
  const controller = new AbortController();
  const pending = authorize(signer, request, AbortSignal.any([controller.signal, AbortSignal.timeout(3000)]));
  const child = await Promise.race([started, pending]);
  const closed = once(child, 'close');
  child.stdout.once('data', () => {
    const deadline = AbortSignal.timeout(30);
    deadline.addEventListener('abort', () => controller.abort(deadline.reason), { once: true });
  });
  await assert.rejects(pending, unresolved);
  assert.equal(controller.signal.reason?.name, 'TimeoutError');
  assert.notEqual((await closed)[0], 0);
});

test('reconciliation reads a bounded original credential, not additional or rewritten data', t => {
  const { dir, config } = setup(t);
  const { credential } = payment(config.pins);
  const path = join(dir, 'authorization.json');
  const text = JSON.stringify(credential);
  writeFileSync(path, text + '\n');
  assert.deepEqual(readCredential(path), credential);
  writeFileSync(path, text + ' '.repeat(16 * 1024));
  assert.throws(() => readCredential(path), credentialError);
  writeFileSync(path, text.replace('"amount":"300"', '"amount":"370","\\u0061mount":"300"'));
  assert.throws(() => readCredential(path), credentialError);
  assert.throws(() => readCredential(dir), credentialError);
});
