import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { inspectProject, planRelease } from '../../kit/project.mjs';
import { openReleaseController } from './index.mjs';

const alpha = { tenantId: 'alpha', gameId: 'council' };
const beta = { tenantId: 'beta', gameId: 'council' };
const controls = {
  console: 'https://console.bagle.example', identity: 'https://identity.bagle.example',
  signer: 'https://signer.bagle.example', operator: 'https://operator.bagle.example',
};
const definition = { runtime: 'managed-js', entry: 'server/game.mjs', preview: 'index.html' };
const council = new URL('../../kit/examples/council/', import.meta.url);
const bagleClient = new URL('../../kit/client.mjs', import.meta.url);
const publicImport = 'bagle/client.mjs';
const pins = {
  [publicImport]: '2d9247be708ce7472e1becdfb6e110533853856dac1056308301f4e4670f8d57',
  'index.html': '0fb0480ab857cacfd80083c448ec1f5aa559dad0d5e46cd26033575126cd8fe0',
  'game.mjs': 'c36f5f803c8fe605672a12498b55e7c190c2226d22c42070410a181724f90839',
  'client.mjs': 'e984dc281d824c0ee4ece75549393bf0bd8368f1c4c7d41065a598439b92028e',
  'council.css': '67b50788ac7986ec2074e1871f70469a71a977cef968d570e6b805455ae1f99a',
};
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const deny = (code, action) => assert.throws(action, { name: 'ReleaseError', code });
const entry = (bytes, fields) => ({ ...fields, bytes: bytes.length, sha256: hash(bytes) });

function fixture(version, marker = '') {
  // Use exact existing Council bytes as inert input; don't import a game module or open an HTML page.
  const files = Object.fromEntries(Object.entries(pins).map(([path, expected]) => {
    const source = path === publicImport ? bagleClient : new URL(path, council);
    const bytes = Buffer.from(readFileSync(source, 'utf8').replaceAll('\r\n', '\n'));
    assert.equal(hash(bytes), expected, path);
    return [path, bytes];
  }));
  if (marker) files['index.html'] = Buffer.concat([files['index.html'], Buffer.from(`\n<!-- ${marker} -->\n`)]);
  // Council imports this definition on the browser side; its identical server entry is a separate private path.
  files[definition.entry] = files['game.mjs'];
  return {
    manifest: { version, files: Object.entries(files).map(([path, bytes]) =>
      entry(bytes, { path, visibility: path === definition.entry ? 'server' : 'public' })), dependencies: [] },
    inputs: { files, dependencies: {} },
  };
}

function closureFixture({ html = '<!doctype html><title>Closure</title>', server = 'export {};',
  publicFiles = {}, serverFiles = {}, dependencies = {} } = {}) {
  const files = Object.fromEntries(Object.entries({
    'index.html': html, [definition.entry]: server, ...publicFiles, ...serverFiles,
  }).map(([path, bytes]) => [path, Buffer.from(bytes)]));
  const pinned = Object.fromEntries(Object.entries(dependencies).map(([name, bytes]) => [name, Buffer.from(bytes)]));
  return {
    manifest: {
      version: 'closure',
      files: Object.entries(files).map(([path, bytes]) => entry(bytes, {
        path, visibility: path === definition.entry || Object.hasOwn(serverFiles, path) ? 'server' : 'public',
      })),
      dependencies: Object.entries(pinned).map(([name, bytes]) => entry(bytes, { name, version: '1.0.0' })),
    },
    inputs: { files, dependencies: pinned },
  };
}

function local(t, { limits, database = ':memory:' } = {}) {
  let clock = 1000;
  const open = () => openReleaseController({ database, gameDomain: 'release.test', controlOrigins: controls, limits, clock: () => clock });
  let controller = open();
  t.after(() => controller.close());
  return {
    get authority() { return controller.authority; }, get releases() { return controller.releases; },
    tick(ms) { clock += ms; },
    restart() { controller.close(); controller = open(); },
  };
}

function credentials(authority, scope, manifest = definition) {
  authority.register(scope, manifest);
  return Object.fromEntries(['creator', 'reviewer', 'operator', 'player'].map(role => [role, authority.issue(scope, role, 20_000).token]));
}

