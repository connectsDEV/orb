import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openReleaseController } from './index.mjs';

const alpha = { tenantId: 'alpha', gameId: 'council' };
const beta = { tenantId: 'beta', gameId: 'council' };
const controls = {
  console: 'https://console.bagle.example', identity: 'https://identity.bagle.example',
  signer: 'https://signer.bagle.example', operator: 'https://operator.bagle.example',
};
const definition = { runtime: 'managed-js', entry: 'game.mjs', preview: 'index.html' };
const council = new URL('../../kit/examples/council/', import.meta.url);
const pins = {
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
    const bytes = Buffer.from(readFileSync(new URL(path, council), 'utf8').replaceAll('\r\n', '\n'));
    assert.equal(hash(bytes), expected, path);
    return [path, bytes];
  }));
  if (marker) files['index.html'] = Buffer.concat([files['index.html'], Buffer.from(`\n<!-- ${marker} -->\n`)]);
  return {
    manifest: { version, files: Object.entries(files).map(([path, bytes]) =>
      entry(bytes, { path, visibility: path === 'game.mjs' ? 'server' : 'public' })), dependencies: [] },
    inputs: { files, dependencies: {} },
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

function stage(releases, scope, actor, id, expected) {
  const preview = releases.preview(actor.creator, scope, id);
  assert.deepEqual(localRead(releases, scope, preview), expected);
  releases.stage(actor.operator, scope, id);
  return preview;
}

function checkAndPromote(releases, scope, actor, id, expected) {
  const preview = releases.preview(actor.creator, scope, id);
  assert.deepEqual(localRead(releases, scope, preview), expected);
  releases.promote(actor.operator, scope, id);
  return preview;
}

function active(releases, scope, actor, data) {
  const id = build(releases, scope, actor, data);
  stage(releases, scope, actor, id, data.inputs.files['index.html']);
  checkAndPromote(releases, scope, actor, id, data.inputs.files['index.html']);
  return id;
}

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
  const oldPreview = stage(releases, alpha, a, one, first.inputs.files['index.html']);
  deny('forbidden', () => localRead(releases, alpha, oldPreview));
  deny('invalid_transition', () => releases.promote(a.operator, alpha, one));
  checkAndPromote(releases, alpha, a, one, first.inputs.files['index.html']);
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
  stage(releases, alpha, a, two, second.inputs.files['index.html']);
  assert.equal(releases.admit(a.player, alpha).artifact, one);
  const staged = checkAndPromote(releases, alpha, a, two, second.inputs.files['index.html']);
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
  stage(releases, alpha, a, rejected, refused.inputs.files['index.html']);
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
  const patch = Buffer.from(data.inputs.files['game.mjs']);
  patch[0] ^= 1;
  deny('input_changed', () => releases.build(a.creator, alpha, withDependency, { ...inputs, files: { ...inputs.files, 'game.mjs': patch } }));
  deny('invalid_input', () => releases.build(a.creator, alpha, withDependency, { ...inputs, files: { ...inputs.files, '.env': dependency } }));
  assert.deepEqual(releases.status(a.creator, alpha).artifacts, []);
  const { artifact: id } = releases.build(a.creator, alpha, withDependency, inputs);
  const ticket = releases.preview(a.creator, alpha, id);
  deny('not_found', () => localRead(releases, alpha, ticket, 'game.mjs'));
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

test('storage, local work, output, rate, concurrent tickets and expiry are bounded per tenant', t => {
  const host = local(t, { limits: { artifactBytes: 40_000, storageBytes: 40_000, workBytes: 5_000,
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
    data.inputs.files = { [path]: upload, 'index.html': data.inputs.files['index.html'] };
    data.manifest.files = [entry(upload, { path, visibility: 'server' }), data.manifest.files.find(item => item.path === 'index.html')];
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
