import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compareInputs } from './staging.mjs';
import { inspectCompiled, reviewedCompiledManifest } from './compiled.mjs';
import { test } from 'node:test';
import { checkPackage, inspectPackage, reviewedCpuPlan, reviewedPlan } from './index.mjs';
import { reconcile } from '../../service-evidence/reconcile.mjs';

test('rejects substituted scope and extra private fields without reflecting their values', () => {
  const plan = inspectPackage().local.parameters;
  const encode = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');
  assert.deepEqual(reviewedPlan(encode(plan)), plan);
  for (const changed of [{ ...plan, network: 'mainnet' }, { ...plan, service: { ...plan.service, prompt: 'sensitive' } }]) {
    assert.throws(() => reviewedPlan(encode(changed)), { message: 'Unreviewed offline plan.' });
  }
});

test('CPU preparation binds the reviewed inputs and pause without authorizing acquisition or execution', () => {
  const { manifest, mayAcquire, mayRun } = inspectPackage().cpuStaging;
  assert.equal(mayAcquire, false);
  assert.equal(mayRun, false);
  assert.equal(manifest.source.archiveSha256, null);
  assert.equal(manifest.source.localGitArchive.sha256, 'cfa9a91c5ca809465b2e8999949a51d257ae78c43cdd7bf33fabda8557d26f9e');
  assert.equal(manifest.inputs.reduce((total, item) => total + item.bytes, 0), 763613739);
  assert.equal(manifest.limits.logicalPositions, 128);
  assert.equal(manifest.limits.expectedPaddedPositions, 256);
  const encode = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');
  const [cmake, ...rest] = manifest.inputs;
  for (const change of [
    { inputs: [{ ...cmake, sha256: '0'.repeat(64) }, ...rest] },
    { inputs: rest },
    { inputs: [...manifest.inputs, cmake] },
    { source: { ...manifest.source, gitTree: manifest.source.revision } },
    { source: { ...manifest.source, localGitArchive: cmake } },
    { limits: { ...manifest.limits, logicalPositions: 256 } },
    { trial: { ...manifest.trial, steps: manifest.trial.steps.slice(1) } },
    { mayRun: true, prompt: 'private-marker' },
  ]) {
    assert.throws(() => reviewedCpuPlan(encode({ ...manifest, ...change })), { message: 'Unreviewed offline plan.' });
  }
  assert.throws(() => reviewedPlan(encode(manifest)), /Unreviewed/);
});

test('input comparison checks the full immutable layout before trusting any bytes', async t => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'private-marker-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pin = file => ({ file, bytes: 5, sha256: createHash('sha256').update(file).digest('hex') });
  const pins = { inputs: [pin('alpha')], source: { localGitArchive: pin('bravo') } };
  const first = join(root, 'alpha'), second = join(root, 'bravo');
  writeFileSync(first, 'alpha');
  await assert.rejects(compareInputs(root, pins), /inventory/);
  writeFileSync(second, 'bravo');
  assert.deepEqual(await compareInputs(root, pins), { matchedFiles: 2, totalBytes: 10 });
  writeFileSync(second, 'other');
  await assert.rejects(compareInputs(root, pins), /digest mismatch/);
  writeFileSync(second, 'bravo');
  writeFileSync(first, 'other');
  await assert.rejects(compareInputs(root, pins), /digest mismatch/);
  writeFileSync(second, 'shortened');
  await assert.rejects(compareInputs(root, pins), /size mismatch/);
  rmSync(second);
  mkdirSync(second);
  await assert.rejects(compareInputs(root, pins), /ordinary file/);
  rmSync(second, { recursive: true });
  linkSync(first, second);
  await assert.rejects(compareInputs(root, pins), /Hard-linked/);
  writeFileSync(join(root, 'private-marker'), 'never disclose');
  await assert.rejects(compareInputs(root, pins), /inventory/);
  for (const path of [root, join(root, 'private-marker-missing'), `${root}/../private-marker`]) {
    const result = spawnSync(process.execPath, [join(import.meta.dirname, 'index.mjs'), 'check-inputs', path], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /CPU staging refused/);
    assert.doesNotMatch(result.stderr, /private-marker/);
  }
});

