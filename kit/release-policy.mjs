import { createHash } from 'node:crypto';

export const protocol = 'bagle/releases/v1';
export const releaseDefaults = Object.freeze({
  projects: 16, versions: 1024, entries: 128, artifactBytes: 8 * 1024 * 1024,
  storageBytes: 64 * 1024 * 1024, readBytes: 64 * 1024, workBytes: 64 * 1024,
  requests: 120, admissions: 120, builds: 12, windowMs: 60_000,
  concurrent: 64, grants: 256, ticketMs: 60_000,
  cpuMs: 10, memoryBytes: 128 * 1024 * 1024,
});
export const modes = Object.freeze(['managed-js', 'managed-wasm', 'tenant-vm', 'native-vm']);
const label = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
const digest = /^[0-9a-f]{64}$/;
const revision = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const packageName = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const packageVersion = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*)?$/;

export class ReleaseError extends Error {
  constructor(code) {
    super(code);
    this.name = 'ReleaseError';
    this.code = code;
  }
}

export function requireThat(condition, code = 'invalid_input') {
  if (!condition) throw new ReleaseError(code);
}

export function record(value, keys) {
  requireThat(value !== null && typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value)));
  const own = Reflect.ownKeys(value);
  requireThat(own.length === keys.length && keys.every(key => Object.hasOwn(Object.getOwnPropertyDescriptor(value, key) ?? {}, 'value')));
  return value;
}

export function text(value, pattern) {
  requireThat(typeof value === 'string' && pattern.test(value));
  return value;
}

export function positive(value, ceiling = Number.MAX_SAFE_INTEGER) {
  requireThat(Number.isSafeInteger(value) && value > 0 && value <= ceiling);
  return value;
}

export function scopeOf(scope) {
  record(scope, ['tenantId', 'gameId']);
  const tenantId = text(scope.tenantId, label);
  const gameId = text(scope.gameId, label);
  return { tenantId, gameId, key: `${tenantId}/${gameId}` };
}

export function filePath(path) {
  requireThat(typeof path === 'string' && path.length <= 160 && path.split('/').every(part =>
    /^[a-z0-9_](?:[a-z0-9._-]*[a-z0-9_-])?$/.test(part) &&
    !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/.test(part)));
  return path;
}

export function originPolicy(gameDomain, controlOrigins) {
  const domain = value => {
    requireThat(typeof value === 'string' && value.length <= 180 && value.split('.').length >= 2 &&
      value.split('.').every(part => label.test(part)) && /^[a-z]/.test(value.split('.').at(-1)));
    return value;
  };
  // Conservative even for multi-label public suffixes: reject a shared last two labels.
  const suffix = host => host.split('.').slice(-2).join('.');
  domain(gameDomain);
  record(controlOrigins, ['console', 'identity', 'signer', 'operator']);
  const seen = new Set();
  for (const raw of Object.values(controlOrigins)) {
    requireThat(typeof raw === 'string' && raw.startsWith('https://'));
    const host = domain(raw.slice(8));
    requireThat(suffix(host) !== suffix(gameDomain) && !seen.has(raw), 'unsafe_origin');
    seen.add(raw);
  }
  return (scope, channel) => `https://${channel}.${scope.gameId}.${scope.tenantId}.${gameDomain}`;
}

export const sha256 = value => createHash('sha256').update(value).digest('hex');

export function artifactId(value) {
  return text(value, digest);
}

export function projectManifest(value) {
  record(value, ['runtime', 'entry', 'preview']);
  requireThat(modes.includes(value.runtime));
  const entry = filePath(value.entry);
  const preview = filePath(value.preview);
  requireThat(entry !== preview && (value.runtime !== 'managed-js' || /\.m?js$/.test(entry)) &&
    (value.runtime !== 'managed-wasm' || entry.endsWith('.wasm')));
  return { runtime: value.runtime, entry, preview };
}