function build(releases, scope, actor, data) {
  const review = releases.plan(actor.creator, scope, data.manifest);
  assert.equal(releases.approve(actor.reviewer, scope, data.manifest, review.reviewId), review.id);
  return releases.build(actor.creator, scope, data.manifest, data.inputs).artifact;
}

function localRead(releases, scope, ticket, path = 'index.html') {
  return Buffer.from(releases.invoke(ticket.token, scope, { origin: ticket.origin, op: 'read', path }));
}

function readPublic(releases, scope, preview, data, skip) {
  for (const { path, visibility } of data.manifest.files) {
    if (visibility === 'public' && path !== skip) {
      assert.deepEqual(localRead(releases, scope, preview, path), data.inputs.files[path], path);
    }
  }
}

function stage(releases, scope, actor, id, data) {
  const preview = releases.preview(actor.creator, scope, id);
  readPublic(releases, scope, preview, data);
  releases.stage(actor.operator, scope, id);
  return preview;
}

function checkAndPromote(releases, scope, actor, id, data) {
  const preview = releases.preview(actor.creator, scope, id);
  readPublic(releases, scope, preview, data);
  releases.promote(actor.operator, scope, id);
  return preview;
}

function active(releases, scope, actor, data) {
  const id = build(releases, scope, actor, data);
  stage(releases, scope, actor, id, data);
  checkAndPromote(releases, scope, actor, id, data);
  return id;
}

test('unsigned author plans match the controller before and after a reviewed build', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'bagle-author-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const scope = { tenantId: 'studio', gameId: 'lane' };
  const files = { 'index.html': Buffer.from('<p>A</p>'), 'server.mjs': Buffer.from('throw new Error("not executable")') };
  for (const [name, bytes] of Object.entries(files)) writeFileSync(join(directory, name), bytes);
  const { descriptor } = await inspectProject(directory);
  const save = base => writeFileSync(join(directory, 'bagle.json'), JSON.stringify({ ...descriptor, scope, base }));
  save(null);
  const { authority, releases } = local(t);
  const actor = credentials(authority, scope, { runtime: 'tenant-vm', entry: 'server.mjs', preview: 'index.html' });
  async function compare() {
    const plan = await planRelease(directory, 'self');
    const review = releases.plan(actor.creator, scope, plan.snapshot.manifest);
    assert.equal(plan.snapshot.id, review.id);
    assert.equal(plan.reviewId, review.reviewId);
    assert.equal(plan.rollback, review.base);
    assert.deepEqual(plan.changes, review.changes);
    return plan.snapshot;
  }
  const first = await compare();
  const id = active(releases, scope, actor, { manifest: first.manifest, inputs: { files, dependencies: {} } });
  assert.equal(id, first.id);
  save(first);
  writeFileSync(join(directory, 'index.html'), '<p>B</p>');
  assert.notEqual((await compare()).id, id);
});

