import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { captureBundle, openDeployment } from './index.mjs';
import { openCatalog } from './catalog.mjs';

const denied = action => assert.throws(action, { code: 'forbidden' });
const privateRecords = {
  log: 'fixture-log-row', asset: 'fixture-map-bytes', player: 'fixture-player-name', credential: 'fixture-only-grant',
};

async function fixture(t, tenantId, page) {
  const root = await mkdtemp(join(tmpdir(), 'catalog-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'bagle.json'), JSON.stringify({ protocol: 'bagle/room/v2', scope: { tenantId, gameId: 'lane' },
    entry: 'private.mjs', preview: 'index.html', base: null,
    files: [{ path: 'index.html', visibility: 'public' }, { path: 'private.mjs', visibility: 'server' }] }));
  await writeFile(join(root, 'private.mjs'), `export const state = ${JSON.stringify(privateRecords)};`);
  let deployment, bundle;
  async function publish(bytes) {
    await writeFile(join(root, 'index.html'), bytes);
    bundle = await captureBundle(root, 'self', bundle);
    deployment ??= openDeployment(bundle);
    deployment.build(bundle, bundle.digest);
    deployment.activate(bundle, bundle.digest);
    return { deployment, bundle, digest: bundle.digest };
  }
  t.after(() => deployment?.close());
  return { ...await publish(page), publish };
}

test('private by default; a licensed fork inherits immutable credit, not project authority', async t => {
  const catalog = openCatalog();
  const author = catalog.enroll('Ada'), guest = catalog.enroll('Lin'), reader = catalog.enroll('Mo');
  const source = await fixture(t, 'private-studio', '<p>Original</p>');
  const id = catalog.register(author, source, { title: 'Lane', license: 'CC-BY-4.0' });
  assert.deepEqual(guest.discover(), []);
  for (const op of ['join', 'remix', 'report', 'remove', 'share']) denied(() => guest[op](id));
  author.share(id);
  const listing = { id, title: 'Lane', author: 'Ada', license: 'CC-BY-4.0', lineage: [] };
  assert.deepEqual(guest.discover(), [listing]);
  const session = guest.join(id);
  assert.equal(Buffer.from(session.read('index.html')).toString(), '<p>Original</p>');
  assert.throws(() => session.read('private.mjs'), { code: 'not_found' });
  session.end();
  const draft = guest.remix(id);
  assert.deepEqual(Object.keys(draft.files), ['index.html']);
  for (const value of Object.values(privateRecords)) {
    assert.equal(JSON.stringify([guest.discover(), session, draft]).includes(value), false);
  }
  assert.equal(Buffer.from(draft.files['index.html']).toString(), '<p>Original</p>');
  const fork = await fixture(t, 'another-studio', '<p>Original</p><p>Remix</p>');
  denied(() => catalog.register(reader, fork, { title: 'Copy', from: draft }));
  denied(() => catalog.register(guest, fork, { title: 'Copy', from: { ...draft } }));
  const copy = catalog.register(guest, fork, { title: 'Remix', from: draft, license: 'CC-BY-4.0' });
  assert.deepEqual(reader.discover(), [listing]);
  guest.share(copy);
  const origin = { id, title: 'Lane', author: 'Ada', license: 'CC-BY-4.0' };
  const remix = { id: copy, title: 'Remix', author: 'Lin', license: 'CC-BY-4.0' };
  const secondDraft = reader.remix(copy);
  assert.deepEqual(secondDraft.source, { ...remix, lineage: [origin] });
  secondDraft.source.lineage[0].author = 'Replaced';
  const sequel = await fixture(t, 'third-studio', '<p>Remix of remix</p>');
  const second = catalog.register(reader, sequel, { title: 'Sequel', from: secondDraft });
  reader.share(second);
  assert.deepEqual(author.discover()[2].lineage, [origin, remix]);
  denied(() => author.remix(second));
  reader.report(id);
  assert.deepEqual(catalog.reports(), [{ id, reporter: 'Mo' }]);
  const active = reader.join(copy);
  catalog.takedown(id);
  assert.deepEqual(reader.discover(), []);
  denied(() => active.read('index.html'));
  active.end();
  denied(() => reader.join(copy));
  denied(() => author.join(second));
  denied(() => author.share(id));
  denied(() => catalog.register(author, source, { title: 'Again' }));
});

test('blocking, withdrawal, rollback and deletion fence stale links and outstanding remix grants', async t => {
  const catalog = openCatalog();
  const author = catalog.enroll('Ada'), viewer = catalog.enroll('Lin'), peer = catalog.enroll('Mo');
  const first = await fixture(t, 'studio', '<p>First</p>');
  const id = catalog.register(author, first, { title: 'First' });
  author.share(id);
  denied(() => viewer.remix(id));
  author.withdraw(id);
  denied(() => viewer.join(id));
  author.share(id);
  const second = await first.publish('<p>Second</p>');
  denied(() => viewer.join(id));
  const next = catalog.register(author, second, { title: 'New', license: 'CC-BY-4.0' });
  author.share(next);
  const draft = viewer.remix(next);
  author.block('Lin');
  assert.deepEqual(viewer.discover(), []);
  denied(() => viewer.join(next));
  denied(() => viewer.remix(next));
  const candidate = await fixture(t, 'fork', '<p>Edited</p>');
  denied(() => catalog.register(viewer, candidate, { title: 'Copy', from: draft }));
  assert.equal(peer.discover()[0].id, next);
  const change = second.deployment.reviewRollback();
  second.deployment.rollback(change.digest);
  denied(() => peer.join(next));
  assert.deepEqual(peer.discover().map(row => row.id), [id]);
  author.remove(id);
  denied(() => author.share(id));
  denied(() => peer.join(id));
  assert.deepEqual(peer.discover(), []);
});