export function candidateManifest(value, project, limits) {
  record(value, ['version', 'files', 'dependencies']);
  const version = text(value.version, revision);
  requireThat(Array.isArray(value.files) && Array.isArray(value.dependencies) &&
    value.files.length + value.dependencies.length <= limits.entries);
  const entry = (item, key) => ({
    bytes: positive(item.bytes, limits.artifactBytes),
    sha256: text(item.sha256, digest),
    ...key,
  });
  const ordered = (items, identify) => {
    items.sort((a, b) => identify(a) < identify(b) ? -1 : identify(a) > identify(b) ? 1 : 0);
    requireThat(items.every((item, index) => !index || identify(items[index - 1]) !== identify(item)));
    return items;
  };
  const files = ordered(Array.from(value.files, item => {
    record(item, ['path', 'visibility', 'bytes', 'sha256']);
    requireThat(item.visibility === 'public' || item.visibility === 'server');
    return entry(item, { path: filePath(item.path), visibility: item.visibility });
  }), item => item.path);
  const paths = new Set(files.map(item => item.path));
  for (const { path } of files) {
    for (let i = path.indexOf('/'); i !== -1; i = path.indexOf('/', i + 1)) requireThat(!paths.has(path.slice(0, i)));
  }
  requireThat(files.find(item => item.path === project.entry)?.visibility === 'server');
  requireThat(files.find(item => item.path === project.preview)?.visibility === 'public');
  const dependencies = ordered(Array.from(value.dependencies, item => {
    record(item, ['name', 'version', 'bytes', 'sha256']);
    requireThat(typeof item.name === 'string' && item.name.length <= 128 && typeof item.version === 'string' && item.version.length <= 64);
    return entry(item, { name: text(item.name, packageName), version: text(item.version, packageVersion) });
  }), item => item.name);
  const manifest = { version, files, dependencies };
  const json = JSON.stringify(manifest);
  const size = Buffer.byteLength(json) + files.reduce((n, item) => n + item.bytes, 0) + dependencies.reduce((n, item) => n + item.bytes, 0);
  requireThat(size <= limits.artifactBytes, 'artifact_quota');
  return { manifest, json, size };
}

// Both callers supply a normalized scope and registered project definition.
export function prepareRelease(scope, definition, manifest, base, limits = releaseDefaults) {
  const prepared = candidateManifest(manifest, definition, limits);
  const id = sha256(JSON.stringify([protocol, scope.key, definition, prepared.manifest]));
  return { ...prepared, definition, id, base, reviewId: sha256(JSON.stringify([id, base])) };
}

export function diff(before, after, key) {
  const old = new Map(before.map(item => [item[key], item]));
  const changes = [];
  for (const item of after) {
    const prior = old.get(item[key]) ?? null;
    if (JSON.stringify(prior) !== JSON.stringify(item)) changes.push({ before: prior, after: item });
    old.delete(item[key]);
  }
  for (const item of old.values()) changes.push({ before: item, after: null });
  return changes;
}

export function executionRequirements(runtime, quotas) {
  const managed = runtime === 'managed-js' || runtime === 'managed-wasm';
  return {
    status: 'isolation_unavailable',
    build: {
      isolation: 'ephemeral-vm', readOnlyInputs: true, reviewedDependencyClosure: true,
      disableLifecycleScripts: true, network: 'none', credentials: 'none',
      boundedWorkspaceAndExecution: true,
    },
    invocation: {
      isolation: managed ? 'dynamic-worker' : 'per-tenant-vm',
      dedicatedNativeSimulation: runtime === 'native-vm',
      bindings: [], globalOutbound: null, subRequests: 0,
      cpuMs: quotas.cpuMs, memoryBytes: quotas.memoryBytes, storageBytes: quotas.storageBytes,
      requestBytes: quotas.readBytes, requestsPerWindow: quotas.requests, windowMs: quotas.windowMs,
      maxConcurrent: quotas.concurrent,
    },
  };
}
