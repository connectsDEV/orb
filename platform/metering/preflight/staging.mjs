import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { artifactRoot, requirePlainPath } from '../../local-artifacts.mjs';

// Inputs are the four entries from the reviewed plan, never a user manifest.
// Check the entire directory before streaming even one (potentially large) file.
export async function compareInputs(directory, inputs) {
  const root = await artifactRoot(directory);
  const names = new Set(await readdir(root));
  if (names.size !== inputs.length || inputs.some(input => !names.delete(input.file))) {
    throw new Error('Unexpected CPU staging inventory.');
  }
  for (const { file, bytes } of inputs) {
    const info = await requirePlainPath(join(root, file), false);
    if (info.size !== bytes) throw new Error('CPU input size mismatch.');
  }
  let totalBytes = 0;
  for (const { file, sha256, bytes } of inputs) {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(join(root, file))) hash.update(chunk);
    if (hash.digest('hex') !== sha256) throw new Error('CPU input digest mismatch.');
    totalBytes += bytes;
  }
  return { matchedFiles: inputs.length, totalBytes };
}
