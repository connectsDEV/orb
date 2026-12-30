import { createHash } from 'node:crypto';
import { lstat, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';

const maxBytes = 32 * 1024 * 1024;
const blockSize = 512;
const utf8 = new TextDecoder('utf-8', { fatal: true });

async function readRegular(path, limit) {
  const file = await lstat(path);
  if (!file.isFile() || file.size > limit) throw new Error(`Invalid package artifact: ${path}`);
  return readFile(path);
}

function checkNpmReport(report, expected, archive) {
  const paths = new Set(report.files.map(file => file.path));
  if (paths.size !== expected.size || report.files.length !== expected.size ||
      report.files.some(({ path, size }) => size !== expected.get(path)?.length)) {
    throw new Error('npm pack report inventory differs from package.json files');
  }
  const sha1 = createHash('sha1').update(archive).digest('hex');
  const integrity = `sha512-${createHash('sha512').update(archive).digest('base64')}`;
  if (report.size !== archive.length || report.shasum !== sha1 || report.integrity !== integrity) {
    throw new Error('npm pack report digests differ from tarball');
  }
}

// npm packs regular USTAR members under package/. No links, extensions,
// duplicate entries, or extra payloads are needed for this exact inventory.
function checkTar(archive, expected) {
  const tar = gunzipSync(archive, { maxOutputLength: maxBytes });
  for (let offset = 0; offset + blockSize <= tar.length;) {
    const header = tar.subarray(offset, offset + blockSize);
    if (header[0] === 0) {
      if (expected.size !== 0 || tar.length - offset < 2 * blockSize ||
          (tar.length - offset) % blockSize !== 0 || tar.subarray(offset).some(Boolean)) break;
      return;
    }
    const sizeField = header.toString('ascii', 124, 136).replace(/[\0 ]+$/u, '');
    const checksum = header.toString('ascii', 148, 156).replace(/[\0 ]+$/u, '');
    let sum = 8 * 32;
    for (let i = 0; i < blockSize; ++i) if (i < 148 || i >= 156) sum += header[i];
    if (!/^[0-7]+$/u.test(sizeField) || !/^[0-7]+$/u.test(checksum) || sum !== Number.parseInt(checksum, 8) ||
        header.toString('ascii', 257, 263) !== 'ustar\0' || ![0, 48].includes(header[156]) || header[345] !== 0) break;
    const name = utf8.decode(header.subarray(0, 100)).split('\0', 1)[0];
    const size = Number.parseInt(sizeField, 8);
    const bytes = name.startsWith('package/') ? expected.get(name.slice('package/'.length)) : undefined;
    const start = offset + blockSize;
    if (!bytes || bytes.length !== size || !tar.subarray(start, start + size).equals(bytes)) {
      throw new Error(`Packed file missing, extra, duplicated, or changed: ${JSON.stringify(name)}`);
    }
    expected.delete(name.slice('package/'.length));
    offset = start + Math.ceil(size / blockSize) * blockSize;
    if (tar.subarray(start + size, offset).some(Boolean)) break;
  }
  throw new Error('Malformed or incomplete npm tarball');
}

export async function verifyKitPack(selected, unpackedDirectory, packDirectory) {
  const source = new Map(selected.map(({ path, bytes }) => [path, bytes]));
  const packageBytes = source.get('kit/package.json');
  const manifest = JSON.parse(utf8.decode(packageBytes));
  if (manifest.private !== true || !Array.isArray(manifest.files)) throw new Error('Expected a private package with an explicit files list');
  const expected = new Map([['package.json', packageBytes]]);
  for (const path of manifest.files) {
    const bytes = source.get(`kit/${path}`);
    if (typeof path !== 'string' || expected.has(path) || !bytes) throw new Error('Invalid package.json files inventory');
    expected.set(path, bytes);
  }
  // npm can omit extra skills that a source-based agent would still discover.
  for (const root of [unpackedDirectory, join(unpackedDirectory, 'kit')]) {
    for (const name of ['.agents', '.claude']) {
      const directory = join(root, name);
      let info;
      try { info = await lstat(directory); }
      catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      if (!info.isDirectory() || (await readdir(directory)).some(item => item.toLowerCase() === 'skills')) {
        throw new Error(`Unexpected project skill root: ${directory}`);
      }
    }
  }
  const skills = join(unpackedDirectory, 'kit', 'skills');
  if (!(await lstat(skills)).isDirectory()) throw new Error('Expected a regular Kit skills directory');
  const dirs = await readdir(skills, { withFileTypes: true });
  if (dirs.length !== 1 || dirs[0].name !== 'bagle-game-kit' || !dirs[0].isDirectory()) {
    throw new Error('Unexpected Kit skill directory');
  }
  const skillFiles = await readdir(join(skills, dirs[0].name), { withFileTypes: true });
  if (skillFiles.length !== 1 || skillFiles[0].name !== 'SKILL.md' || !skillFiles[0].isFile() ||
      !expected.has('skills/bagle-game-kit/SKILL.md')) throw new Error('Unexpected Kit skill contents');
  for (const [path, bytes] of expected) {
    const unpacked = await readRegular(join(unpackedDirectory, 'kit', path), bytes.length);
    if (!unpacked.equals(bytes)) throw new Error(`Unpacked file differs from verified source: ${path}`);
  }
  return verifyNpmPack(manifest, expected, packDirectory);
}

export async function verifyNpmPack(manifest, expected, packDirectory) {
  if (!(await lstat(packDirectory)).isDirectory()) throw new Error('Pack output must be a real private directory');
  const reports = JSON.parse(utf8.decode(await readRegular(join(packDirectory, 'pack.json'), maxBytes)));
  const report = reports?.[manifest.name];
  if (!report || Object.keys(reports).length !== 1 || manifest.name !== report.name ||
      manifest.version !== report.version || !Array.isArray(report.files) || typeof report.filename !== 'string' ||
      !/^[a-z0-9][a-z0-9._-]*\.tgz$/iu.test(report.filename)) throw new Error('Invalid npm pack --json report');
  const names = await readdir(packDirectory);
  if (names.length !== 2 || !names.includes(report.filename)) throw new Error('Unexpected or missing private package outputs');
  const archive = await readRegular(join(packDirectory, report.filename), maxBytes);
  checkNpmReport(report, expected, archive);
  checkTar(archive, expected);
  return { filename: report.filename, sha256: createHash('sha256').update(archive).digest('hex') };
}