test('reviewed Council revisions recover a failed promotion across restart without affecting another tenant', t => {
  const directory = mkdtempSync(join(tmpdir(), 'bagle-releases-'));
  const host = local(t, { database: join(directory, 'releases.sqlite') });
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  let { releases } = host;
  const a = credentials(host.authority, alpha);
  const b = credentials(host.authority, beta);
  const first = fixture('1.0.0');
  const second = fixture('1.0.1', 'reviewed preview copy');
  const one = build(releases, alpha, a, first);
  const other = active(releases, beta, b, first);
  assert.notEqual(one, other);
  assert.equal(releases.status(a.creator, alpha).active, null);
  deny('unavailable', () => releases.admit(a.player, alpha));
  const revokedPreview = releases.preview(a.creator, alpha, one);
  host.authority.revoke(alpha, revokedPreview.token);
  deny('forbidden', () => localRead(releases, alpha, revokedPreview));
  deny('invalid_transition', () => releases.stage(a.operator, alpha, one));
  const oldPreview = stage(releases, alpha, a, one, first);
  deny('forbidden', () => localRead(releases, alpha, oldPreview));
  deny('invalid_transition', () => releases.promote(a.operator, alpha, one));
  checkAndPromote(releases, alpha, a, one, first);
  const liveA = releases.admit(a.player, alpha);
  const liveB = releases.admit(b.player, beta);
  const review = releases.plan(a.creator, alpha, second.manifest);
  assert.equal(review.base, one);
  assert.deepEqual(review.changes.files.map(item => [item.before.path, item.before.sha256, item.after.path]),
    [['index.html', pins['index.html'], 'index.html']]);
  assert.notEqual(review.changes.files[0].after.sha256, pins['index.html']);
  const two = build(releases, alpha, a, second);
  deny('forbidden', () => releases.status(a.creator, beta));
  deny('not_found', () => releases.preview(b.creator, beta, two));
  deny('forbidden', () => localRead(releases, alpha, liveB));
  deny('forbidden', () => localRead(releases, alpha, { ...liveA, origin: liveB.origin }));
  stage(releases, alpha, a, two, second);
  assert.equal(releases.admit(a.player, alpha).artifact, one);
  const staged = checkAndPromote(releases, alpha, a, two, second);
  const liveCandidate = releases.admit(a.player, alpha);
  assert.equal(liveCandidate.artifact, two);
  assert.deepEqual(localRead(releases, alpha, liveA), first.inputs.files['index.html']);
  assert.deepEqual(localRead(releases, alpha, liveCandidate), second.inputs.files['index.html']);
  deny('draining', () => releases.finishDrain(a.operator, alpha, one));
  assert.deepEqual(localRead(releases, beta, liveB), first.inputs.files['index.html']);

  host.restart();
  ({ releases } = host);
  assert.deepEqual(releases.fail(a.operator, alpha, two), { active: one });
  assert.equal(releases.status(a.creator, alpha).artifacts.find(item => item.id === two).state, 'failed');
  assert.equal(releases.admit(a.player, alpha).artifact, one);
  assert.deepEqual(localRead(releases, alpha, liveA), first.inputs.files['index.html']);
  for (const ticket of [liveCandidate, staged, revokedPreview, oldPreview]) deny('forbidden', () => localRead(releases, alpha, ticket));
  deny('forbidden', () => releases.status(b.creator, alpha));
  deny('forbidden', () => localRead(releases, beta, liveA));
  assert.equal(releases.status(b.creator, beta).active, other);
  assert.deepEqual(localRead(releases, beta, liveB), first.inputs.files['index.html']);
});

test('a staged refusal does not switch admission; explicit rollback drains established live tickets', t => {
  const { authority, releases } = local(t, { limits: { ticketMs: 15 } });
  const a = credentials(authority, alpha);
  const first = fixture('1');
  const one = active(releases, alpha, a, first);
  const refused = fixture('2', 'rejected at stage');
  const rejected = build(releases, alpha, a, refused);
  stage(releases, alpha, a, rejected, refused);
  assert.deepEqual(releases.fail(a.operator, alpha, rejected), { active: one });
  deny('invalid_transition', () => releases.promote(a.operator, alpha, rejected));
  const second = fixture('3', 'second release');
  const two = active(releases, alpha, a, second);
  const old = releases.admit(a.player, alpha);
  assert.deepEqual(releases.rollback(a.operator, alpha, two), { active: one });
  assert.equal(releases.admit(a.player, alpha).artifact, one);
  assert.deepEqual(localRead(releases, alpha, old), second.inputs.files['index.html']);
  deny('draining', () => releases.finishDrain(a.operator, alpha, two));
  releases.end(old.token, alpha);
  releases.finishDrain(a.operator, alpha, two);
  releases.discard(a.operator, alpha, two);
  deny('forbidden', () => localRead(releases, alpha, old));
  const recycled = { ...second.manifest, files: refused.manifest.files };
  const review = releases.plan(a.creator, alpha, recycled);
  releases.approve(a.reviewer, alpha, recycled, review.reviewId);
  deny('conflict', () => releases.build(a.creator, alpha, recycled, refused.inputs));
});

