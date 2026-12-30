import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { exampleDigest, rules } from '../kit/proof.mjs';

const cli = fileURLToPath(new URL('../kit/cli.mjs', import.meta.url));
const requireKit = createRequire(cli);
const { Client } = requireKit('@modelcontextprotocol/client');
const { StdioClientTransport } = requireKit('@modelcontextprotocol/client/stdio');
const exec = promisify(execFile);

export async function run() {
  const cwd = await mkdtemp(join(tmpdir(), 'bagle-author-'));
  const invoke = (...args) => exec(process.execPath, [cli, ...args], { cwd, timeout: 30000 });
  const client = new Client({ name: 'bagle-author', version: '1.0.0' });
  try {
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
    const receipt = fileURLToPath(new URL('../kit/evidence/local.json', import.meta.url));
    const verified = await invoke('verify', receipt, '--sha256', exampleDigest, '--context', proof.context);
    assert(verified.stdout.includes(proof.context));
    const other = (proof.context.startsWith('0') ? '1' : '0') + proof.context.slice(1);
    await assert.rejects(invoke('verify', receipt, '--sha256', exampleDigest, '--context', other), /conflict:/);
    return [{ title: 'Author a Council room', outcome: `CLI and MCP agreed on the starter and proof context ${proof.context}. Project skill installed in a disposable workspace.`,
      refusal: `${stdout.trim()} Reinitialization and a different meeting context were refused.`,
      limitation: 'Bundled example and local proof only. No independent author, wallet or ledger observation.' }];
  } finally {
    try { await client.close(); } finally { await rm(cwd, { recursive: true, force: true }); }
  }
}
