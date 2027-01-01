import { isAbsolute } from 'node:path';
import { inspectPackage } from '../metering/preflight/index.mjs';
import { inspectCompiled } from '../metering/preflight/compiled.mjs';
import { compareInputs } from '../metering/preflight/staging.mjs';
import { inspectTrial } from '../metering/preflight/trial.mjs';
import { fingerprint } from '../service-evidence/reconcile.mjs';

const digest = value => typeof value === 'string' && value.length === 64 && !/[^0-9a-f]/.test(value);

function requireMatch(condition, detail) {
  if (!condition) throw Object.assign(new Error(detail), { code: 'conflict' });
}

function inputs(review) {
  requireMatch(review.exercise === 'metered-play' && review.operator === 'Shipyard' &&
    Array.isArray(review.actions), 'Invalid metered-play review.');
  return review.meteredPlay ?? {};
}

function pinsFor({ local, cpuStaging, nativeAdapter }) {
  return {
    executableSha256: local.executableHash,
    sourceSha256: fingerprint(local.sources),
    locksSha256: fingerprint(local.dependencyLocks),
    configurationSha256: fingerprint(local.configuration),
    parametersSha256: local.parameterHash,
    cpuPlanSha256: cpuStaging.fileSha256,
    nativeAdapterSha256: nativeAdapter.scopeSha256,
    compiledManifestSha256: nativeAdapter.compiledReceipt.sha256,
  };
}

async function checkLocal(directory, label, read, blockers) {
  requireMatch(typeof directory === 'string' && isAbsolute(directory), `Expected a trusted local ${label} directory.`);
  try {
    return await read();
  } catch (error) {
    // Do not disclose local paths or prompt diagnostics from the artifact readers.
    requireMatch(error.code === 'ENOENT', `Reviewed ${label} evidence did not match.`);
    blockers.push(`Reviewed ${label} files are unavailable in the supplied local directory.`);
  }
}

/** #162: prepare and inspect locally, never run a worker, fixture, signer or network action. */
export async function prepare(review) {
  const scope = inputs(review);
  const inventory = inspectPackage();
  const pins = pinsFor(inventory);
  const packageSha256 = fingerprint(pins);
  const { cpuStaging, nativeAdapter, live } = inventory;
  const { manifest } = cpuStaging;
  const stagedFiles = [manifest.source.localGitArchive, ...manifest.inputs].map(({ file }) => file);
  const blockers = [];
  const artifacts = {};
  const { stagingDirectory, compiledDirectory, trialDirectory, promptSha256, trialReceiptSha256 } = scope;
  if (scope.packageSha256 === undefined) {
    blockers.push('Separately reviewed metering preflight package SHA-256 is missing; no private artifact directory inspected.');
  } else {
    requireMatch(scope.packageSha256 === packageSha256, 'Reviewed metering preflight package changed.');
  }
  requireMatch(promptSha256 === undefined || digest(promptSha256), 'Invalid private prompt SHA-256.');
  requireMatch(trialReceiptSha256 === undefined || digest(trialReceiptSha256), 'Invalid trial input receipt SHA-256.');

  if (!stagingDirectory) {
    blockers.push(`Provide the immutable CPU staging directory containing ${stagedFiles.join(', ')}.`);
  } else if (scope.packageSha256 !== undefined) {
    const staged = await checkLocal(stagingDirectory, 'CPU staging', () => compareInputs(stagingDirectory, manifest), blockers);
    if (staged) artifacts.staging = { status: 'inputs-and-local-source-matched', ...staged };
  }
  if (!compiledDirectory) blockers.push('Provide the immutable reviewed compiled receipt directory with manifest.json, the worker, runtime DLLs and notices.');
  if (!trialDirectory || !promptSha256) {
    blockers.push('Provide the owner-local immutable trial directory with qwen2.5-0.5b-instruct-q5_k_m.gguf and prompt.utf8, and a separately reviewed SHA-256 of the exact prompt bytes.');
  }

  if (scope.packageSha256 !== undefined && compiledDirectory) {
    if (trialDirectory && promptSha256) {
      const trial = await checkLocal(trialDirectory, 'CPU trial input',
        () => inspectTrial(compiledDirectory, trialDirectory, promptSha256, inventory), blockers);
      if (trial) {
        if (trialReceiptSha256 === undefined) {
          blockers.push('Separately review and pin the exact compiled, model and prompt input receipt before a native trial.');
        } else {
          requireMatch(trialReceiptSha256 === trial.receiptSha256, 'Reviewed CPU trial input receipt changed.');
        }
        artifacts.trial = { status: trial.status, receiptSha256: trial.receiptSha256 };
        artifacts.compiled = { status: 'compiled-only-bytes-matched', manifestSha256: trial.inputs.compiled.manifestSha256 };
      }
    }
    if (!artifacts.compiled) {
      const compiled = await checkLocal(compiledDirectory, 'compiled worker',
        () => inspectCompiled(compiledDirectory, nativeAdapter), blockers);
      if (compiled) artifacts.compiled = { status: compiled.status, manifestSha256: compiled.manifestSha256 };
    }
  }

  blockers.push(
    'Need a separately reviewed Windows x64 supervisor and independent observer for the exact trial: inherited network denial, resource and process-tree limits, verified image and runtime imports, private pipes and one-use journal.',
    'Exact ten input IDs and independently observed zero decode/sample calls while waiting for authorization, followed by measured continuation of the same native context, are not established by a byte check or inert replay.',
    ...live.blockers.map(({ missing }) => missing),
  );
  return { intents: review.actions, blockers, packageSha256, pins, artifacts };
}