test('only exact reviewed inputs are packaged; no lifecycle scripts, secret reads or manual server edits', t => {
  const { authority, releases } = local(t);
  const a = credentials(authority, alpha);
  const data = fixture('1');
  const dependency = Buffer.from('reviewed inert dependency closure entry');
  const withDependency = { ...data.manifest, dependencies: [entry(dependency, { name: '@fixture/data', version: '1.2.3' })] };
  let review = releases.plan(a.creator, alpha, data.manifest);
  deny('forbidden', () => releases.approve(a.creator, alpha, data.manifest, review.reviewId));
  releases.approve(a.reviewer, alpha, data.manifest, review.reviewId);
  deny('review_required', () => releases.build(a.creator, alpha, withDependency, data.inputs));
  deny('review_changed', () => releases.approve(a.reviewer, alpha, withDependency, review.reviewId));
  deny('invalid_input', () => releases.plan(a.creator, alpha, { ...withDependency, scripts: { build: 'deny' } }));
  deny('invalid_input', () => releases.plan(a.creator, alpha, { ...withDependency, files: [
    ...withDependency.files, entry(dependency, { path: '../operator.key', visibility: 'public' }),
  ] }));
  review = releases.plan(a.creator, alpha, withDependency);
  assert.deepEqual(review.changes.dependencies, [{ before: null, after: withDependency.dependencies[0] }]);
  releases.approve(a.reviewer, alpha, withDependency, review.reviewId);
  const inputs = { ...data.inputs, dependencies: { '@fixture/data': dependency } };
  const altered = Buffer.from(dependency);
  altered[0] ^= 1;
  deny('input_changed', () => releases.build(a.creator, alpha, withDependency, { ...inputs, dependencies: { '@fixture/data': altered } }));
  const patch = Buffer.from(data.inputs.files[definition.entry]);
  patch[0] ^= 1;
  deny('input_changed', () => releases.build(a.creator, alpha, withDependency, { ...inputs, files: { ...inputs.files, [definition.entry]: patch } }));
  deny('invalid_input', () => releases.build(a.creator, alpha, withDependency, { ...inputs, files: { ...inputs.files, '.env': dependency } }));
  assert.deepEqual(releases.status(a.creator, alpha).artifacts, []);
  const { artifact: id } = releases.build(a.creator, alpha, withDependency, inputs);
  const ticket = releases.preview(a.creator, alpha, id);
  deny('not_found', () => localRead(releases, alpha, ticket, definition.entry));
  deny('invalid_input', () => localRead(releases, alpha, ticket, '../../.env'));
  for (const op of ['egress', 'secret', 'write']) {
    deny('capability_denied', () => releases.invoke(ticket.token, alpha, { op, origin: ticket.origin, path: 'index.html' }));
  }
  deny('isolation_unavailable', () => releases.invoke(ticket.token, alpha, { op: 'execute', origin: ticket.origin, path: 'game.mjs' }));
  assert.deepEqual(localRead(releases, alpha, ticket), data.inputs.files['index.html']);
  const plan = releases.executionPlan(a.creator, alpha, id);
  assert.equal(plan.status, 'isolation_unavailable');
  assert.equal(plan.invocation.isolation, 'dynamic-worker');
  assert.equal(plan.invocation.globalOutbound, null);
  assert.deepEqual(plan.invocation.bindings, []);
  assert.equal(plan.invocation.subRequests, 0);
  for (const origin of Object.values(controls)) {
    deny('forbidden', () => localRead(releases, alpha, { ...ticket, origin }));
  }
  deny('forbidden', () => localRead(releases, alpha, { ...ticket, origin: plan.origins.live }));
  deny('unsafe_origin', () => openReleaseController({ database: ':memory:', gameDomain: 'games.bagle.example', controlOrigins: controls }));
});

