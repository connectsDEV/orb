import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { get } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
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
  const root = await mkdtemp(join(await realpath(tmpdir()), 'bagle-author-mcp-'));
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

  async function connect(project = directory) {
    const transport = new StdioClientTransport({
      command: process.execPath, args: [...args, '--project', project], stderr: 'pipe',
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
    'kit_check_view', 'kit_doctor', 'kit_preview_status', 'kit_project', 'kit_release_plan', 'kit_template', 'kit_verify_example',
  ]);
  for (const tool of tools.filter(({ name }) => ['kit_project', 'kit_preview_status', 'kit_release_plan'].includes(name))) {
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.equal(tool.annotations.openWorldHint, false);
    assert.equal(tool.outputSchema.type, 'object');
  }
  await rejected(proposed.call('kit_project', { path: '../' }), /invalid|unrecognized/i);
  await rejected(proposed.call('kit_preview_status', { path: '../', start: true }), /invalid|unrecognized/i);
  assert.deepEqual(output(await proposed.call('kit_preview_status')), { status: 'unconfigured' });
  await rejected(proposed.call('kit_release_plan', { target: 'self', path: '../' }), /invalid|unrecognized/i);
  await rejected(proposed.call('kit_release_plan', { target: 'preview' }), /invalid|target/i);
  await rejected(proposed.call('kit_release_plan', { target: 'self' }), /Review and save bagle\.json before planning\./);
  const proposal = output(await proposed.call('kit_project'));
  assert.equal(proposal.status, 'proposed');
  assert.deepEqual(proposal, await p.cliJson('import'));
  const applied = { ...proposal.descriptor, scope: { tenantId: 'studio', gameId: 'lane' } };
  await p.save(applied);
  await rejected(proposed.call('kit_project'), /restart MCP/i);
  await rejected(proposed.call('kit_preview_status'), /restart MCP/i);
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

test('developer approval serves only captured public bytes; MCP observes the bound snapshot without a URL', { timeout: 12_000 }, async t => {
  const p = await projectWorkspace(t);
  const { descriptor } = await p.cliJson('import');
  const html = '<!doctype html><title>Lane</title><script type="module" src="./lane.mjs"></script>';
  const script = "document.title += ' ready';";
  await mkdir(join(p.directory, 'web'));
  await writeFile(join(p.directory, 'web', 'lane.html'), html);
  await writeFile(join(p.directory, 'web', 'lane.mjs'), script);
  await p.save({
    ...descriptor, scope: { tenantId: 'studio', gameId: 'lane' }, preview: 'web/lane.html',
    files: [
      { path: 'server.mjs', visibility: 'server' },
      { path: 'web/lane.html', visibility: 'public' },
      { path: 'web/lane.mjs', visibility: 'public' },
    ],
  });
  const bound = await p.connect();
  const status = async expected => assert.deepEqual(output(await bound.call('kit_preview_status')), { status: expected });
  const child = spawn(process.execPath, [cli, 'preview', p.directory]);
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  let errors = '';
  child.stderr.setEncoding('utf8').on('data', text => { errors += text; });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const review = JSON.parse((await lines.next()).value);
  assert.deepEqual(review.files, output(await bound.call('kit_project')).files);
  assert.match(review.reviewId, /^[0-9a-f]{64}$/);
  await status('stopped');
  child.stdin.write(`preview ${review.reviewId}\n`);
  const ready = JSON.parse((await lines.next()).value);
  const url = new URL(ready.url);
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.pathname, '/web/lane.html');
  assert.equal(ready.reviewId, review.reviewId);
  await status('running');

  const foreignHost = await new Promise((resolve, reject) => {
    get(url, { headers: { Host: 'other.example' } }, response => {
      response.resume();
      resolve(response.statusCode);
    }).on('error', reject);
  });
  assert.equal(foreignHost, 403);
  const page = await fetch(url);
  assert.equal(await page.text(), html);
  assert.match(page.headers.get('content-security-policy'), /connect-src 'none'/);
  assert.equal(page.headers.get('cache-control'), 'no-store');
  const module = new URL('./lane.mjs', url);
  await writeFile(join(p.directory, 'web', 'lane.mjs'), 'private-project-marker');
  const captured = await fetch(module);
  assert.match(captured.headers.get('content-type'), /javascript/);
  assert.equal(await captured.text(), script);
  await status('stale');
  for (const path of ['/server.mjs', '/bagle.json', '/index.html', '/.env', '/web/%6cane.mjs', '/web/lane.mjs?x']) {
    assert.equal((await fetch(new URL(path, url))).status, 404, path);
  }
  assert.equal((await fetch(url, { method: 'POST' })).status, 405);
  assert.equal((await fetch(url, { headers: { Origin: 'https://other.example' } })).status, 403);
  await writeFile(join(p.directory, 'web', 'lane.mjs'), script);
  await status('running');
  const closed = once(child, 'close');
  child.stdin.end();
  assert.deepEqual(await closed, [0, null], errors);
  await status('stopped');
  assert.doesNotMatch(errors, /never-execute-marker|private-project-marker/);
  await assert.rejects(fetch(url), /fetch failed/);
});

