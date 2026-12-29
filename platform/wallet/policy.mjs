export const NON_ZK_WARNING = 'The verifier implements only the non-zk UltraHonk flavour, so proofs are generated without `bb prove --zk`.';
export const HOLD_REASON = 'Held: the pinned contract verifier is yanked. The browser prover, wallet lifecycle and independent auditor have not qualified.';

// Source: the pinned Git SDK's circuits/manifest.json, upstream-sourced SHA-256 entries only.
export const CIRCUIT_DIGESTS = Object.freeze({
  'register.json': '3e752a84cebd6c65e4a05e73a93faf1ee3d2f6b88eca87feb60f1aabf1b6e581',
  'withdraw.json': '85f5fec0e95cc889279a997641694890b71b0a133f3cfb17731e80326d7b41d0',
  'transfer.json': '56f80e69852160b8173e8fb2e1443214cd20298feda5944a2fe30a85b81dea7f',
  'set_spender.json': '6a0eb09d0903bc7670454fef86516cc5694bfb39ace39d479b99eee381c143de',
  'spender_transfer.json': '7c7c2151c09354f8ad74a54b54bd68f3f0d2b09f941ba401fa0c63271542a316',
  'clawback.json': '15e9dce251c0d06bae948e517ae7063b8eec836cb4914c2a897c756bd6864d60',
  'vks/register.vk.bin': 'f994f89b761fac6905926971ab43a60928e39449dbabe934c32d3e13540c3f51',
  'vks/withdraw.vk.bin': '9af904154ad8a92861cb2064e499d777ef571a3144636f549263fe8f5a28af74',
  'vks/transfer.vk.bin': 'cd77164631a37072d9ef85413b63f12dbaf7720a7c9069afc07277b02932b963',
  'vks/set_spender.vk.bin': '8e5fc7db817e6ba1a536f9b1f98bc75e64ce14e35f636d7f05ca22ed7a8fd656',
  'vks/spender_transfer.vk.bin': 'c979e925ba265e207dd0de919dc29577e270bf7f75340a487e0d1b6396394ddc',
  'vks/clawback.vk.bin': '665eb9cf680c89228084647b0d601183f44678c259ed400bd08226024310560b',
});
export const SDK_COMMIT = 'aad17069714713bcb36fa376d0f2a87743e8e2a7';
export const OZ_COMMIT = 'ddc327eb92d63709436da3a8455f641c2d5476c5';

export function requirePinnedSdk(sdk) {
  const v = sdk?.VERSIONS;
  if (v?.sdk !== '0.3.0' || v.protocol?.version !== '0.8.0' || v.protocol.commit !== OZ_COMMIT ||
      v.toolchain?.nargo !== '1.0.0-beta.11' || v.toolchain.noirJs !== '1.0.0-beta.11' ||
      v.toolchain.bb !== '0.87.0' || v.toolchain.bbJs !== '0.87.0' ||
      v.toolchain.onChainVerifier !== 'ultrahonk_soroban_verifier 0.1.0' || v.domainSeparators !== 'sequential' ||
      Object.entries(CIRCUIT_DIGESTS).some(([name, digest]) =>
        name.startsWith('vks/') && v.verificationKeys?.[name] !== digest)) {
    throw new Error('The wallet requires the exact reviewed Git SDK and protocol artifacts.');
  }
}

export const hashPattern = /^[a-f0-9]{64}$/;

export async function requireDigest(bytes, expected, description) {
  if (!(bytes instanceof Uint8Array) || typeof expected !== 'string' || !hashPattern.test(expected)) {
    throw new Error(`${description}: approved SHA-256 and local bytes required.`);
  }
  // Take ownership before an asynchronous Web Crypto call. Parse only the checked copy.
  const snapshot = new Uint8Array(bytes);
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', snapshot));
  if (Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('') !== expected) {
    throw new Error(`${description}: SHA-256 mismatch.`);
  }
  return snapshot;
}

export async function checkCircuitArtifacts(readLocalBytes) {
  for (const [path, digest] of Object.entries(CIRCUIT_DIGESTS)) {
    await requireDigest(await readLocalBytes(path), digest, path);
  }
  return { checked: Object.keys(CIRCUIT_DIGESTS).length, activation: 'held', reason: HOLD_REASON };
}
