import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createLapRuleRegistry, createProfileRegistry, lapRuleReviewDigest, parsePublicProfileJson, profileReviewDigest } from '@bagle/proof-profiles';

const exec = promisify(execFile);
const verifier = fileURLToPath(new URL('./verify-lap.mjs', import.meta.url));
const challenge = { scope: { projectId: 'synthetic-kart', buildId: '1'.repeat(64), eventId: 'target-laps',
  sessionId: 'heat-1', networkId: 'local' }, trackId: 'test-track', driverSlot: 'seat-1', kartId: 'kart-1', thresholdMs: '90000' };
const laps = [29513, 28826, 31661].map(ms => ({ ms, completed: true }));
const commitmentFields = ['lap1Commitment', 'lap2Commitment', 'lap3Commitment'];
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const json = async path => parsePublicProfileJson(await readFile(path));

async function exchange(t, executable, setup, visit) {
  const child = spawn(executable, ['prove', '--out', setup], { windowsHide: true, signal: t.signal,
    stdio: ['pipe', 'pipe', 'pipe'], env: { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP,
      TMP: process.env.TMP, GOMAXPROCS: '4' } });
  const closed = once(child, 'close');
  closed.catch(() => {});
  let leakedDiagnostics = false;
  child.stderr.on('data', () => { leakedDiagnostics = true; });
  child.stdin.on('error', error => child.stdout.destroy(error));
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const iterator = lines[Symbol.asyncIterator]();
  const next = async () => {
    const { value, done } = await iterator.next();
    assert.ok(!done && value.length <= 16384, 'Expected a bounded public response');
    return JSON.parse(value);
  };
  const send = payload => {
    child.stdin.write(JSON.stringify(payload) + '\n');
    return next();
  };
  try {
    const result = await visit(next, send);
    child.stdin.end();
    assert.equal((await iterator.next()).done, true, 'Unexpected extra prover output');
    assert.deepEqual(await closed, [0, null]);
    assert.equal(leakedDiagnostics, false, 'The prover must not emit diagnostics on stderr');
    return result;
  } finally {
    lines.close();
    child.stdin.destroy();
    child.kill();
  }
}