test('an omitted Council import spends a build slot without changing either tenant or retaining the version', t => {
  const host = local(t, { limits: { builds: 3, windowMs: 50 } });
  const { authority, releases } = host;
  const a = credentials(authority, alpha);
  const b = credentials(authority, beta);
  const first = fixture('first');
  const one = active(releases, alpha, a, first);
  const other = active(releases, beta, b, first);
  const betaLive = releases.admit(b.player, beta);
  const prior = releases.status(a.creator, alpha);

  const missing = fixture('second', 'candidate');
  delete missing.inputs.files[publicImport];
  missing.manifest.files = missing.manifest.files.filter(item => item.path !== publicImport);
  const review = releases.plan(a.creator, alpha, missing.manifest);
  host.tick(50);
  deny('review_required', () => releases.build(a.creator, alpha, missing.manifest, missing.inputs));
  releases.approve(a.reviewer, alpha, missing.manifest, review.reviewId);
  const changed = Buffer.from(missing.inputs.files[definition.entry]);
  changed[0] ^= 1;
  deny('input_changed', () => releases.build(a.creator, alpha, missing.manifest, {
    ...missing.inputs, files: { ...missing.inputs.files, [definition.entry]: changed },
  }));
  deny('unreviewed_dependency', () => releases.build(a.creator, alpha, missing.manifest, missing.inputs));
  deny('build_quota', () => releases.build(a.creator, alpha, missing.manifest, missing.inputs));
  assert.deepEqual(releases.status(a.creator, alpha), prior);
  deny('not_found', () => releases.preview(a.creator, alpha, review.id));
  assert.equal(releases.admit(a.player, alpha).artifact, one);
  assert.equal(releases.admit(b.player, beta).artifact, other);
  assert.deepEqual(localRead(releases, beta, betaLive, publicImport), first.inputs.files[publicImport]);

  host.tick(50);
  deny('unreviewed_dependency', () => releases.build(a.creator, alpha, missing.manifest, missing.inputs));
  const repaired = fixture('second', 'candidate');
  deny('review_required', () => releases.build(a.creator, alpha, repaired.manifest, repaired.inputs));
  assert.equal(releases.admit(a.player, alpha).artifact, one);
  const two = active(releases, alpha, a, repaired);
  assert.equal(releases.admit(a.player, alpha).artifact, two);
  assert.deepEqual(localRead(releases, beta, betaLive, publicImport), first.inputs.files[publicImport]);
});

test('reviewed builds accept exact cyclic modules and a pinned server package without treating comments and strings as loads', t => {
  const { authority, releases } = local(t);
  const actor = credentials(authority, alpha);
  const data = closureFixture({
    html: `<!doctype html><link rel="StyleSheet" href="theme.css">
      <link rel="modulepreload" href="/ui/start.mjs">
      <script type="module">import './ui/start.mjs';</script>
      <script src="./classic.js"></script>`,
    server: `import '@fixture/runtime'; export const boot = () => import('./second.mjs');
      const label = { process: 'process.env', env: 'import.meta.env' };
      export class Job { #process; read() { return this.#process; } }
      export const metadata = [label.process, label.env, import.meta.url];`,
    serverFiles: { 'server/second.mjs': `export { boot, boot as process } from "./game.mjs";
      import { process as run } from "./names.mjs"; process: { if (run) break process; }`,
      'server/names.mjs': 'const run = () => {}; export { run as process };' },
    publicFiles: {
      'ui/start.mjs': `export { other } from './other.mjs';
        export const start = 1;
        // import "./missing-comment.mjs";
        const note = "require('missing-text')";`,
      'ui/other.mjs': `export const other = () => import('../ui/start.mjs');`,
      'classic.js': `void import('./ui/start.mjs');`,
      'theme.css': 'body { color: black; }',
    },
    dependencies: { '@fixture/runtime': 'opaque reviewed package bytes' },
  });
  const id = active(releases, alpha, actor, data);
  const live = releases.admit(actor.player, alpha);
  assert.equal(live.artifact, id);
  assert.deepEqual(localRead(releases, alpha, live, 'ui/start.mjs'), data.inputs.files['ui/start.mjs']);
  deny('not_found', () => localRead(releases, alpha, live, 'server/second.mjs'));
});

