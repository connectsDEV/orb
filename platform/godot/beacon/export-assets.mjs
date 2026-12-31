import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { artifactRoot, requirePlainPath } from '../../local-artifacts.mjs';

const manifestSha256 = 'a0c0e88692379141c9a9b4f40d902c55630a2b308b8c5282457af42be2ea542c';
const manifestBytes = 11994;
const png = 'image/png';
const js = 'text/javascript; charset=utf-8';
const webTypes = {
  'index.apple-touch-icon.png': png,
  'index.audio.position.worklet.js': js,
  'index.audio.worklet.js': js,
  'index.html': 'text/html; charset=utf-8',
  'index.icon.png': png,
  'index.js': js,
  'index.pck': 'application/octet-stream',
  'index.png': png,
  'index.wasm': 'application/wasm',
};
const webNames = Object.keys(webTypes);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const verifiedMaps = new WeakSet();

// SHA-256 of the element contents (including whitespace) in the exact reviewed
// single-threaded HTML shell. No style attributes, inline handlers, or eval permission.
const inlineCsp = Object.freeze({
  script: "'sha256-cbamskz+SKO1Ey8l9+iArsAmIPsP0JVgvPaNvdvZZSE='",
  style: "'sha256-CVkOwc2tb3LoHApLpAaCLeL/blYScURdOrX1kFaXelE='",
});

export function beaconInlineCsp(assets) {
  return verifiedMaps.has(assets) ? inlineCsp : undefined;
}

/** Inspect a trusted, immutable local build directory containing manifest.json and web/.
 * Read only the pinned manifest and the exact Web inventory: no desktop inspection,
 * asset fetching, player launch, trust changes, or runtime readiness verdict. */
export async function verifiedBeaconAssets(directory) {
  if (typeof directory !== 'string') throw new TypeError('Expected a local Beacon build directory.');
  try {
    const root = await artifactRoot(directory);
    const manifestPath = join(root, 'manifest.json');
    const manifestInfo = await requirePlainPath(manifestPath, false);
    if (manifestInfo.size !== manifestBytes) throw new Error('Unreviewed Beacon build manifest.');
    const receipt = await readFile(manifestPath);
    if (sha256(receipt) !== manifestSha256) throw new Error('Unreviewed Beacon build manifest.');
    const manifest = JSON.parse(receipt);

    const web = join(root, 'web');
    await requirePlainPath(web, true);
    const names = new Set(await readdir(web));
    if (names.size !== webNames.length || webNames.some(name => !names.has(name))) {
      throw new Error('Unexpected Beacon Web export inventory.');
    }
    // Reuse the plain-path checks and verify sizes before reading any large file.
    // Hash the exact buffers retained for serving instead of rereading verified paths.
    const files = {};
    let totalBytes = 0;
    for (const file of webNames) {
      const { bytes, sha256: digest } = manifest.outputs[`web/${file}`];
      const info = await requirePlainPath(join(web, file), false);
      if (info.size !== bytes) throw new Error('Beacon Web asset size mismatch.');
      files[file] = { bytes, sha256: digest };
      totalBytes += bytes;
    }
    const assets = {};
    for (const file of webNames) {
      const body = await readFile(join(web, file));
      if (sha256(body) !== files[file].sha256) throw new Error('Beacon Web asset digest mismatch.');
      // Buffers are mutable. Expose a fresh copy on each access so callers cannot
      // replace the reviewed bytes while retaining the map's CSP approval.
      assets[`/${file}`] = Object.freeze({ contentType: webTypes[file], get body() { return Buffer.from(body); } });
    }
    Object.freeze(assets);
    verifiedMaps.add(assets);
    return { assets, manifestSha256, revision: manifest.revision, target: 'web', files, totalBytes };
  } catch (error) {
    // Filesystem errors include local paths; keep those out of caller diagnostics.
    if (error?.path !== undefined) throw new Error('Cannot read the local Beacon build.');
    throw error;
  }
}
