import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { artifactRoot, verifyArtifactBytes } from '../../local-artifacts.mjs';

export const cpuPlanSha256 = '560e9900d59de9b1dbda408433323630049d630feb0208eff314f58655811c4a';

// Do not disclose even nested fields until the original offline plan matches.
export function reviewedJson(bytes, expected) {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes).replaceAll('\r\n', '\n');
  if (createHash('sha256').update(text).digest('hex') !== expected) throw new Error('Unreviewed offline plan.');
  return JSON.parse(text);
}

export function reviewedCpuPlan(bytes) {
  return reviewedJson(bytes, cpuPlanSha256);
}

// Check the entire reviewed inventory before streaming any large file.
// Compare the local Git archive as bytes, never extract it or run Git here.
export async function compareInputs(directory, manifest) {
  const inputs = [manifest.source.localGitArchive, ...manifest.inputs];
  const root = await artifactRoot(directory);
  const names = new Set(await readdir(root));
  if (names.size !== inputs.length || inputs.some(input => !names.delete(input.file))) {
    throw new Error('Unexpected CPU staging inventory.');
  }
  return { matchedFiles: inputs.length, totalBytes: await verifyArtifactBytes(root, inputs) };
}
