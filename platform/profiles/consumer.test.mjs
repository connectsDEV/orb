import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createProfileRegistry, profileReviewDigest } from '@bagle/proof-profiles';
import { bindPluralityEvent, verifyPluralityEvent } from '@bagle/proof-profiles/plurality';
import { manifestDigest, verifyReceipt } from '@bagle/game-kit/operator';

const scope = Object.freeze({ projectId: 'warehouse', buildId: 'release-1', eventId: 'inventory-audit', sessionId: 'shift-3', networkId: 'local' });
const verifier = fileURLToPath(new URL('./verify-resource.mjs', import.meta.url));
const exec = promisify(execFile);
const readJson = async path => JSON.parse(await readFile(path, 'utf8'));
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const required = name => process.env[name] || assert.fail(`Set ${name} as documented.`);

async function exchange(t, executable, args, visit) {
  const child = spawn(executable, args, { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
    signal: t.signal, env: { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP, GOMAXPROCS: '4' } });
  const closed = once(child, 'close');
  // If launch fails while visit() is still waiting for its first line, retain the error for cleanup.
  closed.catch(() => {});
  child.stdin.on('error', error => child.stdout.destroy(error));
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const iterator = lines[Symbol.asyncIterator]();
  const next = async () => {
    const { value, done } = await iterator.next();
    assert.ok(!done && value.length <= 16384, 'Expected one bounded public response');
    const response = JSON.parse(value);
    assert.ok(response && !response.error, 'Fixture refused the request');
    return response;
  };
  try {
    const result = await visit({ next, input: child.stdin });
    assert.equal((await iterator.next()).done, true, 'Unexpected extra fixture output');
    assert.deepEqual(await closed, [0, null]);
    return result;
  } finally {
    lines.close();
    child.stdin.destroy();
    child.kill();
  }
}

// Bind the reviewed tally template to a new synthetic event, not a Bagle game or source tree.
test('a second seven-seat event binds through the unchanged public kit operator', { timeout: 60_000 }, async t => {
  const expectedScope = { ...scope, eventId: 'equipment-council' };
  const binding = bindPluralityEvent(expectedScope);
  const parameters = required('BAGLE_PLURALITY_PARAMETERS');
  const manifestBytes = await readFile(join(parameters, 'manifest.json'));
  assert.equal(sha256(manifestBytes), manifestDigest);
  const manifest = JSON.parse(manifestBytes);
  for (const [name, hash] of Object.entries(manifest.sha256)) {
    assert.equal(sha256(await readFile(join(parameters, name))), hash, `Pinned ${name}`);
  }
  const proveStart = performance.now();
  const { proof, publicSignals } = await exchange(t, required('BAGLE_PLURALITY_PROVER'), ['serve', parameters], async ({ next, input }) => {
    // These synthetic choices stay on the private prover pipe, never in the record.
    input.write(JSON.stringify({ op: 'seal', context: binding.context, points: { 1: 2, 2: 1, 3: 2, 5: 2, 6: 2, 7: 2 } }) + '\n');
    const { handle } = await next();
    input.end(JSON.stringify({ op: 'prove', handle, finalChoice: 2, outcome: 2 }) + '\n');
    return next();
  });
  const localProveMs = performance.now() - proveStart;
  const record = { format: 'bagle/verdict/v1', ...binding.identity, rules: binding.rules, proof, publicSignals };
  const verifyStart = performance.now();
  assert.deepEqual(await verifyPluralityEvent(record, expectedScope), { status: 'valid', context: binding.context });
  t.diagnostic(JSON.stringify({ localProveMs, verificationMs: performance.now() - verifyStart, recordBytes: Buffer.byteLength(JSON.stringify(record)) }));
  await assert.rejects(verifyPluralityEvent(record, { ...expectedScope, buildId: 'release-2' }), /context/);
  await assert.rejects(verifyPluralityEvent({ ...record, points: {} }, expectedScope), /public fields/);
  const legacyReceipt = await readFile(required('BAGLE_V1_SAMPLE'));
  assert.deepEqual(await verifyReceipt(legacyReceipt, {
    digest: '73ebf8fbdfc184b81adb805b80e8d124ed9220d4eafbfb6c6e680340766a04c0',
    context: '15a5dbaf1bfc1ae60b5105d57b43c46da2075115245bec0e835c325ad7a1fa23',
  }), { status: 'valid', context: '15a5dbaf1bfc1ae60b5105d57b43c46da2075115245bec0e835c325ad7a1fa23' });
});