test('compiled receipt inspection refuses unexpected files and unpinned manifests without reflecting them', async t => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'private-marker-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { nativeAdapter } = inspectPackage();
  await assert.rejects(inspectCompiled(root, nativeAdapter), /inventory/);
  const unreviewed = Buffer.from('{"status":"compiled-only","private":"private-marker"}');
  assert.throws(() => reviewedCompiledManifest(unreviewed), { message: 'Unreviewed compiled receipt.' });
  mkdirSync(join(root, 'notices'));
  for (const file of ['libc++.dll', 'libunwind.dll', 'orbit_cpu_meter_worker.exe', 'manifest.json']) {
    writeFileSync(join(root, file), unreviewed);
  }
  await assert.rejects(inspectCompiled(root, nativeAdapter), /Unreviewed compiled receipt/);
  const { status, stdout, stderr } = spawnSync(process.execPath, [join(import.meta.dirname, 'index.mjs'), 'check-compiled', root],
    { encoding: 'utf8' });
  assert.equal(status, 1);
  assert.equal(stdout, '');
  assert.match(stderr, /Compiled receipt refused/);
  assert.doesNotMatch(stderr, /private-marker/);
});

test('inspection separates the local byte closure from missing live inputs', () => {
  const report = inspectPackage();
  assert.equal(report.status, 'live-blocked');
  assert.equal(report.live.mayDispatch, false);
  assert.equal(report.nativeAdapter.mayRun, false);
  assert.deepEqual(report.nativeAdapter.compiledReceipt,
    { file: 'manifest.json', sha256: 'ac00d7803ba42933d619271bb57a827f2e93f68f00ec60ad9f211da160d40c0a' });
  assert.deepEqual(report.live.supportedEndpoints, []);
  assert.ok(report.live.blockers.some(({ id, missing }) => id === 'provider' && /incremental usage/.test(missing)));
  assert.ok(report.live.blockers.some(({ id, missing }) => id === 'consent-and-authority' && /separate provider-cost and testnet decisions/.test(missing)));
  assert.deepEqual(report.exposure, { externalAssets: '0', fees: '0', usd: '0' });
});

test('the joined fixture releases only its room’s route, reconciles pay and return, and neither signs nor collects unknown costs', async () => {
  const run = await checkPackage();
  const { funding, routing, payer, report, observations, observationsSha256 } = run.fixture;
  const [service, comparison] = routing.allocations;
  assert.equal(run.live.mayDispatch, false);
  assert.equal(service.observed.roomId, report.roomId);
  assert.notEqual(comparison.observed.roomId, report.roomId);
  assert.deepEqual(routing.allocations.map(({ observed }) => [observed.creditedStroops, observed.availableStroops, observed.releasedStroops]),
    [['150', '50', '100'], ['80', '80', '0']]);
  assert.equal(funding.releaseId, routing.evidence.find(row => row.kind === 'release').releaseId);
  assert.equal(funding.releaseEvidenceSha256, routing.evidence.find(row => row.kind === 'release').digest);
  assert.equal(routing.rpc.status, 'local-fixture-only');
  assert.equal(routing.rpc.ledgerInclusion, 'not-established');
  assert.equal(routing.rpc.preparationRevision, run.local.revision);
  assert.equal(routing.rpc.deposits, 2);
  assert.equal(routing.rpc.confirmedReleases, 1);
  assert(!JSON.stringify(run.fixture).includes('.sqlite'));
  assert.equal(funding.approvalDigest, report.approvalDigest);
  assert.deepEqual([payer.fundedStroops, payer.paidStroops, payer.returnedStroops], ['100', '41', '59']);
  const verified = reconcile(report, observations, observationsSha256);
  const { steps, trace } = run.fixture.workerEvidence;
  assert.deepEqual(steps.map(step => [
    step.promptIds, step.outputIds, step.decodeEntries, step.sampleEntries, step.requiredCumulativeStroops,
  ]), [[10, 2, 2, 2, 20], [0, 3, 3, 3, 35]]);
  assert.deepEqual(trace.filter(event => 'cumulativeStroops' in event).map(({ event, cumulativeStroops }) =>
    [event, cumulativeStroops]), [['paused', 20], ['authorized', 20], ['paused', 35], ['authorized', 35]]);
  assert.deepEqual([verified.charges.authorizedStroops, verified.charges.signedStroops, verified.charges.paidStroops, verified.charges.returnedStroops,
    verified.charges.heldStroops], ['41', null, '41', '59', '0']);
  assert.deepEqual(verified.attempts.map(({ increments, effect }) => [increments.map(row => row.cumulativeStroops), effect.status, effect.late]),
    [[['20', '35'], 'accepted', false], [['41'], 'rejected', true], [[null], 'not-submitted', true]]);
  assert.equal(verified.attempts[0].costs.providerReportedUsd, '0.348');
  assert.equal(verified.attempts[1].costs.providerReportedUsd, null);
  assert.deepEqual(verified.attempts.map(attempt => attempt.costs.collectibleUsd), [null, null, null]);
  const substituted = structuredClone(observations);
  substituted.book.returnEvidenceId = 'another-fixture-return';
  assert.throws(() => reconcile(report, substituted, observationsSha256), /Invalid or incomplete/);
});
