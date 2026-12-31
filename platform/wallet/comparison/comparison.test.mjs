import assert from 'node:assert/strict';
import test from 'node:test';
import { CIRCUIT_DIGESTS, requirePinnedSdk, SDK_COMMIT } from '../policy.mjs';
import { compareManifestTexts, loadManifestTexts } from './index.mjs';

const reviewed = loadManifestTexts();

test('reports shared circuit text, different Stellar JS declarations and a static-only result', () => {
  const report = compareManifestTexts(reviewed);
  assert.equal(report.scope, 'reviewed manifest text only');
  assert.equal(report.stellarJsDeclarationsMatch, false);
  assert.equal(report.circuitManifestTextsMatch, true);
  assert.equal(report.gitSdk.stellarJs, '^14.2.0');
  assert.equal(report.opal.stellarJs, '17.4.0');
  assert.deepEqual(report.circuitDeclarations.toolchain, { nargo: '1.0.0-beta.11', bb: '0.87.0' });
  assert.equal(report.circuitDeclarations.source.commit, 'ddc327eb92d63709436da3a8455f641c2d5476c5');
  const { upstreamArtifactSha256, offChainDisclosure } = report.circuitDeclarations;
  for (const name of ['register', 'withdraw', 'transfer', 'set_spender', 'spender_transfer', 'clawback']) {
    assert.match(upstreamArtifactSha256[`${name}.json`], /^[a-f0-9]{64}$/);
    assert.match(upstreamArtifactSha256[`vks/${name}.vk.bin`], /^[a-f0-9]{64}$/);
  }
  assert.equal(Object.keys(upstreamArtifactSha256).length, 12);
  assert.equal(Object.keys(offChainDisclosure.sha256).length, 4);
});

test('wallet admission rejects individual mismatches against the reviewed SDK matrix', () => {
  const { gitSdk, circuitDeclarations } = compareManifestTexts(reviewed);
  const { source, toolchain, upstreamArtifactSha256 } = circuitDeclarations;
  assert.equal(SDK_COMMIT, gitSdk.commit);
  assert.deepEqual(CIRCUIT_DIGESTS, upstreamArtifactSha256);

  // Only the on-chain entries from the pinned SDK's src/version.ts are used by inspection.
  const versions = {
    sdk: gitSdk.version,
    protocol: { version: source.tag.slice(1), commit: source.commit },
    toolchain: { ...toolchain, bbJs: toolchain.bb, noirJs: toolchain.nargo, onChainVerifier: 'ultrahonk_soroban_verifier 0.1.0' },
    domainSeparators: 'sequential',
    verificationKeys: Object.fromEntries(Object.entries(upstreamArtifactSha256).filter(([name]) => name.startsWith('vks/'))),
  };
  requirePinnedSdk({ VERSIONS: versions });
  const reject = changed => assert.throws(() => requirePinnedSdk({ VERSIONS: changed }), /exact reviewed Git SDK/);
  reject({ ...versions, sdk: '0.4.0' });
  reject({ ...versions, domainSeparators: 'hashed' });
  for (const group of ['protocol', 'toolchain', 'verificationKeys']) {
    for (const key of Object.keys(versions[group])) {
      reject({ ...versions, [group]: { ...versions[group], [key]: 'substituted' } });
    }
  }
});

test('rejects package pin substitution even using another authentic reviewed package', () => {
  assert.throws(() => compareManifestTexts({
    ...reviewed,
    gitSdk: { ...reviewed.gitSdk, packageText: reviewed.opal.packageText },
  }), /gitSdk package\.json: text does not match the reviewed Git blob/);
});

test('rejects an edited dependency even when it would make the declared versions match', () => {
  assert.throws(() => compareManifestTexts({
    ...reviewed,
    opal: { ...reviewed.opal, packageText: reviewed.opal.packageText.replace('"17.4.0"', '"^14.2.0"') },
  }), /opal package\.json: text does not match the reviewed Git blob/);
});

test('rejects a changed VK declaration even if both manifests agree on the change', () => {
  const changed = reviewed.gitSdk.circuitText.replace(/("vks\/transfer\.vk\.bin": ")[a-f0-9]/, '$10');
  assert.throws(() => compareManifestTexts({
    gitSdk: { ...reviewed.gitSdk, circuitText: changed },
    opal: { ...reviewed.opal, circuitText: changed },
  }), /gitSdk circuits\/manifest\.json: text does not match the reviewed Git blob/);
});

test('rejects an incomplete Opal circuit inventory', () => {
  assert.throws(() => compareManifestTexts({
    ...reviewed,
    opal: { ...reviewed.opal, circuitText: reviewed.opal.circuitText.replace(/^    "transfer\.json": .*\r?\n/m, '') },
  }), /opal circuits\/manifest\.json: text does not match the reviewed Git blob/);
});

test('preserves manifest comparison across Windows checkout line endings', () => {
  const windows = (text) => text.replace(/\r?\n/g, '\r\n');
  assert.deepEqual(compareManifestTexts({
    ...reviewed,
    opal: { packageText: windows(reviewed.opal.packageText), circuitText: windows(reviewed.opal.circuitText) },
  }), compareManifestTexts(reviewed));
});