test('private lap requests reject duplicate or aliased members without producing evidence', { timeout: 30_000 }, async t => {
  const executable = process.env.BAGLE_LAP_RULE || assert.fail('Set BAGLE_LAP_RULE as documented.');
  const dir = await mkdtemp(join(tmpdir(), 'bagle-lap-input-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const validRequest = JSON.stringify({ binding: '1'.repeat(64), thresholdMs: 90000, laps });
  const cases = [
    ['duplicate-threshold', '"thresholdMs":90000', '"thresholdMs":89999,"thresholdMs":90000'],
    ['case-alias-threshold', '"thresholdMs":90000', '"ThresholdMS":90000'],
    ['escaped-threshold', '"thresholdMs":90000', '"\\u0074hresholdMs":90000'],
    ['duplicate-split', '"ms":29513', '"ms":4294967296,"ms":29513'],
    ['case-alias-completion', '"completed":true', '"completed":false,"Completed":true'],
    ['escaped-completion', '"completed":true', '"\\u0063ompleted":true'],
  ];
  for (const [name, original, ambiguous] of cases) {
    await t.test(name, async () => {
      const child = exec(executable, ['prove', '--out', join(dir, name)], { timeout: 10_000, signal: t.signal,
        windowsHide: true, env: { ...process.env, GOMAXPROCS: '4' } });
      child.child.stdin.on('error', () => {});
      child.child.stdin.end(validRequest.replace(original, ambiguous) + '\n');
      await assert.rejects(child, error => {
        assert.equal(error.code, 1);
        assert.equal(error.stderr.trim(), 'invalid private lap request');
        const lines = error.stdout.trim().split('\n');
        assert.equal(lines.length, 1, 'Expected only the setup response, not a proof');
        assert.equal(JSON.parse(lines[0]).status, 'ready');
        return true;
      });
    });
  }
});

// This fixture deliberately approves only the known local helper's ephemeral setup. A consumer
// of externally supplied evidence must receive its review through a separate trusted channel.
test('reserved three-lap equality verifies independently without splits; invalid proofs and transplants are denied', { timeout: 90_000 }, async t => {
  const executable = process.env.BAGLE_LAP_RULE || assert.fail('Set BAGLE_LAP_RULE as documented.');
  const dir = await mkdtemp(join(tmpdir(), 'bagle-lap-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const setup = join(dir, 'setup');
  const definitionFile = join(setup, 'definition.json');
  const keyFile = join(setup, 'verification-key.json');
  const policyFile = join(dir, 'policy.json');
  const evidenceFile = join(dir, 'evidence.json');
  const { candidate, review, registry, binding, setupStats, response } = await exchange(t, executable, setup, async (next, send) => {
    const setupStats = await next();
    assert.equal(setupStats.status, 'ready');
    assert.deepEqual((await readdir(setup)).sort(), ['definition.json', 'verification-key.json']);
    const candidate = { definition: await json(definitionFile), keyBytes: await readFile(keyFile) };
    const review = { ruleId: 'lap-target-3-v1', version: 1, state: 'active', reviewSha256: lapRuleReviewDigest(candidate) };
    const registry = createLapRuleRegistry({ ...candidate, review });
    const binding = registry.bind(challenge);
    const request = { binding: binding.contextSha256, thresholdMs: 90000, laps };
    const response = await send(request);
    const repeated = await send(request);
    assert.equal(response.status, 'proved');
    assert.equal(repeated.status, 'proved');
    assert.deepEqual(Object.keys(response).sort(), ['goSysBytes', 'nativeVerifyMs', 'proof', 'proveMs', 'publicInputs', 'status']);
    assert.deepEqual(Object.keys(response.publicInputs), ['thresholdMs', ...commitmentFields]);
    assert.equal(response.publicInputs.thresholdMs, '90000');
    for (const field of commitmentFields) {
      assert.notEqual(repeated.publicInputs[field], response.publicInputs[field]);
    }
    for (const [name, change] of [
      ['one millisecond over', { laps: laps.with(2, { ms: 31662, completed: true }) }],
      ['unfinished lap', { laps: laps.with(1, { ...laps[1], completed: false }) }],
      ['DNF with two crossings', { laps: laps.slice(0, 2) }],
      ['zero duration', { laps: laps.with(1, { ms: 0, completed: true }) }],
      ['negative duration', { laps: laps.with(0, { ms: -1, completed: true }) }],
      ['four crossings', { laps: [...laps, laps[0]] }],
      ['duration outside uint32', { laps: laps.with(1, { ms: 4294967296, completed: true }) }],
      ['threshold outside uint32', { thresholdMs: 4294967296 }],
      ['wrapped sum would equal the threshold', { laps: [4294967295, 1, 90000].map(ms => ({ ms, completed: true })) }],
    ]) {
      const denied = await send({ ...request, ...change });
      assert.deepEqual(Object.keys(denied), ['status'], name);
      assert.equal(denied.status, 'rejected', name);
    }
    return { candidate, review, registry, binding, setupStats, response };
  });

  const { publicInputs, proof, proveMs, nativeVerifyMs, goSysBytes } = response;
  const evidence = registry.encodeEvidence(challenge, publicInputs, proof);
  const publicRecord = JSON.parse(evidence);
  assert.deepEqual(Object.keys(publicRecord), ['format', 'binding', 'publicInputs', 'proof']);
  const policy = JSON.stringify({ review, challenge });
  await writeFile(policyFile, policy);
  await writeFile(evidenceFile, evidence);
  const verifyFile = () => exec(process.execPath, [verifier, policyFile, setup, evidenceFile], { timeout: 15_000 });
  const { stdout } = await verifyFile();
  const result = JSON.parse(stdout);
  assert.equal(result.status, 'valid');
  assert.equal(result.contextSha256, binding.contextSha256);
  assert.equal(result.ledger, 'not_checked');
  t.diagnostic(JSON.stringify({ setup: setupStats, prover: { proveMs, nativeVerifyMs, goSysBytes,
    proofBytes: Buffer.byteLength(JSON.stringify(proof)) }, verifier: result,
  withinLocalTargets: { prove: proveMs <= 60_000, verify: result.verificationMs <= 2_000,
    verifierRss: result.verifierPeakKiB <= 2 * 1024 * 1024 } }));

  const generic = createProfileRegistry({ reviews: [] });
  assert.throws(() => profileReviewDigest(candidate), /Reserved proof profile identity/);
  assert.throws(() => generic.register(candidate), /Reserved proof profile identity/);
  assert.throws(() => createProfileRegistry({ reviews: [review] }), /Reserved proof profile identity/);
  assert.throws(() => lapRuleReviewDigest({ ...candidate, definition: {
    ...candidate.definition, sourceSha256: '0'.repeat(64),
  } }), /Wrong reserved lap profile definition/);

  // Even with a compatible public schema and key, another rule has a different context.
  const otherCandidate = { ...candidate, definition: { ...candidate.definition, ruleId: 'test-lap-profile-transplant' } };
  const otherReview = { ...review, ruleId: otherCandidate.definition.ruleId, reviewSha256: profileReviewDigest(otherCandidate) };
  const otherRegistry = createProfileRegistry({ reviews: [otherReview] });
  otherRegistry.register(otherCandidate);
  const otherBinding = otherRegistry.bind({ ruleId: otherReview.ruleId, version: 1, scope: binding.scope });
  await assert.rejects(otherRegistry.verify(otherRegistry.encodeEvidence(otherBinding, publicInputs, proof), otherBinding),
    /Invalid proof profile proof/);
  for (const [name, value] of [['trackId', 'test-track-2'], ['driverSlot', 'seat-2'], ['kartId', 'kart-2'], ['thresholdMs', '90001']]) {
    await assert.rejects(registry.verify(evidence, { ...challenge, [name]: value }), /context mismatch/);
  }
  for (const name of ['eventId', 'sessionId', 'projectId', 'buildId']) {
    const changed = name === 'buildId' ? '2'.repeat(64) : 'changed';
    await assert.rejects(registry.verify(evidence, { ...challenge, scope: { ...challenge.scope, [name]: changed } }), /context mismatch/);
  }
  await assert.rejects(registry.verify(evidence, { ...challenge, scope: { ...challenge.scope, networkId: 'other' } }), /Invalid offline lap challenge/);
  await assert.rejects(registry.verify({ ...publicRecord, publicInputs: { ...publicInputs, thresholdMs: '90001' } }, challenge), /expected challenge/);
  for (const thresholdMs of ['-1', '2', '4294967296', '090000', 90000]) {
    await assert.rejects(registry.verify({ ...publicRecord, publicInputs: { ...publicInputs, thresholdMs } }, challenge), /out of range/);
  }
  await assert.rejects(registry.verify({ ...publicRecord, publicInputs: { ...publicInputs, openings: [] } }, challenge), /public fields/);
  assert.throws(() => registry.encodeEvidence(challenge, { ...publicInputs, laps }, proof), /public fields/);

  const denied = () => assert.rejects(verifyFile(), error => error.code === 1 && error.stdout === '' && error.stderr.trim() === 'Lap proof denied.');
  const encoded = record => JSON.stringify(record) + '\n';
  for (const altered of [
    { ...publicRecord, publicInputs: { ...publicInputs, lap2Commitment: publicInputs.lap1Commitment } },
    { ...publicRecord, binding: { ...binding, version: 2 } },
    { ...publicRecord, binding: { ...binding, ruleId: 'private-resource-budget' } },
  ]) {
    await writeFile(evidenceFile, encoded(altered));
    await denied();
  }
  for (const other of [
    { ...challenge, trackId: 'test-track-2' }, { ...challenge, driverSlot: 'seat-2' }, { ...challenge, thresholdMs: '90001' },
  ]) {
    await writeFile(policyFile, JSON.stringify({ review, challenge: other }));
    const transplant = registry.encodeEvidence(other, { ...publicInputs, thresholdMs: other.thresholdMs }, proof);
    await writeFile(evidenceFile, transplant);
    await denied();
  }

  await writeFile(evidenceFile, evidence);
  await writeFile(policyFile, policy);
  const wrongKey = JSON.parse(candidate.keyBytes);
  wrongKey.vk_alpha_1 = wrongKey.IC[0];
  const keyBytes = Buffer.from(JSON.stringify(wrongKey));
  const wrongSetup = { ...candidate.definition, setupId: `ephemeral-${sha256(keyBytes)}` };
  await writeFile(definitionFile, JSON.stringify(wrongSetup));
  await writeFile(keyFile, keyBytes);
  await denied();
  await writeFile(keyFile, candidate.keyBytes);
  await writeFile(definitionFile, JSON.stringify(candidate.definition));

  registry.retire();
  await assert.rejects(registry.verify(evidence, challenge), /retired/);
  await writeFile(policyFile, JSON.stringify({ review: { ...review, state: 'retired' }, challenge }));
  await denied();
});