test('one preview per directory identity survives a competing start and recovers after interruption', { timeout: 15_000 }, async t => {
  const p = await projectWorkspace(t);
  const { descriptor } = await p.cliJson('import');
  await p.save({ ...descriptor, scope: { tenantId: 'studio', gameId: 'lane' } });
  const bound = await p.connect(process.platform === 'win32' ? join(p.root, 'MY GAME') : p.directory);
  const status = async expected => assert.deepEqual(output(await bound.call('kit_preview_status')), { status: expected });

  async function approve() {
    const child = spawn(process.execPath, [cli, 'preview', p.directory]);
    const closed = once(child, 'close');
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
    child.stderr.resume();
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const review = JSON.parse((await lines.next()).value);
    child.stdin.write(`preview ${review.reviewId}\n`);
    return { child, closed, ready: (await lines.next()).value };
  }

  const original = await approve();
  const { url } = JSON.parse(original.ready);
  await status('running');
  const competing = await approve();
  assert.equal(competing.ready, undefined);
  assert.deepEqual(await competing.closed, [1, null]);
  await status('running');
  assert.equal(await (await fetch(url)).text(), '<!doctype html><title>Lane</title>');

  original.child.kill('SIGKILL');
  await original.closed;
  await status('stopped');
  const restarted = await approve();
  assert.equal(JSON.parse(restarted.ready).status, 'running');
  await status('running');
  if (process.platform === 'win32') restarted.child.stdin.end();
  else restarted.child.kill('SIGTERM');
  assert.deepEqual(await restarted.closed, [0, null]);
  await status('stopped');
});

test('bound tools sanitize descriptor refusals and reject a substituted project directory', { timeout: 12_000 }, async t => {
  const p = await projectWorkspace(t);
  const { descriptor } = await p.cliJson('import');
  await p.save({ ...descriptor, scope: { tenantId: 'studio', gameId: 'lane' }, protocol: 'private-project-marker' });
  const bad = await p.connect();
  await rejected(bad.call('kit_preview_status'), /Unsupported room protocol/);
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

test('cancelled stdio planning and preview inspection leave the bound session usable', { timeout: 12_000 }, async t => {
  const p = await projectWorkspace(t);
  const { descriptor } = await p.cliJson('import');
  await p.save({ ...descriptor, scope: { tenantId: 'studio', gameId: 'lane' } });
  const { call, transport } = await p.connect();
  const send = transport.send.bind(transport);
  for (const [name, input] of [['kit_release_plan', { target: 'self' }], ['kit_preview_status', {}]]) {
    const controller = new AbortController();
    transport.send = async (message, options) => {
      const sending = send(message, options);
      if (message.method === 'tools/call' && message.params.name === name) {
        transport.send = send;
        controller.abort(new Error('Cancel inspection'));
      }
      return sending;
    };
    await assert.rejects(call(name, input, { signal: controller.signal }), /cancel|abort/i);
  }
  assert.deepEqual(output(await call('kit_preview_status')), { status: 'stopped' });
  assert.deepEqual(output(await call('kit_release_plan', { target: 'self' })), await p.cliJson('release-plan', '--target', 'self'));
});
