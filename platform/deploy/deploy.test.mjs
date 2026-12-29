import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { captureBundle, openDeployment, readBundle } from './index.mjs';

async function project(t) {
  const directory = await mkdtemp(join(tmpdir(), 'release-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const descriptor = {
    protocol: 'bagle/room/v2', scope: { tenantId: 'studio', gameId: 'lane' },
    entry: 'game.mjs', preview: 'index.html', base: null,
    files: [{ path: 'index.html', visibility: 'public' }, { path: 'game.mjs', visibility: 'server' }],
  };
  const save = () => writeFile(join(directory, 'bagle.json'), JSON.stringify(descriptor));
  const revise = text => writeFile(join(directory, 'index.html'), `<p>${text}</p>`);
  await save();
  await revise('first');
  await writeFile(join(directory, 'game.mjs'), 'throw new Error("must stay inert");');
  return { directory, descriptor, revise, save };
}

test('both targets package the same immutable public/private bytes with distinct host plans', async t => {
  const { directory, descriptor, save, revise } = await project(t);
  const self = await captureBundle(directory, 'self');
  const cloud = await captureBundle(directory, 'cloudflare');
  const read = bundle => JSON.parse(bundle.archive(bundle.digest));
  assert.equal(read(self).plan.status, 'unsigned');
  assert.equal(read(self).plan.host.listener, '127.0.0.1:0');
  assert.equal(read(cloud).plan.host.workers_dev, false);
  assert.deepEqual(read(cloud).plan.host.migrations[0].new_sqlite_classes, ['RoomServer']);
  assert.notEqual(self.plan.snapshot.id, cloud.plan.snapshot.id);
  assert.deepEqual(read(self).payload, read(cloud).payload);
  assert.equal(Buffer.from(read(self).payload.public['index.html'], 'base64').toString(), '<p>first</p>');
  assert(!('game.mjs' in read(self).payload.public));
  descriptor.files.reverse();
  await save();
  assert.equal((await captureBundle(directory, 'self')).archive(self.digest), self.archive(self.digest));
  await revise('next');
  const next = await captureBundle(directory, 'cloudflare', cloud);
  assert.equal(next.plan.changes.files.length, 1);
  assert.equal(next.plan.changes.files[0].before.path, 'index.html');
  assert.equal(next.plan.rollback, cloud.plan.snapshot.id);
  assert.equal(next.plan.changes.deployment.before.artifact, cloud.plan.snapshot.id);
  assert.equal(next.plan.changes.deployment.after.artifact, next.plan.snapshot.id);
  assert.deepEqual(next.plan.host.migrations, []);
  assert.throws(() => next.archive(cloud.digest), { code: 'review_changed' });
  await assert.rejects(captureBundle(directory, 'cloudflare', self), { code: 'base_changed' });
  await assert.rejects(captureBundle(directory, 'managed'), { code: 'unsupported_target' });
});

for (const target of ['self', 'cloudflare']) {
  test(`${target}: review is inert, rollback changes only new admissions, drain waits for finish`, async t => {
    const { directory, revise } = await project(t);
    const first = await captureBundle(directory, target);
    const host = openDeployment(first);
    t.after(() => host.close());
    assert.throws(() => host.build(first, 'unsigned'), { code: 'review_changed' });
    assert.deepEqual(host.status().artifacts, []);
    host.build(first, first.digest);
    const preview = await host.preview(first);
    try {
      assert.equal(await (await fetch(preview.url)).text(), '<p>first</p>');
      assert(!(await fetch(new URL('/game.mjs', preview.url))).ok);
    } finally { await preview.close(); }
    host.activate(first, first.digest);
    const original = host.admit();
    await revise('second');
    const next = await captureBundle(directory, target, first);
    assert.equal(host.status().artifacts.length, 1);
    await revise('third');
    const stale = await captureBundle(directory, target, first);
    host.build(next, next.digest);
    assert.throws(() => host.activate(next, stale.digest), { code: 'review_changed' });
    host.activate(next, next.digest);
    const pinned = host.admit();
    assert.throws(() => host.build(stale, stale.digest), { code: 'review_changed' });
    assert.throws(() => host.rollback(first.digest), { code: 'review_changed' });
    const rollback = host.reviewRollback();
    assert.equal(rollback.restore, original.artifact);
    assert.equal(rollback.expectedActive, pinned.artifact);
    host.rollback(rollback.digest);
    assert.equal(Buffer.from(host.admit().read('index.html')).toString(), '<p>first</p>');
    assert.equal(Buffer.from(pinned.read('index.html')).toString(), '<p>second</p>');
    assert.throws(() => pinned.read('game.mjs'), { code: 'not_found' });
    assert.throws(() => host.drain(pinned.artifact), { code: 'draining' });
    pinned.end();
    host.drain(pinned.artifact);
    assert.throws(() => pinned.read('index.html'), { code: 'forbidden' });
    assert.throws(() => host.rollback(rollback.digest), { code: 'invalid_transition' });
    original.end();
  });
}

test('a detached package can be rehearsed without its source and rejects byte or route substitution', async t => {
  const { directory, revise } = await project(t);
  const first = await captureBundle(directory, 'self');
  const archive = first.archive(first.digest);
  await revise('different');
  const next = await captureBundle(directory, 'self', first);
  const packed = next.archive(next.digest);
  await rm(directory, { recursive: true });
  const loaded = readBundle(archive, first.digest);
  const second = readBundle(packed, next.digest, loaded);
  const deployment = openDeployment(loaded);
  try {
    for (const bundle of [loaded, second]) {
      deployment.build(bundle, bundle.digest);
      deployment.activate(bundle, bundle.digest);
    }
    assert.equal(Buffer.from(deployment.admit().read('index.html')).toString(), '<p>different</p>');
  } finally { await deployment.close(); }
  const changed = JSON.parse(archive);
  changed.payload.public['index.html'] = Buffer.from('wrong').toString('base64');
  assert.throws(() => readBundle(JSON.stringify(changed), first.digest), { code: 'input_changed' });
  assert.throws(() => readBundle(archive.replace('127.0.0.1:0', '0.0.0.0:0'), first.digest), { code: 'review_changed' });
  assert.throws(() => readBundle(packed, next.digest), { code: 'base_changed' });
});

test('capture refuses undeclared execution edges and changed baseline scope', async t => {
  const { directory, descriptor, save } = await project(t);
  const baseline = await captureBundle(directory, 'self');
  descriptor.scope.tenantId = 'someone';
  await save();
  await assert.rejects(captureBundle(directory, 'self', baseline), { code: 'base_changed' });
  await writeFile(join(directory, 'game.mjs'), `import 'node:fs';`);
  await assert.rejects(captureBundle(directory, 'self'), { code: 'unreviewed_dependency' });
});
