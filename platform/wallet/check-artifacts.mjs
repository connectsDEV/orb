import { lstat, readFile } from 'node:fs/promises';
import { dirname, join, parse, resolve, sep } from 'node:path';
import { checkCircuitArtifacts, CIRCUIT_DIGESTS } from './policy.mjs';

const windows = process.platform === 'win32';
const drive = /^[A-Za-z]:[/\\]/;
const windowsDevice = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i;

function localRoot(input) {
  const absoluteDrive = windows && drive.test(input);
  const tail = absoluteDrive ? input.slice(3) : input;
  const segments = tail.split(windows ? /[/\\]/ : /\//);
  if (!input || /^[/\\]{2}/.test(input) || input.startsWith('\\') ||
      (!windows && input.includes('\\')) || (windows && !absoluteDrive && input.startsWith('/')) ||
      /[:\0-\x1f]/.test(tail) || segments.includes('..') ||
      (windows && segments.some((name) => name !== '.' &&
        (/[<>"|?*]|[ .]$/.test(name) || windowsDevice.test(name))))) {
    throw new Error('Use a trusted local path without UNC, device, or parent components.');
  }
  const path = resolve(input);
  if ((windows ? !drive.test(path) : /^\/(?:dev|proc|sys)(?:\/|$)/.test(path))) {
    throw new Error('Use a trusted local path without UNC, device, or parent components.');
  }
  return path;
}

async function requirePlainPath(path, directory) {
  const info = await lstat(path);
  if (info.isSymbolicLink()) throw new Error('Symbolic links and junctions are not allowed in artifact paths.');
  if (directory ? !info.isDirectory() : !info.isFile()) {
    throw new Error(`Expected an ordinary ${directory ? 'directory' : 'file'} in the artifact path.`);
  }
  if (!directory && info.nlink !== 1) throw new Error('Hard-linked artifact files are not allowed.');
}

try {
  if (process.argv.length !== 3) throw new Error('Usage: node platform/wallet/check-artifacts.mjs <trusted-local-circuits-directory>');
  const root = localRoot(process.argv[2]);
  // Walk parent-first with no realpath/stat resolution. lstat only sees the
  // current component, so a junction never leads to a lookup below its target.
  const disk = parse(root).root;
  let current = disk;
  await requirePlainPath(current, true);
  for (const name of root.slice(disk.length).split(sep).filter(Boolean)) {
    current = join(current, name);
    await requirePlainPath(current, true);
  }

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
