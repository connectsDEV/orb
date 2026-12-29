import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { extname, join, parse, resolve, sep } from 'node:path';
import {
  ReleaseError, candidateManifest, diff, executionRequirements, filePath, prepareRelease,
  projectManifest, record, releaseDefaults, scopeOf, sha256,
} from './release-policy.mjs';

export const releaseTargets = Object.freeze(['self', 'cloudflare', 'managed']);

const roomProtocol = 'bagle/room/v2';
const descriptorName = 'bagle.json';
const descriptorLimit = 64 * 1024;
const placeholderDigest = '0'.repeat(64);
const entry = 'server.mjs';
const preview = 'index.html';
const extensions = new Set(['.js', '.mjs', '.html', '.css', '.svg', '.png', '.jpg', '.jpeg', '.webp', '.woff2']);
const excludedPart = /^(?:node_modules|bower_components)$|(?:^|[._-])(?:config|env|secret|secrets|key|keys|credential|credentials)(?:[._-]|$)/;
const windows = process.platform === 'win32';
const drive = /^[A-Za-z]:[/\\]/;
const device = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i;
const readFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const invalidRoot = 'Use a trusted local project directory without links, UNC, device, or parent components.';
const invalidDescriptor = 'Invalid bagle.json; use a UTF-8 JSON descriptor of at most 64 KiB with unique, supported fields.';
const invalidFiles = 'Invalid project file list. Check the server entry, public preview HTML, unique paths, visibility and size of the listed build files.';
const invalidBase = 'Invalid release baseline.';
const boundChanged = 'Project directory or bagle.json changed; restart MCP.';
const projectChanged = 'Project directory or bagle.json changed; review it and try again.';
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export class ProjectError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ProjectError';
  }
}

function requireProject(condition, message) {
  if (!condition) throw new ProjectError(message);
}

function validate(message, read) {
  try {
    return read();
  } catch (error) {
    if (error instanceof ReleaseError) throw new ProjectError(message);
    throw error;
  }
}

function cancel(signal) {
  requireProject(!signal?.aborted, 'Project inspection cancelled.');
}

