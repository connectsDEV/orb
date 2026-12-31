import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readReviewedPolicy, testnetPolicySource, writePolicySource } from './prepare-testnet.mjs';
import { OFFLINE_POLICY_WASM } from './spec.mjs';

const stellarSha256 = '2f44f55ac029e0ccf3100bac8ee9388d60a1c47c11002a6d59c148ebd678b531';
// Independently reviewed local outputs in #141, correction 4. Never derive
// the expected digest from input bytes or the operator's JSON bundle.
const testnetSha256 = 'f051d3b327856925a006b919db7955acd3200499fbae3cbc2d0cc267fc6f0dcf';
const rustVersion = '1.97.1';
const toolchain = `${rustVersion}-x86_64-pc-windows-msvc`;
const root = fileURLToPath(new URL('../../../', import.meta.url));
const digestFile = path => createHash('sha256').update(readFileSync(path)).digest('hex');

function run(command, args, { cwd, env, label, capture = false }) {
  const child = spawnSync(command, args, { cwd, env, shell: false, windowsHide: true,
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (!capture && child.stdout) process.stdout.write(child.stdout);
  if (child.stderr) process.stderr.write(child.stderr);
  if (child.error) throw new Error(`${label} could not start.`, { cause: child.error });
  if (child.status !== 0) throw new Error(`${label} failed (${child.signal ?? child.status}).`);
  return child.stdout;
}

function checkedDigest(path, expected, label) {
  const actual = digestFile(path);
  if (actual !== expected) throw new Error(`${label} SHA-256 differs from the reviewed pin: ${actual}`);
  return actual;
}

const [cliPath, destination, ...extra] = process.argv.slice(2);
if (!cliPath || !destination || extra.length) {
  throw new Error('Usage: node platform/spending/preflight/check-local.mjs <reviewed-stellar.exe> <new-output-directory>');
}
const stellar = realpathSync(cliPath);
checkedDigest(stellar, stellarSha256, 'Stellar CLI');

// Keep the installed cache and system/linker paths. Do not inherit a target,
// tool override, wrapper, profile, network mode or Node loader from the caller.
const buildOverride = /^(?:PATH|NODE_OPTIONS|NODE_PATH|RUSTC(?:_.*)?|RUSTDOC(?:FLAGS)?|RUSTFLAGS|RUSTUP_TOOLCHAIN|CARGO|CARGO_(?:ENCODED_RUSTFLAGS|(?:BUILD|TARGET|PROFILE|NET)(?:_.*)?))$/i;
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !buildOverride.test(key)));
const systemPath = Object.entries(process.env).find(([key]) => key.toUpperCase() === 'PATH')?.[1] ?? '';
env.PATH = systemPath;
env.CARGO_NET_OFFLINE = 'true';
env.STELLAR_NO_UPDATE_CHECK = '1';
const query = (command, args, label) => run(command, args, { cwd: root, env, label, capture: true }).trim();
if (!/^stellar 30\.0\.1(?:\s|$)/.test(query(stellar, ['--version'], 'Stellar CLI version'))) {
  throw new Error('Expected the reviewed Stellar CLI 30.0.1.');
}
const toolchains = query('rustup', ['toolchain', 'list'], 'Installed Rust toolchains').split(/\r?\n/);
if (!toolchains.some(line => line.split(/\s+/)[0] === toolchain)) {
  throw new Error(`Installations are not permitted by this check; the existing ${toolchain} toolchain is required.`);
}
const cargo = realpathSync(query('rustup', ['which', '--toolchain', toolchain, 'cargo'], 'Installed Cargo path'));
const rustc = realpathSync(join(dirname(cargo), 'rustc.exe'));
env.PATH = `${dirname(cargo)}${delimiter}${systemPath}`;
env.RUSTUP_TOOLCHAIN = toolchain;
env.CARGO = cargo;
env.RUSTC = rustc;
env.RUSTC_WRAPPER = '';
env.RUSTC_WORKSPACE_WRAPPER = '';
for (const [name, program] of [['cargo', cargo], ['rustc', rustc]]) {
  const [reported, version] = query(program, ['--version'], `${name} version`).split(/\s+/);
  if (reported !== name || version !== rustVersion) throw new Error(`Expected ${name} ${rustVersion}.`);
}

const requested = resolve(destination);
const output = join(realpathSync(dirname(requested)), basename(requested));
const baseline = readReviewedPolicy();
const candidate = testnetPolicySource(baseline);
mkdirSync(output); // A new root makes all four children exclusive and fresh.
const offlineCrate = join(output, 'offline');
const testnetCrate = join(output, 'testnet');
writePolicySource(offlineCrate, baseline);
writePolicySource(testnetCrate, candidate);

function build(cwd, target, filename, pin, label) {
  mkdirSync(target);
  const buildEnv = { ...env, CARGO_TARGET_DIR: target, CARGO_BUILD_BUILD_DIR: target };
  // CLI 30.0.1 passes --locked to cargo rustc. CARGO_NET_OFFLINE covers both
  // that subprocess and the CLI's cargo metadata call (which uses --no-deps).
  run(stellar, ['contract', 'build', '--manifest-path', 'Cargo.toml', '--locked'], { cwd, env: buildEnv, label });
  const wasm = join(target, 'wasm32v1-none', 'release', filename);
  console.log(`${checkedDigest(wasm, pin, label)}  ${wasm}`);
  return { wasm, buildEnv };
}
const offline = build(offlineCrate, join(output, 'offline-target'), 'bagle_spending_policy.wasm',
  OFFLINE_POLICY_WASM, 'Offline policy build');
const testnet = build(testnetCrate, join(output, 'testnet-target'), 'bagle_spending_policy_testnet.wasm',
  testnetSha256, 'Testnet candidate build');
const testEnv = { ...testnet.buildEnv, BAGLE_POLICY_TEST_WASM: offline.wasm, BAGLE_TESTNET_POLICY_WASM: testnet.wasm,
  BAGLE_REVIEWED_TESTNET_WASM_SHA256: testnetSha256 };
run(cargo, ['test', '--locked', '--offline', '--lib'], { cwd: testnetCrate, env: testEnv, label: 'Constructor harness' });
run(process.execPath, ['--test', 'platform/spending/preflight/preflight.test.mjs', 'platform/spending/preflight/testnet.test.mjs'],
  { cwd: root, env: testEnv, label: 'Public preflight suites' });
