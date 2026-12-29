import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { openIdentity } from './index.mjs';

const project = 'legacy-project';
const legacyGuest = 'legacy-player';
const proof = `r_${'g'.repeat(43)}`;
const clock = () => 1000;

// The populated subset of the pre-season store format. No inventory claims or restore fence.
function legacyIdentity(path) {
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      CREATE TABLE projects (id TEXT PRIMARY KEY, progress_keys TEXT NOT NULL, item_ids TEXT NOT NULL) STRICT;
      CREATE TABLE accounts (id TEXT PRIMARY KEY, recovery BLOB NOT NULL UNIQUE) STRICT;
      CREATE TABLE participants (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
        account_id TEXT REFERENCES accounts(id) ON DELETE CASCADE, recovery BLOB UNIQUE,
        revision INTEGER NOT NULL DEFAULT 0, progress TEXT NOT NULL DEFAULT '{}', inventory TEXT NOT NULL DEFAULT '{}',
        UNIQUE(project_id, account_id), UNIQUE(project_id, id), CHECK ((account_id IS NULL) <> (recovery IS NULL))
      ) STRICT;
      CREATE TABLE recovery_codes (
        credential BLOB PRIMARY KEY, source BLOB, purpose TEXT, expires_at INTEGER,
        CHECK ((source IS NULL AND purpose IS NULL AND expires_at IS NULL) OR
          (source IS NOT NULL AND purpose IS NOT NULL AND expires_at IS NOT NULL))
      ) STRICT;
    `);
    const digest = createHash('sha256').update(proof).digest();
    db.prepare('INSERT INTO projects VALUES (?, ?, ?)').run(project, '["level"]', '["crest"]');
    db.prepare('INSERT INTO recovery_codes (credential) VALUES (?)').run(digest);
    db.prepare('INSERT INTO participants VALUES (?, ?, NULL, ?, 2, ?, ?)')
      .run(legacyGuest, project, digest, '{"level":9}', '{"crest":1}');
  } finally {
    db.close();
  }
}

test('a pre-season database upgrades in place and its returning guest can still save', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'bagle-identity-migrate-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const storePath = join(directory, 'identity.sqlite');
  legacyIdentity(storePath);
  const { host, players } = openIdentity({ storePath, clock });
  try {
    const replacement = players.prepareRecoveryCode(project, proof, 'recover-guest');
    const returned = players.recoverGuest(project, proof, 'recover-guest', replacement.recoveryCode);
    assert.equal(returned.participantId, legacyGuest);
    assert.deepEqual(players.readPlayer(project, returned.sessionToken), { revision: 2, progress: { level: 9 }, inventory: { crest: 1 } });
    assert.equal(host.saveProgress(project, returned.sessionToken, 2, { level: 10 }), 3);
    assert.deepEqual(players.readPlayer(project, returned.sessionToken), { revision: 3, progress: { level: 10 }, inventory: { crest: 1 } });
  } finally {
    host.close();
  }
});

test('restoring an earlier save does not reissue discarded revisions or let a receipt bind to a different grant', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'bagle-identity-revisions-'));
  const storePath = join(directory, 'identity.sqlite');
  const three = join(directory, 'revision-three.sqlite');
  const beforePurchase = join(directory, 'before-purchase.sqlite');
  let identity = openIdentity({ storePath, clock });
  t.after(async () => {
    identity?.host.close();
    await rm(directory, { recursive: true, force: true });
  });

  async function restore(archive) {
    identity.host.close();
    identity = undefined;
    await copyFile(archive, storePath);
    identity = openIdentity({ storePath, clock });
  }

  const { projectId } = identity.host.createProject({ progressKeys: ['level'], itemIds: ['crest'] });
  const otherProject = identity.host.createProject({ progressKeys: [], itemIds: [] }).projectId;
  assert.equal(identity.host.hasItem(projectId, 'crest'), true);
  assert.equal(identity.host.hasItem(otherProject, 'crest'), false);
  assert.equal(identity.host.hasItem('missing-project', 'crest'), false);
  const { participantId, sessionToken } = identity.players.createGuest(projectId);
  for (let revision = 0; revision < 3; revision++) {
    assert.equal(identity.host.saveProgress(projectId, sessionToken, revision, { level: revision }), revision + 1);
  }
  await identity.host.backup(three);
  assert.equal(identity.host.saveProgress(projectId, sessionToken, 3, { level: 41 }), 4);
  await restore(three);
  assert.equal(identity.host.saveProgress(projectId, sessionToken, 3, { level: 52 }), 5);
  assert.throws(() => identity.host.savePlayer(projectId, sessionToken, 4, { progress: { level: 99 }, inventory: {} }), { code: 'stale' });
  assert.deepEqual(identity.players.readPlayer(projectId, sessionToken), { revision: 5, progress: { level: 52 }, inventory: {} });
  await identity.host.backup(beforePurchase);

  const grant = { projectId, participantId, source: 'purchase', grantId: 'order-1', itemId: 'crest', quantity: 1,
    evidence: { receiptId: 'a'.repeat(64), productPin: 'b'.repeat(64), context: 'c'.repeat(64), payer: `G${'A'.repeat(55)}` } };
  assert.deepEqual(identity.host.grantInventory(grant), { status: 'granted', revision: 6 });
  await restore(beforePurchase);
  assert.throws(() => identity.host.grantInventory({ ...grant, grantId: 'another-order' }), { code: 'conflict' });
  assert.throws(() => identity.host.grantInventory({ ...grant, quantity: 2 }), { code: 'conflict' });
  assert.deepEqual(identity.host.grantInventory(grant), { status: 'granted', revision: 7 });
  assert.deepEqual(identity.host.grantInventory(grant), { status: 'duplicate', revision: 7 });
  assert.throws(() => identity.host.saveProgress(projectId, sessionToken, 6, { level: 99 }), { code: 'stale' });
  assert.deepEqual(identity.players.readPlayer(projectId, sessionToken), {
    revision: 7, progress: { level: 52 }, inventory: { crest: 1 },
  });
  assert.deepEqual(identity.host.inventoryGrant(projectId, sessionToken, 'purchase', 'order-1'), {
    source: 'purchase', grantId: 'order-1', itemId: 'crest', quantity: 1, evidence: grant.evidence, revision: 7,
  });
});

test('restoring cannot revive a deleted account, and a snapshot without its original fence fails closed', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'bagle-identity-fence-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const storePath = join(directory, 'identity.sqlite');
  const beforeDeletion = join(directory, 'old.sqlite');
  const afterDeletion = join(directory, 'current.sqlite');
  const { host, players } = openIdentity({ storePath, clock });
  let projectId, account;
  try {
    ({ projectId } = host.createProject({ progressKeys: [], itemIds: [] }));
    const guest = players.createGuest(projectId);
    account = players.prepareRecoveryCode(projectId, guest.sessionToken, 'link-new-account');
    players.linkGuest(projectId, guest.sessionToken, {
      consent: 'link-guest', target: 'new-account', replacementCode: account.recoveryCode,
    });
    await host.backup(beforeDeletion);
    assert.throws(() => openIdentity({ storePath: beforeDeletion, clock }), { code: 'unsafe_restore' });
    players.deleteAccount(account.recoveryCode, 'delete-account');
    await host.backup(afterDeletion);
  } finally {
    host.close();
  }
  await copyFile(beforeDeletion, storePath);
  assert.throws(() => openIdentity({ storePath, clock }), { code: 'unsafe_restore' });
  await copyFile(afterDeletion, storePath);
  const restored = openIdentity({ storePath, clock });
  try {
    assert.throws(() => restored.players.openAccountSession(projectId, account.recoveryCode, 'open-account-session'), { code: 'forbidden' });
  } finally {
    restored.host.close();
  }
});
