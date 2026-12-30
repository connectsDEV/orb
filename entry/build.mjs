import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, open, rename, rm, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const artifacts = join(root, 'artifacts');
const wasmHeader = Buffer.from('0061736d01000000', 'hex');
const toolchain = '1.97.1';

const wasmTargets = [
  ['BAGLE_POLICY_TEST_WASM', 'policy', 'policy', 'bagle_spending_policy'],
  ['BAGLE_MARKET_TEST_WASM', 'market', 'market', 'bagle_capacity_market'],
  ['BAGLE_VERDICT_TEST_WASM', 'verdict', 'verdict', 'bagle_verdict'],
  ['BAGLE_FLEET_TEST_WASM', 'fleet', 'factory', 'bagle_badge_fleet'],
  ['BAGLE_BADGE_V1_TEST_WASM', 'fleet', 'classic', 'bagle_badge_fleet', 'badge-v1'],
  ['BAGLE_BADGE_V2_TEST_WASM', 'fleet', 'foil', 'bagle_badge_fleet', 'badge-v2'],
];

const manifestArgs = crate => ['--manifest-path', `contracts/${crate}/Cargo.toml`, '--locked'];

async function command(executable, args, env, onLine) {
  const child = spawn(executable, args, { cwd: root, env, windowsHide: true,
    stdio: ['ignore', onLine ? 'pipe' : 'inherit', 'inherit'] });
  const closed = once(child, 'close');
  const consume = async () => {
    if (onLine) {
      for await (const line of createInterface({ input: child.stdout, crlfDelay: Infinity })) onLine(line);
    }
  };
  try {
    const [[code, signal]] = await Promise.all([closed, consume()]);
    assert.equal(code, 0, `${executable} ${args.join(' ')} failed (${signal ?? code}).`);
  } catch (error) {
    child.kill();
    throw error;
  }
}

async function cargoExecutables(subcommand, args, kind, names, env) {
  const paths = new Map();
  await command('cargo', [`+${toolchain}`, subcommand, '--offline', '--message-format=json', ...args], env, line => {
    const message = JSON.parse(line);
    if (message.reason === 'compiler-message' && message.message.rendered) process.stderr.write(message.message.rendered);
    if (message.reason !== 'compiler-artifact' || !message.executable ||
        !message.target.kind.includes(kind) || !names.includes(message.target.name)) return;
    const { name } = message.target;
    assert(!paths.has(name), `Cargo reported multiple executables for ${name}.`);
    paths.set(name, message.executable);
  });
  return Promise.all(names.map(async name => {
    const path = paths.get(name);
    assert(path && isAbsolute(path), `Cargo did not report an absolute executable path for ${name}.`);
    const info = await stat(path);
    assert(info.isFile() && info.size > 0, `Cargo executable is missing or empty: ${path}`);
    return path;
  }));
}

async function checkWasm(path) {
  const file = await open(path, 'r');
  try {
    const info = await file.stat();
    assert(info.isFile() && info.size > wasmHeader.length, `Expected a nonempty Wasm module: ${path}`);
    const header = Buffer.alloc(wasmHeader.length);
    const { bytesRead } = await file.read(header, 0, header.length, 0);
    assert(bytesRead === header.length && header.equals(wasmHeader), `Invalid Wasm header: ${path}`);
  } finally {
    await file.close();
  }
}

async function build() {
  assert.equal(process.argv.length, 2, 'Usage: node entry/build.mjs');
  const cli = process.env.BAGLE_STELLAR_CLI;
  assert(cli === undefined || isAbsolute(cli), 'BAGLE_STELLAR_CLI must be an absolute local executable path.');
  const stellar = cli ?? 'stellar';
  const target = process.env.CARGO_TARGET_DIR ?? join(artifacts, 'entry-target');
  assert(isAbsolute(target), 'CARGO_TARGET_DIR must be an absolute local directory path.');
  const env = { ...process.env, CARGO_TARGET_DIR: target, CARGO_NET_OFFLINE: 'true', RUSTUP_TOOLCHAIN: toolchain };
  let version;
  await command(stellar, ['--version'], env, line => { version ??= line; });
  assert.match(version ?? '', /^stellar(?:-cli)?\s+30\.0\.1(?:\s|$)/, 'Expected the trusted Stellar CLI 30.0.1.');

  await mkdir(artifacts, { recursive: true });
  const output = await mkdtemp(join(artifacts, 'entry-build-'));
  try {
    const inputs = {};
    // Stellar copies each result before the next feature build of the same crate can replace it.
    for (const [name, crate, variant, file, feature] of wasmTargets) {
      const out = join(output, variant);
      await mkdir(out);
      console.log(`Building ${variant} Wasm offline`);
      await command(stellar, ['contract', 'build', ...manifestArgs(crate), '--out-dir', out,
        ...(feature ? ['--no-default-features', '--features', feature] : [])], env);
      const path = join(out, `${file}.wasm`);
      await checkWasm(path);
      inputs[name] = path;
    }
    console.log('Building metering host and market tests offline');
    [inputs.BAGLE_METERING_HOST] = await cargoExecutables('build', [...manifestArgs('metering-host'), '--bin', 'bagle-metering-host'],
      'bin', ['bagle-metering-host'], env);
    [inputs.BAGLE_MARKET_ACCEPTANCE_HOST, inputs.BAGLE_QUALIFIED_MARKET_HOST] = await cargoExecutables('test',
      [...manifestArgs('market'), '--no-run', '--test', 'acceptance', '--test', 'qualified_bridge'],
      'test', ['acceptance', 'qualified_bridge'], env);

    const pending = join(output, 'inputs.json');
    const manifest = join(artifacts, 'entry-inputs.json');
    await writeFile(pending, `${JSON.stringify(inputs, null, 2)}\n`, { flag: 'wx' });
    await rename(pending, manifest);
  } catch (error) {
    await rm(output, { recursive: true, force: true });
    throw error;
  }
  console.log('Wrote artifacts/entry-inputs.json. Supply the separately approved BAGLE_CHANNEL_WASM for the rehearsal.');
}

await build();