/** Normalize only the retained inert output of the existing `check` boundary. */
export function observe(review, records) {
  inputs(review);
  requireMatch(Array.isArray(records) && records.length <= 1, 'Expected one retained offline metering cut or none.');
  if (!records.length) return { missing: ['offline-metering-cut'] };
  const { status, local, fixture } = records[0] ?? {};
  requireMatch(status === 'offline-fixture-checked-live-blocked' && local?.source === 'synthetic-offline' && fixture,
    'Expected the original synthetic metering preflight output.');
  return { local, fixture, missing: [] };
}

/** Independent pins can corroborate the offline replay, never provider settlement or inclusion. */
export async function audit(review, observations, independent) {
  const scope = inputs(review);
  const expected = 'Independent replay of the retained synthetic route, worker, game and payer cut';
  const external = { claim: 'testnet-metered-play', status: 'held',
    expected: 'Measured native continuation and game acknowledgment, routed Testnet inclusion and return, and attributable itemized payer settlement',
    actual: 'Not established by this preparation-only driver', sources: [] };
  const held = actual => ({ verified: false, claims: [{ claim: 'offline-replay', status: 'held', expected, actual, sources: [] }, external] });
  const trusted = independent?.meteredPlay;
  if (!observations?.fixture || !trusted || !scope.packageSha256) {
    return held('Missing original offline cut, reviewed package pin or independent replay and payer pins');
  }
  const { replaySha256, observationsSha256, statementSha256 } = trusted;
  requireMatch([replaySha256, observationsSha256, statementSha256].every(digest), 'Invalid independent offline metering pins.');
  const { local, fixture } = observations;
  requireMatch(scope.packageSha256 === fingerprint(pinsFor(inspectPackage())) && local?.source === 'synthetic-offline' &&
    observationsSha256 === fixture.observationsSha256 && statementSha256 === fixture.statementSha256,
  'Independent metering package, observations or payer pin changed.');
  const { replay } = await import('../metering/preflight/replay.mjs');
  let result;
  try {
    // replay calls comparePayer against the same separately checked pins, and joins the
    // original unsigned route cut and both worker measurements to the service evidence.
    result = replay({ local, fixture }, replaySha256);
  } catch {
    requireMatch(false, 'Offline route, worker, game or itemized payer evidence did not reconcile.');
  }
  return { verified: false, claims: [{
    claim: 'offline-replay', status: 'matched-synthetic', expected,
    actual: { paidTestStroops: result.paidStroops, returnedTestStroops: result.returnedStroops,
      pricing: result.pricing, collectibleUsd: result.collectibleUsd },
    sources: [replaySha256, observationsSha256, statementSha256],
  }, external] };
}
