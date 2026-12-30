import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { exampleDigest, rules } from '../kit/proof.mjs';
import { verifyKitPack } from '../tools/release/kit-pack.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const kit = join(root, 'kit');
const requireKit = createRequire(join(kit, 'package.json'));
const { Client } = requireKit('@modelcontextprotocol/client');
const { StdioClientTransport } = requireKit('@modelcontextprotocol/client/stdio');
const exec = promisify(execFile);

async function pack(cwd) {
  const output = join(cwd, 'packed');
  await mkdir(output);
  // Match npm.cmd: a separately installed npm supersedes the bundled version.
  const npmBin = 'node_modules/npm/bin';
  const bundled = join(dirname(process.execPath), npmBin);
  const prefix = await exec(process.execPath, [join(bundled, 'npm-prefix.js')], { cwd: kit });
  const installed = join(prefix.stdout.trim(), npmBin, 'npm-cli.js');
  const npm = existsSync(installed) ? installed : join(bundled, 'npm-cli.js');
  const version = await exec(process.execPath, [npm, '--version'], { cwd: kit });
  assert.equal(version.stdout.trim(), '12.2.3', 'Use npm 12.2.3 to verify the private package');
  const { stdout } = await exec(process.execPath, [npm, 'pack', '--offline', '--ignore-scripts', '--json',
    '--no-update-notifier', '--pack-destination', output], { cwd: kit });
  await writeFile(join(output, 'pack.json'), stdout);
  const manifest = JSON.parse(await readFile(join(kit, 'package.json'), 'utf8'));
  const selected = await Promise.all(['package.json', ...manifest.files].map(async name =>
    ({ path: `kit/${name}`, bytes: await readFile(join(kit, name)) })));
  const { filename, sha256 } = await verifyKitPack(selected, root, output);
  const tar = join(process.env.SystemRoot, 'System32', 'tar.exe');
  await exec(tar, ['-xzf', join(output, filename), '-C', cwd]);
  // Resolve only the locked dependencies; all Kit modules come from the verified archive.
  await symlink(join(kit, 'node_modules'), join(cwd, 'node_modules'), 'junction');
  return sha256;
}

export async function run() {
  const cwd = await mkdtemp(join(tmpdir(), 'bagle-author-'));
  const cli = join(cwd, 'package', 'cli.mjs');
  const invoke = (...args) => exec(process.execPath, [cli, ...args], { cwd, timeout: 30000 });
  const client = new Client({ name: 'bagle-author', version: '1.0.0' });
  try {
    const packageHash = await pack(cwd);
    await invoke('init', 'sample');
    await invoke('install-skill', 'codex');
    const skill = 'skills/bagle-game-kit/SKILL.md';
    assert.deepEqual(await readFile(join(cwd, '.agents', skill)), await readFile(new URL(`../kit/${skill}`, import.meta.url)));
    await assert.rejects(invoke('init', 'sample'), /must be empty/);
    const { stdout } = await invoke('check', 'sample');
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli, 'mcp'], cwd }));
    const call = async (name, args = {}) => {
      const result = await client.callTool({ name, arguments: args });
      assert(!result.isError && result.structuredContent, `Failed MCP call: ${name}`);
      return result.structuredContent;
    };
    const { files } = await call('kit_template', { rules });
    for (const name of ['client.mjs', 'game.mjs', 'index.html', 'council.css']) {
      assert.equal(await readFile(join(cwd, 'sample', name), 'utf8'), files[name]);
    }
    const proof = await call('kit_verify_example');
    assert.equal(proof.status, 'valid');
    assert.equal(proof.sha256, exampleDigest);
    const receipt = join(cwd, 'package', 'evidence', 'local.json');
    const verified = await invoke('verify', receipt, '--sha256', exampleDigest, '--context', proof.context);
    assert(verified.stdout.includes(proof.context));
    const other = (proof.context.startsWith('0') ? '1' : '0') + proof.context.slice(1);
    await assert.rejects(invoke('verify', receipt, '--sha256', exampleDigest, '--context', other), /conflict:/);
    return [{ title: 'Author a Council room', outcome: `Private package ${packageHash}: CLI and MCP agreed on the starter and proof context ${proof.context}. Project skill installed in a disposable workspace.`,
      refusal: `${stdout.trim()} Reinitialization and a different meeting context were refused.`,
      limitation: 'Bundled example and local proof only. No independent author, wallet or ledger observation.' }];
  } finally {
    try { await client.close(); } finally { await rm(cwd, { recursive: true, force: true }); }
  }
}
