import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { artifactRoot, requirePlainPath } from '../local-artifacts.mjs';
import { checkCircuitArtifacts, CIRCUIT_DIGESTS } from './policy.mjs';

try {
  if (process.argv.length !== 3) throw new Error('Usage: node platform/wallet/check-artifacts.mjs <trusted-local-circuits-directory>');
  const root = await artifactRoot(process.argv[2]);

  // Check the entire pinned layout before reading any file. This assumes the
  // owner keeps the reviewed staging tree immutable and egress denied.
  const checkedDirectories = new Set([root]);
  const paths = new Map();
  for (const artifact of Object.keys(CIRCUIT_DIGESTS)) {
    const file = join(root, artifact);
    const directory = dirname(file);
    if (!checkedDirectories.has(directory)) {
      await requirePlainPath(directory, true);
      checkedDirectories.add(directory);
    }
    await requirePlainPath(file, false);
    paths.set(artifact, file);
  }
  const result = await checkCircuitArtifacts((path) => readFile(paths.get(path)));
  console.log(`${result.checked} circuit/VK files match the published digest pins. ${result.reason}`);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
