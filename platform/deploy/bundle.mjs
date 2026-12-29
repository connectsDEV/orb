import { captureProject } from '../../kit/project.mjs';
import {
  diff, executionRequirements, prepareRelease, projectManifest, record, releaseDefaults,
  ReleaseError, requireThat, scopeOf, sha256,
} from '../../kit/release-policy.mjs';
import { checkReleaseImports } from '../releases/closure.mjs';
import { AUTHORITY_VERSION, MAX_BYTES, ROOM_VERSION } from '../godot/wire.mjs';

export const controls = Object.freeze({
  console: 'https://console.platform.test', identity: 'https://identity.platform.test',
  signer: 'https://signer.platform.test', operator: 'https://operator.platform.test',
});
export const gameDomain = 'games.test';
// Two complete verification passes on both versions, plus interactive reads.
export const limits = Object.freeze({ ...releaseDefaults, requests: 5 * releaseDefaults.entries,
  readBytes: releaseDefaults.artifactBytes, workBytes: releaseDefaults.artifactBytes, ticketMs: 30 * 60_000 });
const captures = new WeakMap();

function freeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

function hostPlan({ scope, target, id, definition }, initial) {
  const root = `${scope.tenantId}/${scope.gameId}`;
  const common = { roomProtocol: ROOM_VERSION, release: `${root}/${id}`, publicRoot: 'public',
    privateRoot: 'server', entry: definition.entry, index: definition.preview, execute: false };
  if (target === 'self') return {
    ...common, node: '26.13.1', listener: '127.0.0.1:0', reverseProxy: 'private-tls',
    storage: { engine: 'sqlite', journal: 'WAL', synchronous: 'FULL', writerLimit: 1,
      path: `${root}/rooms.sqlite`, namespace: ['buildId', 'roomId'] },
    migrations: initial ? [{ tag: 'room-v1', create: 'room-journal' }] : [],
  };
  return {
    ...common, compatibility_date: '2026-12-23', compatibility_flags: ['nodejs_compat'],
    partyserver: '0.5.10', workers_dev: false, preview_urls: false, routes: [],
    assets: { directory: './public', binding: 'ASSETS', run_worker_first: true },
    durable_objects: { bindings: [{ name: 'Room', class_name: 'RoomServer' }] },
    migrations: initial ? [{ tag: 'room-v1', new_sqlite_classes: ['RoomServer'] }] : [],
  };
}

export function reviewed(bundle, digest) {
  requireThat(captures.has(bundle) && digest === bundle.digest, 'review_changed');
  return captures.get(bundle);
}

/** Capture once. No controller, listener, provider, filesystem writes or game evaluation. */
export async function captureBundle(directory, target, previous) {
  requireThat(target === 'self' || target === 'cloudflare', 'unsupported_target');
  const { plan, inputs } = await captureProject(directory, target);
  return packageRelease(plan, inputs, previous);
}

