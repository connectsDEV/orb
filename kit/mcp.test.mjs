import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { planRelease } from './project.mjs';
import { exampleDigest } from './proof.mjs';

const cli = fileURLToPath(new URL('./cli.mjs', import.meta.url));
const args = [cli, 'mcp'];
const exec = promisify(execFile);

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

async function projectWorkspace(t) {
  const root = await mkdtemp(join(tmpdir(), 'bagle-author-mcp-'));
  const directory = join(root, 'my game');
  const sessions = new Set();
  t.after(async () => {
    try {
      await Promise.all([...sessions].map(client => client.close()));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  await mkdir(directory);
  const preview = text => writeFile(join(directory, 'index.html'), `<!doctype html><title>${text}</title>`);
  const save = descriptor => writeFile(join(directory, 'bagle.json'), JSON.stringify(descriptor));
  await preview('Lane');
  await writeFile(join(directory, 'server.mjs'), 'throw new Error("never-execute-marker");');
  await writeFile(join(directory, '.env'), 'private-project-marker');

  async function connect() {
    const transport = new StdioClientTransport({
      command: process.execPath, args: [...args, '--project', directory], stderr: 'pipe',
    });
    const client = new Client({ name: 'bagle-bound-author-test', version: '1.0.0' });
    sessions.add(client);
    const errors = [];
    client.onerror = error => errors.push(error.message);
    await client.connect(transport);
    return {
      client, transport, errors,
      call: (name, input = {}, options) => client.callTool({ name, arguments: input }, options),
      async close() {
        await client.close();
        sessions.delete(client);
      },
    };
  }

  async function cliJson(command, ...flags) {
    const { stdout, stderr } = await exec(process.execPath, [cli, command, directory, ...flags], { timeout: 10_000 });
    assert.equal(stderr, '');
    assert.doesNotMatch(stdout, /never-execute-marker|private-project-marker/);
    return JSON.parse(stdout);
  }

  return { root, directory, preview, save, connect, cliJson };
}

test('project-bound stdio tools match CLI proposals and unsigned comparisons without supplying a path', { timeout: 12_000 }, async t => {
  const p = await projectWorkspace(t);
  const proposed = await p.connect();
  const { tools } = await proposed.client.listTools();
  assert.deepEqual(tools.map(tool => tool.name).sort(), [
    'kit_check_view', 'kit_doctor', 'kit_project', 'kit_release_plan', 'kit_template', 'kit_verify_example',
  ]);
  for (const tool of tools.filter(({ name }) => name === 'kit_project' || name === 'kit_release_plan')) {
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.equal(tool.annotations.openWorldHint, false);
    assert.equal(tool.outputSchema.type, 'object');
  }
  await rejected(proposed.call('kit_project', { path: '../' }), /invalid|unrecognized/i);
  await rejected(proposed.call('kit_release_plan', { target: 'self', path: '../' }), /invalid|unrecognized/i);
  await rejected(proposed.call('kit_release_plan', { target: 'preview' }), /invalid|target/i);
  await rejected(proposed.call('kit_release_plan', { target: 'self' }), /Review and save bagle\.json before planning\./);
  const proposal = output(await proposed.call('kit_project'));
  assert.equal(proposal.status, 'proposed');
  assert.deepEqual(proposal, await p.cliJson('import'));
  const applied = { ...proposal.descriptor, scope: { tenantId: 'studio', gameId: 'lane' } };
  await p.save(applied);
  await rejected(proposed.call('kit_project'), /restart MCP/i);
  assert.deepEqual(proposed.errors, []);
  await proposed.close();

  const bound = await p.connect();
  assert.deepEqual(output(await bound.call('kit_project')), await p.cliJson('import'));
  let first;
  for (const target of ['self', 'cloudflare', 'managed']) {
    const plan = output(await bound.call('kit_release_plan', { target }));
    assert.deepEqual(plan, await p.cliJson('release-plan', '--target', target));
    if (target === 'self') first = plan;
  }
  await bound.close();
  await p.save({ ...applied, base: first.snapshot });
  const reviewed = await p.connect();
  await p.preview('Lanes');
  const changed = output(await reviewed.call('kit_release_plan', { target: 'self' }));
  assert.deepEqual(changed, await p.cliJson('release-plan', '--target', 'self'));
  assert.equal(changed.rollback, first.snapshot.id);
  assert.deepEqual(changed.changes.files.map(({ after }) => after.path), ['index.html']);
  assert.deepEqual(reviewed.errors, [], 'Stdout must contain only valid MCP protocol messages');

  await writeFile(join(p.directory, 'extra.css'), 'body {}');
  await p.save({ ...applied, files: [...applied.files, { path: 'extra.css', visibility: 'public' }] });
  await rejected(reviewed.call('kit_release_plan', { target: 'self' }), /restart MCP/i);
});

test('bound tools sanitize descriptor refusals and reject a substituted project directory', { timeout: 12_000 }, async t => {
  const p = await projectWorkspace(t);
  const { descriptor } = await p.cliJson('import');
  await p.save({ ...descriptor, scope: { tenantId: 'studio', gameId: 'lane' }, protocol: 'private-project-marker' });
  const bad = await p.connect();
  const refusal = await bad.call('kit_project');
  assert.equal(refusal.isError, true);
  const detail = refusal.content.map(part => part.text).join(' ');
  assert.match(detail, /Unsupported room protocol; expected bagle\/room\/v2\./);
  assert.doesNotMatch(detail, /private-project-marker/);
  assert.ok(!detail.includes(p.directory));
  assert.equal(refusal.structuredContent, undefined);
  await bad.close();

  await rm(join(p.directory, 'bagle.json'));
  const pinned = await p.connect();
  assert.equal(output(await pinned.call('kit_project')).status, 'proposed');
  await rename(p.directory, join(p.root, 'original'));
  await mkdir(p.directory);
  await p.preview('Substituted');
  await writeFile(join(p.directory, 'server.mjs'), 'export const replacement = true;');
  await rejected(pinned.call('kit_project'), /restart MCP/i);
});

test('aborting the public planner rejects without a partial plan and leaves the project plannable', { timeout: 12_000 }, async t => {
  const p = await projectWorkspace(t);
  const { descriptor } = await p.cliJson('import');
  await p.save({ ...descriptor, scope: { tenantId: 'studio', gameId: 'lane' } });

  const controller = new AbortController();
  const pending = planRelease(p.directory, 'self', { signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, { message: 'Project inspection cancelled.' });
  assert.deepEqual(await planRelease(p.directory, 'self'), await p.cliJson('release-plan', '--target', 'self'));
});

test('a cancelled stdio release plan returns no partial plan and the next request succeeds', { timeout: 12_000 }, async t => {
  const p = await projectWorkspace(t);
  const { descriptor } = await p.cliJson('import');
  await p.save({ ...descriptor, scope: { tenantId: 'studio', gameId: 'lane' } });
  const { call, transport } = await p.connect();
  const controller = new AbortController();
  const send = transport.send.bind(transport);
  transport.send = async (message, options) => {
    const sending = send(message, options);
    if (message.method === 'tools/call' && message.params.name === 'kit_release_plan') {
      transport.send = send;
      controller.abort(new Error('Cancel release plan'));
    }
    return sending;
  };
  await assert.rejects(call('kit_release_plan', { target: 'self' }, { signal: controller.signal }), /cancel|abort/i);
  assert.deepEqual(output(await call('kit_release_plan', { target: 'self' })), await p.cliJson('release-plan', '--target', 'self'));
});
