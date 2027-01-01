import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { artifactRoot, requirePlainPath } from '../../local-artifacts.mjs';
import { inspectCompiled } from './compiled.mjs';
import { inspectModel } from './model.mjs';
import { reviewedCpuPlan } from './staging.mjs';

const modelFile = 'qwen2.5-0.5b-instruct-q5_k_m.gguf';
const promptFile = 'prompt.utf8';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

/** Compare the independently pinned prompt bytes in the exact trial layout. No model verification here. */
export async function inspectTrialPrompt(directory, expectedSha256) {
  if (typeof expectedSha256 !== 'string' || expectedSha256.length !== 64 || /[^0-9a-f]/.test(expectedSha256)) {
    throw new Error('Expected a trusted prompt SHA-256 pin.');
  }
  const root = await artifactRoot(directory);
  const names = await readdir(root);
  if (names.length !== 2 || !names.includes(modelFile) || !names.includes(promptFile)) {
    throw new Error('Unexpected trial inventory.');
  }
  const file = join(root, promptFile);
  const { size } = await requirePlainPath(file, false);
  if (size < 1 || size > 4096) throw new Error('Trial prompt must have 1–4096 bytes.');
  const bytes = await readFile(file);
  if ((bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) || bytes.includes(0) || !isUtf8(bytes)) {
    throw new Error('Trial prompt must be UTF-8 without a BOM or NUL.');
  }
  const digest = sha256(bytes);
  if (digest !== expectedSha256) throw new Error('Trial prompt digest mismatch.');
  return { bytes: size, sha256: digest };
}

/** Compare owner-supplied inputs from trusted, immutable local trees. Never launch or authorize a trial. */
export async function inspectTrial(compiledDirectory, trialDirectory, promptSha256, inventory) {
  const { nativeAdapter, cpuStaging, local } = inventory;
  const plan = reviewedCpuPlan(await readFile(new URL('./cpu.json', import.meta.url)));
  if (!isDeepStrictEqual(cpuStaging.manifest, plan)) throw new Error('Unreviewed trial CPU plan.');

  const prompt = await inspectTrialPrompt(trialDirectory, promptSha256);
  const compiled = await inspectCompiled(compiledDirectory, nativeAdapter);
  const model = plan.inputs.find(input => input.file === modelFile);
  const { templateSha256 } = await inspectModel(trialDirectory, model);
  const { worker, limits, trial } = plan;
  const [first, continuation] = trial.steps;
  const inputs = {
    schema: 'bagle/cpu-trial-inputs/v1', mode: 'isolated-synthetic-only',
    cpuPlanSha256: nativeAdapter.cpuPlanSha256, executableHash: local.executableHash,
    compiled: { manifestSha256: compiled.manifestSha256, adapterScopeSha256: compiled.adapterScopeSha256,
      revision: compiled.revision, target: compiled.target, artifactInventorySha256: sha256(JSON.stringify(compiled.files)) },
    model: { publisher: model.publisher, revision: model.revision, bytes: model.bytes, sha256: model.sha256, templateSha256 },
    prompt,
    worker,
    limits,
    trial: { tariff: trial.tariff, maximumStroops: trial.maximumStroops, schedule: [
      { action: 'first', authorizedCumulativeStroops: null, expected: first },
      { action: 'continue', authorizedCumulativeStroops: first.requiredCumulativeStroops, expected: continuation },
      { action: 'release', authorizedCumulativeStroops: continuation.requiredCumulativeStroops },
    ] },
  };
  return { status: 'trial-inputs-matched-not-authorized', inputs, receiptSha256: sha256(JSON.stringify(inputs)),
    holds: {
      tokenizer: 'exact ten input IDs not established',
      physicalObservation: 'independent native execution and runtime loading not observed',
      consent: 'separate explicit consent and run authority not established',
      egress: 'isolation and external egress denial not established',
    },
    mayAcquire: false, mayBuild: false, mayRun: false, mayDispatch: false };
}
