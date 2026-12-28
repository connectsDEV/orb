import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { exampleDigest } from './proof.mjs';

const cli = fileURLToPath(new URL('./cli.mjs', import.meta.url));
const args = [cli, 'mcp'];

function output(result) {
  assert.equal(result.isError, undefined, JSON.stringify(result.content));
  assert.ok(result.structuredContent, 'Expected a structured tool result');
  return result.structuredContent;
}

async function rejected(call, pattern) {
  let result;
  try {
    result = await call;
  } catch (error) {
    assert.match(error.message, pattern);
    return;
  }
  assert.equal(result.isError, true);
  assert.match(result.content.map(part => part.text).join(' '), pattern);
}

test('SDK stdio client discovers bounded, read-only tools and verifies a real public example', { timeout: 12_000 }, async t => {
  const transport = new StdioClientTransport({ command: process.execPath, args, stderr: 'pipe' });
  const client = new Client({ name: 'bagle-author-test', version: '1.0.0' });
  t.after(() => client.close());
  const errors = [];
  client.onerror = error => errors.push(error.message);
  await client.connect(transport);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name).sort(), ['kit_check_view', 'kit_doctor', 'kit_template', 'kit_verify_example']);
  const call = (name, input = {}) => client.callTool({ name, arguments: input });

  const state = output(await call('kit_doctor'));
  assert.equal(state.offlineVerification, true);
  assert.equal(state.parameters['verification_key.json'], 'pinned');
  const template = output(await call('kit_template', { rules: 'plurality-7-v1' }));
  assert.deepEqual(Object.keys(template.files).sort(), ['client.mjs', 'council.css', 'game.mjs', 'index.html']);
  await rejected(call('kit_template', { rules: 'plurality-7-v1', path: '../' }), /invalid|unrecognized/i);
  await rejected(call('kit_verify_example', { rpc: 'https://no-network.example' }), /invalid|unrecognized/i);

  const legal = { seat: 2, choices: ['skip', 'seat-1'], observations: ['Open discussion.'] };
  assert.equal(output(await call('kit_check_view', legal)).valid, true);
  await rejected(call('kit_check_view', { ...legal, choices: ['seat-2'] }), /choice/i);
  await rejected(call('kit_check_view', { ...legal, observations: ['x'.repeat(513)] }), /invalid|512/i);

  const proof = output(await call('kit_verify_example'));
  assert.equal(proof.status, 'valid');
  assert.equal(proof.sha256, exampleDigest);
  assert.equal(proof.ledgerInclusion, 'not checked');
  assert.match(proof.context, /^[0-9a-f]{64}$/);
  assert.deepEqual(errors, [], 'Stdout must contain only valid MCP protocol messages');
});

test('stdio server exits at EOF without unsolicited stdout', { timeout: 5000 }, async t => {
  const child = spawn(process.execPath, args, { stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  let stdout = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.resume();
  child.stdin.end();
  assert.deepEqual(await once(child, 'close'), [0, null]);
  assert.equal(stdout, '');
});
