import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { artifactRoot, requirePlainPath, verifyArtifactBytes } from '../../local-artifacts.mjs';

export const compiledReceipt = Object.freeze({ file: 'manifest.json',
  sha256: 'ac00d7803ba42933d619271bb57a827f2e93f68f00ec60ad9f211da160d40c0a' });
export const nativeSources = Object.freeze(['CMakeLists.txt', 'gate.h', 'gate_test.cpp', 'README.md', 'wire.cpp', 'wire.h', 'worker.cpp']);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

export function reviewedCompiledManifest(bytes) {
  if (digest(bytes) !== compiledReceipt.sha256) throw new Error('Unreviewed compiled receipt.');
  return JSON.parse(bytes);
}

function requireNames(actual, expected) {
  const names = new Set(actual);
  if (names.size !== expected.length || expected.some(name => !names.has(name))) throw new Error('Unexpected compiled inventory.');
}

/** Read only the exact compiled receipt and its retained artifacts. Never load a binary or model. */
export async function inspectCompiled(directory, adapter) {
  const root = await artifactRoot(directory);
  requireNames(await readdir(root), [compiledReceipt.file, 'libc++.dll', 'libunwind.dll', 'orbit_cpu_meter_worker.exe', 'notices']);
  const manifestFile = join(root, compiledReceipt.file);
  const info = await requirePlainPath(manifestFile, false);
  if (info.size > 8192) throw new Error('Unreviewed compiled receipt.');
  const manifest = reviewedCompiledManifest(await readFile(manifestFile));
  if (manifest.cpuPlan !== adapter.cpuPlanSha256 || nativeSources.some(name =>
    adapter.nativeSources[`platform/metering/native/${name}`] !== manifest.source[name])) {
    throw new Error('Compiled receipt does not match the inspected source and CPU plan.');
  }
  const notices = join(root, 'notices');
  await requirePlainPath(notices, true);
  requireNames(await readdir(notices), ['llama-MIT.txt', 'llvm-mingw-LICENSE.txt']);
  await verifyArtifactBytes(root, Object.keys(manifest.files).map(file => ({ file, ...manifest.files[file] })));
  return { status: 'compiled-only-bytes-matched', manifestSha256: compiledReceipt.sha256, adapterScopeSha256: adapter.scopeSha256,
    revision: manifest.revision, target: manifest.target, files: manifest.files,
    recordedImports: manifest.imports, recordedDelayImports: manifest.delayImports, modelPresent: false,
    runtimeLoadingObserved: false, mayAcquire: false, mayBuild: false, mayRun: false, mayDispatch: false };
}