test('a clean verifier accepts the private resource budget boundary, not altered evidence or a retired profile', { timeout: 120_000 }, async t => {
  const work = await mkdtemp(join(tmpdir(), 'bagle-profile-'));
  t.after(() => rm(work, { recursive: true, force: true }));
  const publicDir = join(work, 'public');
  const policyFile = join(work, 'review.json');
  const evidenceFile = join(work, 'evidence.json');
  const { registry, review, binding, candidate, metrics } = await exchange(t, required('BAGLE_RESOURCE_RULE'),
    ['fixture', '--out', publicDir], async ({ next, input }) => {
      assert.deepEqual(await next(), { status: 'ready' });
      const keyBytes = await readFile(join(publicDir, 'verification-key.json'));
      // Pin the statement reviewed separately from the author's files. Only this test's fresh,
      // locally launched and trusted fixture is allowed to generate a key for its own setup.
      const definition = {
        ruleId: 'private-resource-budget', version: 1,
        sourceSha256: '2859df0e07c897eca81993e457b6c88b87b8542a8989dbbd0a56f07aef22c4f9',
        setupId: `ephemeral-${sha256(keyBytes)}`,
        publicInputs: [{ name: 'budgetUnits', min: '0', max: '4294967295' },
          { name: 'commitment', min: '0', max: '21888242871839275222246405745257275088548364400416034343698204186575808495616' }],
      };
      assert.deepEqual(await readJson(join(publicDir, 'definition.json')), definition);
      const candidate = { definition, keyBytes };
      const { ruleId, version } = definition;
      const review = { ruleId, version, reviewSha256: profileReviewDigest(candidate), state: 'active' };
      const registry = createProfileRegistry({ reviews: [review] });
      registry.register(candidate);
      const binding = registry.bind({ ruleId, version, scope });
      await writeFile(policyFile, JSON.stringify({ review, scope }));
      input.end(binding.contextSha256 + '\n');
      return { registry, review, binding, candidate, metrics: await next() };
    });

  assert.equal(metrics.status, 'proved');
  assert.equal(metrics.overBudgetRejected, true);
  assert.deepEqual((await readdir(publicDir)).sort(), ['definition.json', 'proof.json', 'public-inputs.json', 'verification-key.json']);
  const proof = await readJson(join(publicDir, 'proof.json'));
  const inputs = await readJson(join(publicDir, 'public-inputs.json'));
  assert.equal(inputs.budgetUnits, '4294967295');
  const bytes = registry.encodeEvidence(binding, inputs, proof);
  await writeFile(evidenceFile, bytes);
  const verifyFile = () => exec(process.execPath, [verifier, policyFile, publicDir, evidenceFile], { timeout: 15_000 });
  const { stdout } = await verifyFile();
  const result = JSON.parse(stdout);
  assert.equal(result.status, 'valid');
  assert.equal(result.contextSha256, binding.contextSha256);
  assert.equal(result.ledger, 'not_checked');
  t.diagnostic(JSON.stringify({ author: metrics, verifier: result }));

  const definitionFile = join(publicDir, 'definition.json');
  const keyFile = join(publicDir, 'verification-key.json');
  const originalDefinition = await readFile(definitionFile, 'utf8');
  const keyText = candidate.keyBytes.toString('utf8');
  const evidenceText = bytes.toString('utf8');
  for (const [file, original, altered, error] of [
    [definitionFile, originalDefinition, originalDefinition.replace('"min"', '"min":"0","min"'), /Duplicate public JSON member name/],
    [definitionFile, originalDefinition, originalDefinition.replace('"max"', '"\\u006dax"'), /Escaped public JSON member name/],
    [keyFile, keyText, keyText.replace('"protocol"', '"protocol":"groth16","protocol"'), /Duplicate public JSON member name/],
    [keyFile, keyText, keyText.replace('"protocol"', '"\\u0070rotocol"'), /Escaped public JSON member name/],
    [evidenceFile, evidenceText, evidenceText.replace('"budgetUnits"', '"budgetUnits":"0","budgetUnits"'), /Duplicate public JSON member name/],
    [evidenceFile, evidenceText, evidenceText.replace('"budgetUnits"', '"\\u0062udgetUnits"'), /Escaped public JSON member name/],
  ]) {
    assert.notEqual(altered, original);
    await writeFile(file, altered);
    await assert.rejects(verifyFile(), failure => error.test(failure.stderr) && failure.stdout === '');
    await writeFile(file, original);
  }

  for (const path of [policyFile, definitionFile]) {
    const source = await readFile(path, 'utf8');
    const changed = source.replace(/"version":\s*1\b/, '"version":1.00000000000000001');
    assert.notEqual(changed, source);
    assert.deepEqual(JSON.parse(changed), JSON.parse(source));
    await writeFile(path, changed);
    await assert.rejects(verifyFile(), failure => /canonical safe integer/.test(failure.stderr) && failure.stdout === '');
    await writeFile(path, source);
  }

  const { ruleId, version } = binding;
  const record = JSON.parse(bytes);
  const other = registry.bind({ ruleId, version, scope: { ...scope, sessionId: 'shift-4' } });
  await assert.rejects(registry.verify(bytes, other), /context mismatch/);
  const transplanted = registry.encodeEvidence(other, inputs, proof);
  await assert.rejects(registry.verify(transplanted, other), /Invalid proof profile proof/);
  await assert.rejects(registry.verify({ ...record, binding: { ...binding, version: 2 } }, binding), /context mismatch/);
  assert.throws(() => registry.bind({ ruleId, version: 2, scope }), /not reviewed/);
  for (const reserved of ['plurality-7-v1', 'lap-target-3-v1']) {
    const definition = { ...candidate.definition, ruleId: reserved };
    assert.throws(() => profileReviewDigest({ ...candidate, definition }), /Reserved proof profile identity/);
    assert.throws(() => registry.register({ ...candidate, definition }), /Reserved proof profile identity/);
    assert.throws(() => createProfileRegistry({ reviews: [{ ...review, ruleId: reserved }] }), /Reserved proof profile identity/);
    await writeFile(policyFile, JSON.stringify({ review: { ...review, ruleId: reserved }, scope }));
    await writeFile(definitionFile, JSON.stringify(definition));
    await assert.rejects(verifyFile(), failure =>
      /Reserved proof profile identity/.test(failure.stderr) && failure.stdout === '');
  }
  const alteredKey = JSON.parse(candidate.keyBytes);
  alteredKey.vk_alpha_1 = alteredKey.IC[0];
  const fresh = createProfileRegistry({ reviews: [review] });
  assert.throws(() => fresh.register({ ...candidate, keyBytes: Buffer.from(JSON.stringify(alteredKey)) }), /review mismatch/);
  assert.throws(() => fresh.register({ ...candidate, definition: { ...candidate.definition, setupId: 'wrong-setup' } }), /review mismatch/);
  assert.throws(() => fresh.register({ ...candidate, definition: {
    ...candidate.definition, publicInputs: [...candidate.definition.publicInputs].reverse(),
  } }), /review mismatch/);
  for (const wrong of ['-1', '4294967296', '01', 1]) {
    await assert.rejects(registry.verify({ ...record, publicInputs: { ...inputs, budgetUnits: wrong } }, binding), /out of range/);
  }
  await assert.rejects(registry.verify({ ...record, publicInputs: { ...inputs, budgetUnits: '4294967294' } }, binding), /Invalid proof profile proof/);
  assert.throws(() => registry.encodeEvidence(binding, { ...inputs, witness: 'private' }, proof), /public fields/);
  assert.throws(() => registry.encodeEvidence(binding, inputs, { ...proof, opening: 'private' }), /public fields/);
  await assert.rejects(registry.verify(Buffer.concat([Buffer.from('{"publicInputs":{},'), bytes.subarray(1)]), binding), /Duplicate public JSON member name/);
  await assert.rejects(registry.verify(Buffer.concat([bytes, Buffer.from('\n')]), binding), /not canonical/);
  const pending = registry.verify(record, binding);
  registry.retire(ruleId, version);
  await assert.rejects(pending, /retired/);
  await assert.rejects(registry.verify(bytes, binding), /retired/);
  assert.throws(() => registry.bind({ ruleId, version, scope }), /retired/);
  assert.throws(() => registry.register(candidate), /retired/);
  assert.throws(() => createProfileRegistry({ reviews: [{ ...review, state: 'retired' }] }).register(candidate), /retired/);
});
