import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { openIdentity } from './index.mjs';

const project = 'legacy-project';
const legacyGuest = 'legacy-player';
const proof = `r_${'g'.repeat(43)}`;
const legacyAdmin = 'legacy-admin';
const legacyStaffToken = 's'.repeat(43);
const legacyPlayerToken = 'p'.repeat(43);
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
      CREATE TABLE staff (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
        role TEXT NOT NULL CHECK (role IN ('project-administrator', 'game-author', 'operator', 'sponsor', 'signer')),
        credential BLOB NOT NULL UNIQUE, UNIQUE (project_id, id)
      ) STRICT;
      CREATE TABLE sessions (
        credential BLOB PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
        participant_id TEXT, staff_id TEXT, expires_at INTEGER NOT NULL,
        FOREIGN KEY (project_id, participant_id) REFERENCES participants(project_id, id) ON DELETE CASCADE,
        FOREIGN KEY (project_id, staff_id) REFERENCES staff(project_id, id) ON DELETE CASCADE,
        CHECK ((participant_id IS NULL) <> (staff_id IS NULL))
      ) STRICT;
      CREATE INDEX sessions_participant ON sessions(participant_id);
      CREATE INDEX sessions_staff ON sessions(staff_id);
      CREATE INDEX sessions_expiry ON sessions(expires_at);
    `);
    const digest = createHash('sha256').update(proof).digest();
    db.prepare('INSERT INTO projects VALUES (?, ?, ?)').run(project, '["level"]', '["crest"]');
    db.prepare('INSERT INTO recovery_codes (credential) VALUES (?)').run(digest);
    db.prepare('INSERT INTO participants VALUES (?, ?, NULL, ?, 2, ?, ?)')
      .run(legacyGuest, project, digest, '{"level":9}', '{"crest":1}');
    db.prepare('INSERT INTO staff VALUES (?, ?, ?, ?)').run(legacyAdmin, project, 'project-administrator',
      createHash('sha256').update('a'.repeat(43)).digest());
    const session = db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, 2000)');
    session.run(createHash('sha256').update(legacyStaffToken).digest(), project, null, legacyAdmin);
    session.run(createHash('sha256').update(legacyPlayerToken).digest(), project, legacyGuest, null);
  } finally {
    db.close();
  }
}

test('a legacy database preserves staff and player sessions while adding scoped roles', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'bagle-identity-migrate-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const storePath = join(directory, 'identity.sqlite');
  legacyIdentity(storePath);
  const { host, players } = openIdentity({ storePath, clock });
  try {
    assert.deepEqual(players.readPlayer(project, legacyPlayerToken), { revision: 2, progress: { level: 9 }, inventory: { crest: 1 } });
    const { credential } = host.grantRole(project, legacyStaffToken, 'achievement-issuer');
    const issuer = host.openStaffSession(project, credential);
    assert.throws(() => host.requireRole(project, issuer.sessionToken, 'operator'), { code: 'forbidden' });
    assert.deepEqual(host.requireRole(project, issuer.sessionToken, 'achievement-issuer'),
      { staffId: issuer.staffId, role: 'achievement-issuer' });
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

test('opening a legacy inventory keeps live grants and tombstone conflicts without retaining raw claim IDs', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'bagle-inventory-migrate-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const storePath = join(directory, 'identity.sqlite');
  const deletedId = 'deleted-player';
  const liveGrant = `event:${legacyGuest}`;
  legacyIdentity(storePath);
  const db = new DatabaseSync(storePath);
  try {
    db.exec(`
      CREATE TABLE inventory_claims (
        project_id TEXT NOT NULL REFERENCES projects(id), source TEXT NOT NULL, grant_id TEXT NOT NULL,
        receipt_digest BLOB UNIQUE, PRIMARY KEY (project_id, source, grant_id)
      ) STRICT;
      CREATE TABLE inventory_grants (
        project_id TEXT NOT NULL, source TEXT NOT NULL, grant_id TEXT NOT NULL,
        participant_id TEXT NOT NULL, item_id TEXT NOT NULL, quantity INTEGER NOT NULL,
        evidence TEXT, revision INTEGER NOT NULL,
        PRIMARY KEY (project_id, source, grant_id),
        FOREIGN KEY (project_id, source, grant_id) REFERENCES inventory_claims(project_id, source, grant_id),
        FOREIGN KEY (project_id, participant_id) REFERENCES participants(project_id, id) ON DELETE CASCADE
      ) STRICT;
      CREATE INDEX inventory_grants_player ON inventory_grants(project_id, participant_id, item_id);
    `);
    db.prepare('INSERT INTO inventory_claims VALUES (?, ?, ?, NULL)').run(project, 'season-reward', liveGrant);
    db.prepare('INSERT INTO inventory_claims VALUES (?, ?, ?, NULL)').run(project, 'purchase', deletedId);
    db.prepare('INSERT INTO inventory_grants VALUES (?, ?, ?, ?, ?, 1, NULL, 2)')
      .run(project, 'season-reward', liveGrant, legacyGuest, 'crest');
  } finally {
    db.close();
  }
  const { host, players } = openIdentity({ storePath, clock });
  try {
    const replacement = players.prepareRecoveryCode(project, proof, 'recover-guest');
    const { sessionToken } = players.recoverGuest(project, proof, 'recover-guest', replacement.recoveryCode);
    assert.deepEqual(host.inventoryGrant(project, sessionToken, 'season-reward', liveGrant), {
      source: 'season-reward', grantId: liveGrant, itemId: 'crest', quantity: 1, evidence: null, revision: 2,
    });
    assert.throws(() => host.grantInventory({ projectId: project, participantId: legacyGuest, source: 'purchase',
      grantId: deletedId, itemId: 'crest', quantity: 1,
      evidence: { receiptId: 'a'.repeat(64), productPin: 'b'.repeat(64), context: 'c'.repeat(64), payer: `G${'A'.repeat(55)}` },
    }), { code: 'conflict' });
    const archive = join(directory, 'upgraded.sqlite');
    await host.backup(archive);
    const bytes = await readFile(archive);
    assert.equal(bytes.includes(deletedId), false);
    assert.equal(bytes.includes(liveGrant), false);
  } finally {
    host.close();
  }
});

test('a revocation cut prunes unreachable participant revisions without losing same-fence recovery', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'bagle-unreachable-revisions-'));
  const storePath = join(directory, 'identity.sqlite');
  const before = join(directory, 'before-guest.sqlite');
  const after = join(directory, 'after-guest.sqlite');
  let identity = openIdentity({ storePath, clock });
  t.after(async () => {
    identity?.host.close();
    await rm(directory, { recursive: true, force: true });
  });
  async function restore(archive) {
    identity?.host.close();
    identity = undefined;
    await copyFile(archive, storePath);
    identity = openIdentity({ storePath, clock });
  }
  const { projectId, administrator } = identity.host.createProject({ progressKeys: ['level'], itemIds: [] });
  const admin = identity.host.openStaffSession(projectId, administrator.credential);
  await identity.host.backup(before);
  const guest = identity.players.createGuest(projectId);
  assert.equal(identity.host.saveProgress(projectId, guest.sessionToken, 0, { level: 1 }), 1);
  await identity.host.backup(after);
  await restore(before);
  await restore(after);
  assert.deepEqual(identity.players.readPlayer(projectId, guest.sessionToken).progress, { level: 1 });
  await restore(before);
  identity.host.revokeStaffSession(projectId, admin.sessionToken);
  assert.equal((await readFile(`${storePath}.restore`)).includes(guest.participantId), false);
  await assert.rejects(restore(after), { code: 'unsafe_restore' });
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