function localRoot(input) {
  requireProject(typeof input === 'string' && input.length > 0, invalidRoot);
  const absoluteDrive = windows && drive.test(input);
  const segments = (absoluteDrive ? input.slice(3) : input).split(windows ? /[/\\]/ : /\//);
  requireProject(!/^[/\\]{2}/.test(input) && !input.startsWith('\\') &&
    (windows ? absoluteDrive || !input.startsWith('/') : !input.includes('\\')) &&
    segments.every(name => name !== '..' && !/[:\0-\x1f]/.test(name) && (!windows ||
      name === '.' || (!/[<>"|?*]|[ .]$/.test(name) && !device.test(name)))), invalidRoot);
  const root = resolve(input);
  requireProject(windows ? drive.test(root) : !/^\/(?:dev|proc|sys)(?:\/|$)/.test(root), invalidRoot);
  return root;
}

async function inspectPath(path, message, optional = false) {
  try {
    return await lstat(path, { bigint: true });
  } catch (error) {
    if (optional && error.code === 'ENOENT') return null;
    throw new ProjectError(message);
  }
}

function sameIdentity(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs;
}

function sameFile(a, b) {
  return a === null || b === null ? a === b : b.isFile() && b.nlink === 1n && sameIdentity(a, b) &&
    a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

async function directoryAt(path, message, expected) {
  const info = await inspectPath(path, message);
  requireProject(info.isDirectory() && !info.isSymbolicLink() && (!expected || sameIdentity(info, expected)), message);
  return info;
}

async function openRoot(input) {
  const root = localRoot(input);
  const disk = parse(root).root;
  const directories = new Map();
  let path = disk;
  directories.set(path, await directoryAt(path, invalidRoot));
  for (const name of root.slice(disk.length).split(sep).filter(Boolean)) {
    path = join(path, name);
    directories.set(path, await directoryAt(path, invalidRoot));
  }
  return { root, directories, descriptor: join(root, descriptorName) };
}

async function checkRoot(project, message) {
  for (const [path, expected] of project.directories) await directoryAt(path, message, expected);
}

function regular(info, limit, message) {
  requireProject(info?.isFile() && !info.isSymbolicLink() && info.nlink === 1n &&
    info.size > 0n && info.size <= BigInt(limit), message);
  return Number(info.size);
}

// The staging tree is owner-trusted and must remain immutable during a request.
// Check lstat and the opened handle; do not trust paths, links or size hints alone.
async function readChecked(path, info, buffer, signal, message, consume) {
  try {
    requireProject(sameFile(info, await inspectPath(path, message)), message);
    cancel(signal);
    const handle = await open(path, readFlags);
    try {
      requireProject(sameFile(info, await handle.stat({ bigint: true })), message);
      const size = Number(info.size);
      for (let offset = 0; offset < size;) {
        cancel(signal);
        const start = consume ? 0 : offset;
        const { bytesRead } = await handle.read(buffer, start, Math.min(buffer.length - start, size - offset), offset);
        requireProject(bytesRead > 0, message);
        consume?.(bytesRead);
        offset += bytesRead;
      }
      requireProject(sameFile(info, await handle.stat({ bigint: true })), message);
      requireProject(sameFile(info, await inspectPath(path, message)), message);
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (error instanceof ProjectError) throw error;
    throw new ProjectError(message);
  }
}

async function captureDescriptor(project, signal, pinned) {
  const message = pinned ? boundChanged : invalidDescriptor;
  const info = await inspectPath(project.descriptor, message, true);
  if (pinned) requireProject(sameFile(pinned.info, info), message);
  if (!info) return { info, bytes: null };
  const bytes = Buffer.allocUnsafe(regular(info, descriptorLimit, message));
  await readChecked(project.descriptor, info, bytes, signal, message);
  if (pinned) requireProject(bytes.equals(pinned.bytes), message);
  return { info, bytes };
}

function descriptorJSON(bytes) {
  let source, value;
  try {
    source = decoder.decode(bytes);
    value = JSON.parse(source);
  } catch {
    throw new ProjectError(invalidDescriptor);
  }
  // JSON.parse validates syntax but accepts duplicate keys. Scan its valid token
  // stream separately to detect duplicates, including differently escaped keys.
  const containers = [];
  let previous;
  for (const [token] of source.matchAll(/"(?:[^"\\]|\\[\s\S])*"|[{}\[\]:]/g)) {
    if (token === '{') containers.push(new Set());
    else if (token === '[') containers.push(null);
    else if (token === '}' || token === ']') containers.pop();
    else if (token === ':') {
      const key = JSON.parse(previous);
      const keys = containers.at(-1);
      requireProject(!keys.has(key), invalidDescriptor);
      keys.add(key);
    }
    previous = token;
  }
  return value;
}

function definitionFor(target, entry, preview) {
  return projectManifest({ runtime: target === 'self' ? 'tenant-vm' : 'managed-js', entry, preview });
}

function publicScope({ tenantId, gameId }) {
  return { tenantId, gameId };
}

function assetPath(path, message) {
  validate(message, () => filePath(path));
  requireProject(extensions.has(extname(path)) && !path.split('/').some(part => excludedPart.test(part)), message);
  return path;
}

function orderedFiles(files) {
  return files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

function fileVersion(files) {
  // The controller normalizes records to bytes/hash/path/visibility. The
  // author version instead hashes sorted records in this exact key order.
  return sha256(JSON.stringify(files.map(({ path, visibility, bytes, sha256 }) => ({ path, visibility, bytes, sha256 }))));
}

function readBase(base, scope, destination) {
  if (base === null) return null;
  return validate(invalidBase, () => {
    record(base, ['target', 'scope', 'definition', 'manifest', 'id']);
    requireProject(releaseTargets.includes(base.target), invalidBase);
    const baseScope = scopeOf(base.scope);
    const definition = projectManifest(base.definition);
    requireProject(baseScope.key === scope.key &&
      JSON.stringify(definition) === JSON.stringify(definitionFor(base.target, destination.entry, destination.preview)), invalidBase);
    const prepared = prepareRelease(scope, definition, base.manifest, null);
    requireProject(prepared.manifest.dependencies.length === 0, invalidBase);
    for (const file of prepared.manifest.files) assetPath(file.path, invalidBase);
    requireProject(prepared.id === base.id && prepared.manifest.version === fileVersion(prepared.manifest.files), invalidBase);
    return { target: base.target, scope: publicScope(baseScope), definition, manifest: prepared.manifest, id: prepared.id };
  });
}

function readDescriptor(bytes) {
  const value = descriptorJSON(bytes);
  validate(invalidDescriptor, () => record(value, ['protocol', 'scope', 'entry', 'preview', 'files', 'base']));
  requireProject(value.protocol === roomProtocol, `Unsupported room protocol; expected ${roomProtocol}.`);
  const scope = validate('Invalid project scope; set tenantId and gameId in bagle.json.', () => scopeOf(value.scope));
  const entry = assetPath(value.entry, invalidFiles);
  const preview = assetPath(value.preview, invalidFiles);
  requireProject(/\.m?js$/.test(entry) && preview.endsWith('.html'), invalidFiles);
  requireProject(Array.isArray(value.files) && value.files.length <= releaseDefaults.entries, invalidFiles);
  const files = value.files.map(item => validate(invalidFiles, () => {
    record(item, ['path', 'visibility']);
    requireProject(item.visibility === 'public' || item.visibility === 'server', invalidFiles);
    return { path: assetPath(item.path, invalidFiles), visibility: item.visibility };
  }));
  const base = readBase(value.base, scope, { entry, preview });
  return { protocol: roomProtocol, scope: publicScope(scope), entry, preview, files, base };
}

async function proposedDescriptor(project, signal) {
  const files = [{ path: preview, visibility: 'public' }, { path: entry, visibility: 'server' }];
  const missing = [];
  for (const file of files) {
    cancel(signal);
    if (!await inspectPath(join(project.root, file.path), invalidFiles, true)) missing.push(file.path);
  }
  if (missing.length) throw new ProjectError(
    `Missing ${missing.join(' and ')}; supply bagle.json with the actual entry and preview paths.`);
  return { protocol: roomProtocol, scope: null, entry, preview, files, base: null };
}

async function assetLocation(root, path, directories, recheck = false) {
  const parts = path.split('/');
  const name = parts.pop();
  let parent = root;
  for (const part of parts) {
    parent = join(parent, part);
    const expected = directories.get(parent);
    if (!expected) directories.set(parent, await directoryAt(parent, invalidFiles));
    else if (recheck) await directoryAt(parent, invalidFiles, expected);
  }
  return join(parent, name);
}

async function assetRecords(project, descriptor, definition, signal, changed, capture) {
  const directories = new Map();
  const inspected = [];
  let budget = releaseDefaults.artifactBytes;
  for (const file of descriptor.files) {
    cancel(signal);
    const location = await assetLocation(project.root, file.path, directories);
    const info = await inspectPath(location, invalidFiles);
    const bytes = regular(info, budget, invalidFiles);
    budget -= bytes;
    inspected.push({ info, file: { ...file, bytes, sha256: placeholderDigest } });
  }
  const files = inspected.map(item => item.file);
  // Fixed-length placeholders account for the exact normalized manifest size
  // and let candidateManifest reject path conflicts and invalid entry/preview
  // visibility before reading even the first asset.
  validate(invalidFiles, () => candidateManifest({ version: placeholderDigest, dependencies: [], files }, definition, releaseDefaults));
  let chunk;
  for (const { info, file } of inspected) {
    cancel(signal);
    await checkRoot(project, changed);
    const path = await assetLocation(project.root, file.path, directories, true);
    if (capture && (!capture.publicOnly || file.visibility === 'public')) {
      const bytes = Buffer.allocUnsafe(file.bytes);
      await readChecked(path, info, bytes, signal, invalidFiles);
      file.sha256 = sha256(bytes);
      capture.files[file.path] = bytes;
    } else {
      chunk ??= Buffer.allocUnsafe(releaseDefaults.readBytes);
      const hash = createHash('sha256');
      await readChecked(path, info, chunk, signal, invalidFiles, length => hash.update(chunk.subarray(0, length)));
      file.sha256 = hash.digest('hex');
    }
  }
  return orderedFiles(files);
}

async function inspect(project, pinned, target, signal, capture) {
  cancel(signal);
  const changed = pinned ? boundChanged : projectChanged;
  await checkRoot(project, changed);
  const { info, bytes } = await captureDescriptor(project, signal, pinned);
  requireProject(bytes || target === undefined, 'Review and save bagle.json before planning.');
  requireProject(bytes || !capture, 'Review and save bagle.json before previewing.');
  const descriptor = bytes ? readDescriptor(bytes) : await proposedDescriptor(project, signal);
  const definition = definitionFor(target ?? 'self', descriptor.entry, descriptor.preview);
  const base = descriptor.base;
  requireProject(!base || target === undefined || base.target === target, invalidBase);
  const files = await assetRecords(project, descriptor, definition, signal, changed, capture);
  await checkRoot(project, changed);
  requireProject(sameFile(info, await inspectPath(project.descriptor, changed, true)), changed);
  cancel(signal);
  if (target === undefined) return { status: bytes ? 'inspected' : 'proposed', descriptor, files };

  const scope = scopeOf(descriptor.scope);
  const prior = base?.id ?? null;
  const { id, manifest, reviewId } = prepareRelease(scope, definition,
    { version: fileVersion(files), files, dependencies: [] }, prior);
  return {
    status: 'unsigned', snapshot: { target, scope: descriptor.scope, definition, manifest, id }, reviewId,
    base: prior,
    changes: {
      files: diff(base?.manifest.files ?? [], manifest.files, 'path'),
      dependencies: diff(base?.manifest.dependencies ?? [], manifest.dependencies, 'name'),
    },
    rollback: prior, requirements: executionRequirements(definition.runtime, releaseDefaults),
  };
}

function requireTarget(target) {
  requireProject(releaseTargets.includes(target), 'Invalid release target; choose self, cloudflare or managed.');
}

export async function inspectProject(directory, { signal } = {}) {
  cancel(signal);
  return inspect(await openRoot(directory), null, undefined, signal);
}

export async function planRelease(directory, target, { signal } = {}) {
  cancel(signal);
  requireTarget(target);
  return inspect(await openRoot(directory), null, target, signal);
}

// A reviewed bundle must contain the exact bytes hashed for its plan.
export async function captureProject(directory, target, { signal } = {}) {
  cancel(signal);
  requireTarget(target);
  const inputs = { files: {}, dependencies: {} };
  const plan = await inspect(await openRoot(directory), null, target, signal, inputs);
  return { plan, inputs };
}

function previewIdentity(project, { descriptor, files }) {
  const { dev, ino, birthtimeNs } = project.directories.get(project.root);
  const channel = sha256(JSON.stringify([project.root, String(dev), String(ino), String(birthtimeNs), descriptor.scope]));
  const reviewId = sha256(JSON.stringify(['bagle/static-preview/v1', channel, descriptor, files]));
  return { channel, reviewId };
}

export async function capturePreview(directory) {
  const project = await openRoot(directory);
  const assets = {};
  const inspected = await inspect(project, null, undefined, undefined, { files: assets, publicOnly: true });
  const { scope, preview } = inspected.descriptor;
  return { ...previewIdentity(project, inspected), scope, preview, files: inspected.files, assets };
}

export async function bindProject(directory) {
  const project = await openRoot(directory);
  const pinned = await captureDescriptor(project);
  let invalidated = false;
  async function request(target, signal) {
    cancel(signal);
    requireProject(!invalidated, boundChanged);
    try {
      const result = await inspect(project, pinned, target, signal);
      requireProject(!invalidated, boundChanged);
      return result;
    } catch (error) {
      if (error instanceof ProjectError && error.message === boundChanged) invalidated = true;
      throw error;
    }
  }
  return {
    inspect: ({ signal } = {}) => request(undefined, signal),
    async previewIdentity({ signal } = {}) {
      const result = await request(undefined, signal);
      return result.status === 'proposed' ? null : previewIdentity(project, result);
    },
    async plan(target, { signal } = {}) {
      cancel(signal);
      requireTarget(target);
      return request(target, signal);
    },
  };
}
