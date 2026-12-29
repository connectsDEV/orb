import { readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { checkCircuitArtifacts } from './policy.mjs';

try {
  if (process.argv.length !== 3) throw new Error('Usage: node platform/wallet/check-artifacts.mjs <local-circuits-directory>');
  const root = await realpath(process.argv[2]);
  const result = await checkCircuitArtifacts(async (path) => {
    const file = await realpath(join(root, path));
    const child = relative(root, file);
    if (!child || child === '..' || child.startsWith(`..${sep}`) || isAbsolute(child) || !(await stat(file)).isFile()) {
      throw new Error(`${path}: expected a local file inside the circuits directory.`);
    }
    return readFile(file);
  });
  console.log(`${result.checked} circuit/VK files match the published digest pins. ${result.reason}`);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
