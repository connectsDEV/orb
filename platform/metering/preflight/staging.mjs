import { readdir } from 'node:fs/promises';
import { artifactRoot, verifyArtifactBytes } from '../../local-artifacts.mjs';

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