/** Load canonical bytes only against the separately retained review digest and baseline. */
export function readBundle(text, approval, previous) {
  requireThat(typeof text === 'string' && text.length <= 2 * limits.artifactBytes, 'artifact_quota');
  let archive;
  try { archive = JSON.parse(text); }
  catch { throw new ReleaseError('invalid_input'); }
  const { plan, digest, payload } = record(archive, ['plan', 'digest', 'payload']);
  requireThat(digest === approval && digest === sha256(JSON.stringify(plan)), 'review_changed');
  const { scope, definition, manifest, target, id } = record(plan.snapshot, ['target', 'scope', 'definition', 'manifest', 'id']);
  requireThat(target === 'self' || target === 'cloudflare', 'unsupported_target');
  const project = projectManifest(definition);
  requireThat(project.runtime === (target === 'self' ? 'tenant-vm' : 'managed-js'), 'unsupported_target');
  requireThat(plan.base === (previous?.plan.snapshot.id ?? null), 'base_changed');
  const prepared = prepareRelease(scopeOf(scope), project, manifest, plan.base);
  requireThat(prepared.id === id && prepared.manifest.dependencies.length === 0, 'review_changed');
  const files = prepared.manifest.files;
  record(payload, ['public', 'server']);
  for (const kind of ['public', 'server']) {
    record(payload[kind], files.filter(file => file.visibility === kind).map(file => file.path));
  }
  const inputs = { files: {}, dependencies: {} };
  for (const { path, visibility, bytes, sha256: hash } of files) {
    const value = payload[visibility][path];
    requireThat(typeof value === 'string' && value.length === Math.ceil(bytes / 3) * 4, 'input_changed');
    const data = Buffer.from(value, 'base64');
    requireThat(data.length === bytes && sha256(data) === hash, 'input_changed');
    inputs.files[path] = data;
  }
  const bundle = packageRelease({
    status: 'unsigned', snapshot: { target, scope, definition: project, manifest: prepared.manifest, id },
    reviewId: prepared.reviewId, base: plan.base,
    changes: { files: diff(previous?.plan.snapshot.manifest.files ?? [], files, 'path'), dependencies: [] },
    rollback: plan.base, requirements: executionRequirements(project.runtime, releaseDefaults),
  }, inputs, previous);
  requireThat(bundle.archive(approval) === text, 'input_changed');
  return bundle;
}

function packageRelease(plan, inputs, previous) {
  const { snapshot } = plan;
  const { scope, id, definition, manifest, target } = snapshot;
  checkReleaseImports(manifest, inputs);
  if (previous !== undefined) {
    requireThat(captures.has(previous), 'base_changed');
    const old = previous.plan.snapshot;
    requireThat(old.target === target && old.scope.gameId === scope.gameId && old.scope.tenantId === scope.tenantId &&
      old.definition.entry === definition.entry && old.definition.preview === definition.preview &&
      (plan.base === null || plan.base === old.id), 'base_changed');
    plan.base = plan.rollback = old.id;
    plan.reviewId = sha256(JSON.stringify([id, old.id]));
    plan.changes.files = diff(old.manifest.files, manifest.files, 'path');
  }
  requireThat(plan.base !== id, 'unchanged');
  const suffix = `${scope.gameId}.${scope.tenantId}.${gameDomain}`;
  const live = `https://live.${suffix}`;
  const preview = `https://preview.${suffix}`;
  const host = hostPlan(snapshot, !plan.base);
  const route = artifact => ({ artifact, runtime: definition.runtime, live, preview,
    namespace: `${scope.tenantId}/${scope.gameId}/${artifact}` });
  plan.changes.deployment = { before: plan.base && route(plan.base), after: route(id) };
  const release = freeze({
    ...plan, format: 'bagle/deployment/v1', host,
    transport: { live, preview, controlOrigins: controls, browserOrigin: 'exact-channel-only',
      publicIngress: false, privateOrigin: true, requireAuthentication: true, minimumTLS: '1.2',
      verifyCertificate: true, websocket: 'wss', redirects: false,
      simulation: { protocol: AUTHORITY_VERSION, direction: 'outbound', path: '/game', maxFrameBytes: MAX_BYTES,
        grantMs: 15000, grantUses: 1, activeEpochs: 1, credentials: 'first-frame', browser: false } },
    localCapacity: limits,
    migration: { from: plan.base, to: id, schema: 'room-v1', destructive: false,
      steps: [plan.base ? 'verify-room-v1' : 'initialize-room-v1', 'verify-private-origin',
        'stage-immutable-bytes', 'verify-public-files', 'switch-new-admissions', 'drain-pinned-rooms'],
      rollback: plan.base && { expectedActive: id, restore: plan.base, existingRooms: 'drain', reviewRequired: true } },
  });
  const digest = sha256(JSON.stringify(release));
  const bundle = Object.freeze({ plan: release, digest, archive(approval) {
    reviewed(bundle, approval);
    const payload = { public: {}, server: {} };
    for (const { path, visibility } of manifest.files) payload[visibility][path] = inputs.files[path].toString('base64');
    return JSON.stringify({ plan: release, digest, payload });
  } });
  captures.set(bundle, inputs);
  return bundle;
}