for (const [description, settings, code = 'unreviewed_dependency'] of [
  ['a transitive re-export', {
    html: '<script type="module" src="ui/start.mjs"></script>',
    publicFiles: { 'ui/start.mjs': 'export * from "./next.mjs";', 'ui/next.mjs': 'export { value } from "../omitted.mjs";' },
  }],
  ['a stylesheet in a nested template', {
    html: '<template><template><link rel="alternate STYLEsheet" href="omit&#116;ed.css"></template></template>',
  }],
  ['a public module importing a private module', {
    html: '<script type="module">import "./server/game.mjs";</script>',
  }],
  ['a server module importing a public module', {
    server: 'import "../ui.mjs";', publicFiles: { 'ui.mjs': 'export {};' },
  }],
  ['an undeclared server package', { server: 'import "@fixture/runtime";' }],
  ['a subpath of a pinned server package', {
    server: 'import "@fixture/runtime/subpath";', dependencies: { '@fixture/runtime': 'opaque bytes' },
  }],
  ['a public bare import even when it is a pinned server package', {
    html: '<script type="module">import "@fixture/runtime";</script>', dependencies: { '@fixture/runtime': 'opaque bytes' },
  }],
  ['a pinned name that would select an ambient Node builtin', {
    server: 'export * from "fs";', dependencies: { fs: 'opaque bytes' },
  }],
  ['an encoded escape to a listed module', {
    html: '<script src="ui/&#37;2e&#37;2e/listed.js"></script>',
    publicFiles: { 'listed.js': 'void 0;' },
  }],
  ['an escape above artifact root', {
    html: '<script src="../listed.js"></script>', publicFiles: { 'listed.js': 'void 0;' },
  }],
  ['a URL with a query even when the file is listed', {
    html: '<link rel="modulepreload" href="listed.js?v=1">', publicFiles: { 'listed.js': 'export {};' },
  }],
  ['a module URL that resolves to a directory instead of the listed file', {
    html: '<script src="listed.js/other/.."></script>', publicFiles: { 'listed.js': 'void 0;' },
  }],
  ['a protocol-relative script URL', { html: '<script src="//example.test/remote.mjs"></script>' }],
  ['a computed import', { server: 'export const boot = name => import(`./${name}.mjs`);' }],
  ['a CommonJS load of a pinned name', {
    server: 'module["require"]("@fixture/runtime");', dependencies: { '@fixture/runtime': 'opaque bytes' },
  }],
  ['a server environment read', { server: 'export const read = () => process.env.VALUE;' }],
  ['a shadowed process parameter', { server: 'export const read = process => process.env;' }],
  ['a process handle passed to another function', { server: 'inspect(process);' }],
  ['an inline global process read', { html: '<script>globalThis.process?.env.VALUE</script>' }],
  ['a Window process read', { html: '<script>window.process.env.VALUE</script>' }],
  ['a classic top-level process read', { html: '<script>this.process.env.VALUE</script>' }],
  ['a browser-global destructured process', { html: '<script>const {process: runtime} = self;</script>' }],
  ['an imported process binding', { server: 'import { run as process } from "./names.mjs";',
    serverFiles: { 'server/names.mjs': 'export const run = 1;' } }],
  ['a computed global process read', { server: 'global[`process`].env.VALUE;' }],
  ['a destructured process handle', { server: 'const { process: runtime } = globalThis;' }],
  ['a public bundler environment read', { publicFiles: { 'ui.mjs': 'export const env = import.meta.env;' } }],
  ['a computed bundler environment read', { server: 'export const value = import.meta["env"].VALUE;' }],
  ['a dynamic module metadata key', { server: 'export const read = key => import.meta[key];' }],
  ['a destructured bundler environment', { html: '<script type="module">const {env: config} = import.meta;</script>' }],
  ['a destructured CommonJS loader', { server: 'const { require: load } = module; load("omitted");' }],
  ['a reassigned CommonJS loader', { server: 'let load; ({ ["require"]: load } = globalThis); load("omitted");' }],
  ['an embedded document with its own script', {
    html: '<iframe srcdoc="&lt;script src=omitted.js&gt;&lt;/script&gt;"></iframe>',
  }],
  ['an inline event handler in a template', { html: '<template><button onclick="run()">Play</button></template>' }],
  ['an executable navigation target', { html: '<a href=" Java&#9;Script:run()">Play</a>' }],
  ['a nested browsing context', { html: '<iframe src="other.html"></iframe>' }],
  ['an embedded object', { html: '<object data="other.html"></object>' }],
  ['a declarative SVG attribute change', { html: '<svg><a><set attributeName="href" to="next.html"/></a></svg>' }],
  ['an automatic document redirect', { html: '<meta http-equiv="Refresh" content="0;url=other.html">' }],
  ['an import map', { html: '<script type="importmap">{"imports":{}}</script>' }],
  ['a base URL', { html: '<base href="/"><title>Closure</title>' }],
  ['a script loader with an unreviewed module type', {
    html: '<script type="speculationrules">{"prefetch":[]}</script>',
  }],
  ['a script disguised as a non-JavaScript asset', {
    html: '<script type="module" src="./image.png"></script>', publicFiles: { 'image.png': 'import "./omitted.mjs";' },
  }],
  ['invalid UTF-8', { server: Buffer.from([0xc3, 0x28]) }, 'invalid_input'],
  ['invalid inline module syntax', { html: '<script type="module">export const = 1;</script>' }, 'invalid_input'],
  ['invalid HTML syntax', { html: '<script src="a.js" src="b.js"></script>' }, 'invalid_input'],
]) {
  test(`a reviewed build refuses ${description}`, t => {
    const { authority, releases } = local(t);
    const actor = credentials(authority, alpha);
    const data = closureFixture(settings);
    deny(code, () => build(releases, alpha, actor, data));
    deny('unavailable', () => releases.admit(actor.player, alpha));
  });
}

