import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Private main 0059f20c593ba5e44053eebe34253a8f193e2093, reviewed #120 crate.
// Check all build inputs by raw bytes before creating any output. No original
// input, manifest feature, dependency, or existing build directory is modified.
const source = new URL('../../../contracts/policy/', import.meta.url);
const inputs = {
  'Cargo.toml': 'c2491b0f901a58e66ea507d30f9dfe7264230c6301fecb99746897e3f1c3191e',
  'Cargo.lock': '38ba846067ded589d024c77b99092c6dcde89b049f98226861b789335f7d92a0',
  'rust-toolchain.toml': '3003a09987459e5921dcddde94f8ea929b2d5e66efbbc30160e9d78de7ff010a',
  'src/lib.rs': '45aba52944d857f63ebd6f3e9ef512340ecd4fee37251727cd07faaa3f419d8d',
  'src/hybrid.rs': '3b3c7343671f6bd3c2a6a9a8b71df7729ce95537f704e0c247deba8f5a38c58e',
};
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
function replaceOnce(text, oldText, newText) {
  const from = text.indexOf(oldText);
  if (from === -1 || from !== text.lastIndexOf(oldText)) throw new Error('Candidate source patch preimage differs.');
  return text.slice(0, from) + newText + text.slice(from + oldText.length);
}

export function readReviewedPolicy() {
  return new Map(Object.entries(inputs).map(([name, pin]) => {
    const bytes = readFileSync(new URL(name, source));
    if (sha256(bytes) !== pin) throw new Error(`Reviewed policy input differs: ${name}`);
    return [name, bytes];
  }));
}

export function testnetPolicySource(baseline) {
  const files = new Map(baseline);
  // Keep the resolved dependencies, but never let Cargo or an operator select
  // the candidate by the offline package identity or artifact filename.
  for (const name of ['Cargo.toml', 'Cargo.lock']) {
    files.set(name, replaceOnce(files.get(name).toString('utf8'),
      'name = "bagle-spending-policy"', 'name = "bagle-spending-policy-testnet"'));
  }
  const contract = replaceOnce(files.get('src/lib.rs').toString('utf8'),
    `        if policy.hybrid_key.is_some() && policy.network != hybrid::offline_network(&env) {
            return Err(Denial::Scope);
        }`,
    `        if policy.network != hybrid::testnet_network(&env) {
            return Err(Denial::Scope);
        }
        if policy.hybrid_key.is_none() {
            return Err(Denial::CoApproval);
        }`);
  files.set('src/lib.rs', replaceOnce(contract, '#[cfg(test)]\nmod test;', '#[cfg(test)]\nmod testnet_constructor;'));
  const hybrid = replaceOnce(files.get('src/hybrid.rs').toString('utf8'),
    'fn offline_network(env: &Env)', 'fn testnet_network(env: &Env)');
  files.set('src/hybrid.rs', replaceOnce(hybrid,
    'b"Bagle spending policy offline fixture v1"', 'b"Test SDF Network ; September 2015"'));
  files.set('src/testnet_constructor.rs', readFileSync(new URL('testnet_constructor.rs', import.meta.url)));
  return files;
}

export function writePolicySource(destination, files) {
  mkdirSync(destination); // Must be new; never replace an existing source or artifact.
  mkdirSync(join(destination, 'src'));
  for (const [name, bytes] of files) writeFileSync(join(destination, name), bytes, { flag: 'wx' });
}

if (import.meta.main) {
  const [output, ...extra] = process.argv.slice(2);
  if (extra.length) throw new Error('Usage: node platform/spending/preflight/prepare-testnet.mjs [new-output-directory]');
  const files = testnetPolicySource(readReviewedPolicy());
  const target = fileURLToPath(new URL('target/', source));
  const destination = output === undefined ? join(target, 'testnet-candidate') : resolve(output);
  if (output === undefined) mkdirSync(target, { recursive: true });
  writePolicySource(destination, files);
  console.log(JSON.stringify({ directory: destination,
    sourceSha256: Object.fromEntries([...files].map(([name, bytes]) => [name, sha256(bytes)])) }, null, 2));
}
