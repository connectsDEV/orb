import { lstat } from 'node:fs/promises';
import { join, parse, resolve, sep } from 'node:path';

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

export async function requirePlainPath(path, directory) {
  const info = await lstat(path);
  if (info.isSymbolicLink()) throw new Error('Symbolic links and junctions are not allowed in artifact paths.');
  if (directory ? !info.isDirectory() : !info.isFile()) {
    throw new Error(`Expected an ordinary ${directory ? 'directory' : 'file'} in the artifact path.`);
  }
  if (!directory && info.nlink !== 1) throw new Error('Hard-linked artifact files are not allowed.');
  return info;
}

// Caller supplies an immutable local tree. Walk parent-first so a junction
// never leads to a lookup below its target.
export async function artifactRoot(input) {
  const root = localRoot(input);
  const disk = parse(root).root;
  let current = disk;
  await requirePlainPath(current, true);
  for (const name of root.slice(disk.length).split(sep).filter(Boolean)) {
    current = join(current, name);
    await requirePlainPath(current, true);
  }
  return root;
}