test('storage, local work, output, rate, concurrent tickets and expiry are bounded per tenant', t => {
  const host = local(t, { limits: { artifactBytes: 55_000, storageBytes: 55_000, workBytes: 5_000,
    readBytes: 6_000, requests: 3, windowMs: 50, concurrent: 1, ticketMs: 60 } });
  const { authority, releases } = host;
  const a = credentials(authority, alpha);
  const b = credentials(authority, beta);
  const data = fixture('1');
  const one = build(releases, alpha, a, data);
  const other = build(releases, beta, b, data);
  const second = fixture('2', 'second revision');
  const review = releases.plan(a.creator, alpha, second.manifest);
  releases.approve(a.reviewer, alpha, second.manifest, review.reviewId);
  deny('storage_quota', () => releases.build(a.creator, alpha, second.manifest, second.inputs));
  const ticket = releases.preview(a.creator, alpha, one);
  deny('request_quota', () => releases.preview(a.creator, alpha, one));
  const otherTicket = releases.preview(b.creator, beta, other);
  deny('work_quota', () => localRead(releases, alpha, ticket, 'council.css'));
  deny('response_quota', () => localRead(releases, alpha, ticket, 'client.mjs'));
  assert.deepEqual(localRead(releases, alpha, ticket), data.inputs.files['index.html']);
  deny('request_quota', () => localRead(releases, alpha, ticket));
  assert.deepEqual(localRead(releases, beta, otherTicket), data.inputs.files['index.html']);
  host.tick(50);
  assert.deepEqual(localRead(releases, alpha, ticket), data.inputs.files['index.html']);
  authority.revoke(alpha, a.creator);
  deny('forbidden', () => localRead(releases, alpha, ticket));
  const creator = authority.issue(alpha, 'creator', 20_000).token;
  assert.equal(releases.preview(creator, alpha, one).artifact, one);
  host.tick(10);
  deny('forbidden', () => localRead(releases, beta, otherTicket));
  host.tick(-10);
  deny('forbidden', () => localRead(releases, beta, otherTicket));
  releases.discard(a.operator, alpha, one);
  assert.equal(releases.build(creator, alpha, second.manifest, second.inputs).artifact, review.id);
});

test('one preview slot can verify Council’s public import closure and promote after restart', t => {
  const directory = mkdtempSync(join(tmpdir(), 'bagle-releases-'));
  const host = local(t, { database: join(directory, 'releases.sqlite'), limits: { concurrent: 1, grants: 5 } });
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  let { releases } = host;
  const a = credentials(host.authority, alpha);
  const b = credentials(host.authority, beta);
  const data = fixture('1');
  const one = build(releases, alpha, a, data);
  const other = active(releases, beta, b, data);
  const betaLive = releases.admit(b.player, beta);

  const preview = releases.preview(a.creator, alpha, one);
  readPublic(releases, alpha, preview, data, publicImport);
  deny('invalid_transition', () => releases.stage(a.operator, alpha, one));
  assert.deepEqual(localRead(releases, alpha, preview, publicImport), data.inputs.files[publicImport]);
  releases.stage(a.operator, alpha, one);

  const staged = releases.preview(a.creator, alpha, one);
  deny('forbidden', () => localRead(releases, alpha, preview));
  readPublic(releases, alpha, staged, data, publicImport);
  deny('invalid_transition', () => releases.promote(a.operator, alpha, one));

  host.restart();
  ({ releases } = host);
  assert.equal(releases.status(a.operator, alpha).staged, one);
  deny('invalid_transition', () => releases.promote(a.operator, alpha, one));
  assert.deepEqual(localRead(releases, alpha, staged, publicImport), data.inputs.files[publicImport]);
  releases.promote(a.operator, alpha, one);
  const live = releases.admit(a.player, alpha);
  assert.deepEqual(localRead(releases, alpha, live, publicImport), data.inputs.files[publicImport]);
  deny('forbidden', () => localRead(releases, alpha, staged));
  assert.equal(releases.status(b.operator, beta).active, other);
  assert.deepEqual(localRead(releases, beta, betaLive, publicImport), data.inputs.files[publicImport]);
});

