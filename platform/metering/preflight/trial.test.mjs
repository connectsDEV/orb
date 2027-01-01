import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { inspectPackage } from './index.mjs';
import { inspectTrial, inspectTrialPrompt } from './trial.mjs';

const model = 'qwen2.5-0.5b-instruct-q5_k_m.gguf';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const sample = Buffer.from([0x61, 0xc3, 0xa9, 0x0d, 0x0a]);

async function fixture(t) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'trial-inputs-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const trial = join(root, 'trial');
  const compiled = join(root, 'compiled');
  const prompt = join(trial, 'prompt.utf8');
  await mkdir(trial);
  await mkdir(compiled);
  await writeFile(join(trial, model), 'tiny fixture');
  await writeFile(prompt, sample);
  return { root, trial, compiled, prompt };
}

test('exact reviewed prompt bytes yield only the digest and byte count', async t => {
  const { trial, prompt } = await fixture(t);
  assert.deepEqual(await inspectTrialPrompt(trial, sha256(sample)), { bytes: 5, sha256: sha256(sample) });
  const trimmed = sample.subarray(0, 3);
  await assert.rejects(inspectTrialPrompt(trial, sha256(trimmed)), /prompt digest mismatch/);
  await assert.rejects(inspectTrialPrompt(trial, `${sha256(sample)}\n`), /trusted prompt SHA-256 pin/);
  for (const size of [1, 4096]) {
    const bytes = Buffer.alloc(size, 0x61);
    await writeFile(prompt, bytes);
    assert.deepEqual(await inspectTrialPrompt(trial, sha256(bytes)), { bytes: size, sha256: sha256(bytes) });
  }
});

test('a matching digest cannot admit invalid UTF-8, BOM, NUL or out-of-bounds bytes', async t => {
  const { trial, prompt } = await fixture(t);
  for (const bytes of [Buffer.from([0xed, 0xa0, 0x80]), Buffer.from([0xef, 0xbb, 0xbf, 0x61]), Buffer.from([0x61, 0])]) {
    await writeFile(prompt, bytes);
    await assert.rejects(inspectTrialPrompt(trial, sha256(bytes)), /UTF-8 without a BOM or NUL/);
  }
  for (const size of [0, 4097]) {
    const bytes = Buffer.alloc(size, 0x61);
    await writeFile(prompt, bytes);
    await assert.rejects(inspectTrialPrompt(trial, sha256(bytes)), /1–4096 bytes/);
  }
});

test('trial layout refuses missing or extra leaves, parent components and links', async t => {
  const { root, trial, prompt } = await fixture(t);
  const pin = sha256(sample);
  await assert.rejects(inspectTrialPrompt(`${trial}/../trial`, pin), /without.*parent components/);
  const junction = join(root, 'junction');
  await symlink(trial, junction, 'junction');
  await assert.rejects(inspectTrialPrompt(junction, pin), /Symbolic links and junctions/);
  const extra = join(trial, 'alternate');
  await writeFile(extra, sample);
  await assert.rejects(inspectTrialPrompt(trial, pin), /Unexpected trial inventory/);
  await rm(extra);
  await rm(prompt);
  await assert.rejects(inspectTrialPrompt(trial, pin), /Unexpected trial inventory/);
  const outside = join(root, 'outside');
  await writeFile(outside, sample);
  await link(outside, prompt);
  await assert.rejects(inspectTrialPrompt(trial, pin), /Hard-linked/);
});

test('check-trial cannot inherit a replacement model pin, trace schedule or unverified compiled receipt', async t => {
  const { trial, compiled } = await fixture(t);
  const inventory = inspectPackage();
  const pin = sha256(sample);
  for (const change of [
    manifest => Object.assign(manifest.inputs.find(input => input.file === model), {
      sha256: sha256('tiny fixture'), bytes: Buffer.byteLength('tiny fixture'), revision: 'local',
    }),
    manifest => { manifest.inputs.find(input => input.file === model).file = '../alternate.gguf'; },
    manifest => { manifest.trial.steps[0].requiredCumulativeStroops = 1; },
  ]) {
    const manifest = structuredClone(inventory.cpuStaging.manifest);
    change(manifest);
    await assert.rejects(inspectTrial(compiled, trial, pin, {
      ...inventory, cpuStaging: { ...inventory.cpuStaging, manifest },
    }), /Unreviewed trial CPU plan/);
  }
  await assert.rejects(inspectTrial(compiled, trial, pin, inventory), /Unexpected compiled inventory/);
});