test('failed builds and admission churn spend their own tenant budgets; retired credentials free capacity safely', t => {
  const host = local(t, { limits: { builds: 2, admissions: 3, grants: 5, windowMs: 50 } });
  const { authority, releases } = host;
  const a = credentials(authority, alpha);
  const b = credentials(authority, beta);
  const data = fixture('1');
  const review = releases.plan(a.creator, alpha, data.manifest);
  releases.approve(a.reviewer, alpha, data.manifest, review.reviewId);
  const modified = Buffer.from(data.inputs.files[definition.entry]);
  modified[0] ^= 1;
  const bad = { ...data.inputs, files: { ...data.inputs.files, [definition.entry]: modified } };
  for (let attempt = 0; attempt < 2; attempt++) {
    deny('input_changed', () => releases.build(a.creator, alpha, data.manifest, bad));
  }
  deny('build_quota', () => releases.build(a.creator, alpha, data.manifest, data.inputs));
  const other = build(releases, beta, b, data);
  host.tick(50);
  const one = releases.build(a.creator, alpha, data.manifest, data.inputs).artifact;
  const extra = authority.issue(alpha, 'reviewer', 20_000);
  deny('grant_quota', () => authority.issue(alpha, 'player', 20_000));
  deny('grant_quota', () => releases.preview(a.creator, alpha, one));
  authority.revoke(alpha, extra.token);
  const first = releases.preview(a.creator, alpha, one);
  releases.end(first.token, alpha);
  const second = releases.preview(a.creator, alpha, one);
  releases.end(second.token, alpha);
  deny('admission_quota', () => releases.preview(a.creator, alpha, one));
  assert.deepEqual(localRead(releases, beta, releases.preview(b.creator, beta, other)), data.inputs.files['index.html']);
  host.tick(50);
  const next = releases.preview(a.creator, alpha, one);
  deny('forbidden', () => localRead(releases, alpha, first));
  deny('forbidden', () => localRead(releases, alpha, second));
  assert.deepEqual(localRead(releases, alpha, next), data.inputs.files['index.html']);
});

test('Wasm and self-hosted runtimes require containment the offline controller cannot provide', t => {
  const { authority, releases } = local(t);
  for (const [runtime, expectedIsolation, native] of [
    ['managed-wasm', 'dynamic-worker', false], ['tenant-vm', 'per-tenant-vm', false], ['native-vm', 'per-tenant-vm', true],
  ]) {
    const scope = { ...alpha, gameId: runtime };
    const path = runtime === 'managed-wasm' ? 'entry.wasm' : 'entry.bin';
    const actor = credentials(authority, scope, { runtime, entry: path, preview: 'index.html' });
    const upload = Buffer.from('intentionally not executable');
    const data = fixture('1');
    delete data.inputs.files[definition.entry];
    data.inputs.files[path] = upload;
    data.manifest.files = data.manifest.files.filter(item => item.visibility === 'public');
    data.manifest.files.push(entry(upload, { path, visibility: 'server' }));
    const id = build(releases, scope, actor, data);
    const plan = releases.executionPlan(actor.creator, scope, id);
    assert.equal(plan.invocation.isolation, expectedIsolation);
    assert.equal(plan.invocation.dedicatedNativeSimulation, native);
    assert.equal(plan.build.network, 'none');
    assert.equal(plan.status, 'isolation_unavailable');
    const ticket = releases.preview(actor.creator, scope, id);
    deny('isolation_unavailable', () => releases.invoke(ticket.token, scope, { op: 'execute', origin: ticket.origin, path }));
  }
});
