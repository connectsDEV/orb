import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openIdentity } from '../identity/index.mjs';
import { openTenantControls } from './index.mjs';

const definition = { runtime: 'managed-js', entry: 'main.mjs', preview: 'index.html' };
const error = code => ({ name: 'TenantError', code });

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'bagle-tenants-'));
  let now = 10_000;
  const clock = () => now;
  const identity = openIdentity({ storePath: join(root, 'identity.sqlite'), clock, sessionTtlMs: 60_000 });
  const open = () => openTenantControls({ storePath: join(root, 'tenants.sqlite'), identity, clock });
  let controls = open();
  t.after(() => {
    controls.close();
    identity.host.close();
    rmSync(root, { recursive: true, force: true });
  });

  function tenant(tenantId) {
    const { projectId, administrator } = identity.host.createProject({ progressKeys: ['score'], itemIds: [] });
    const staff = credential => identity.host.openStaffSession(projectId, credential).sessionToken;
    const admin = staff(administrator.credential);
    const operator = staff(identity.host.grantRole(projectId, admin, 'operator').credential);
    const authorRole = identity.host.grantRole(projectId, admin, 'game-author');
    const author = staff(authorRole.credential);
    const scope = { tenantId, gameId: 'board' };
    controls.provision(tenantId, projectId, admin);
    controls.operator.registerProject(scope, operator, definition);
    const access = () => controls.operator.issueAccess(scope, operator, author);
    const proof = { sessionToken: author, accessToken: access() };
    const player = identity.players.createGuest(projectId);
    const projectPlayer = () => controls.projects.withProject(scope, proof,
      (_scope, identityProjectId) => identity.host.gamePlayer(identityProjectId, player.sessionToken));
    const record = (id, units, unit = 'requests') => controls.projects.recordUsage(scope, proof, { id, unit, units });
    return { scope, projectId, admin, operator, author, authorRole, access, proof, player, projectPlayer, record };
  }

  return {
    identity, alpha: tenant('alpha'), beta: tenant('beta'),
    get controls() { return controls; },
    reopen() { controls.close(); controls = open(); },
    advance(ms) { now += ms; },
  };
}

const totals = (controls, { scope, operator }) => controls.operator.inspect(scope.tenantId, operator).usage;
const actions = (controls, { scope, operator }) => controls.operator.audit(scope.tenantId, operator).map(event => event.action);

test('the real identity operation, usage history and audit are scoped by tenant and role', t => {
  const { controls, alpha, beta } = setup(t);
  assert.deepEqual(totals(controls, alpha), []);
  assert.deepEqual(alpha.projectPlayer(), { participantId: alpha.player.participantId });
  assert.deepEqual(beta.projectPlayer(), { participantId: beta.player.participantId });
  assert.deepEqual(alpha.record('sample', 3), { status: 'recorded' });
  assert.deepEqual(alpha.record('sample', 3), { status: 'duplicate' });
  assert.throws(() => alpha.record('sample', 4), error('usage_conflict'));
  alpha.record('duration', 20, 'compute-ms');
  beta.record('sample', 7);

  assert.deepEqual(totals(controls, alpha), [
    { gameId: 'board', unit: 'compute-ms', units: 20 }, { gameId: 'board', unit: 'requests', units: 3 },
  ]);
  assert.deepEqual(totals(controls, beta), [{ gameId: 'board', unit: 'requests', units: 7 }]);
  const before = controls.operator.audit('beta', beta.operator);
  assert.deepEqual(actions(controls, alpha), ['provisioned', 'project-registered', 'access-issued', 'usage-recorded', 'usage-recorded']);
  assert.throws(() => controls.operator.audit('beta', alpha.operator), error('forbidden'));
  assert.throws(() => controls.operator.suspend('beta', alpha.operator), error('forbidden'));
  assert.throws(() => controls.operator.backup('alpha', alpha.author), error('forbidden'));
  assert.throws(() => controls.operator.backup('alpha', alpha.admin), error('forbidden'));
  assert.throws(() => controls.projects.withProject(beta.scope, alpha.proof, () => assert.fail('cross-tenant operation ran')),
    error('forbidden'));
  assert.throws(() => controls.projects.withProject(alpha.scope, { ...alpha.proof, sessionToken: beta.author },
    () => assert.fail('foreign author was run')), error('forbidden'));
  assert.throws(() => controls.projects.withProject(alpha.scope, { ...alpha.proof, accessToken: beta.proof.accessToken },
    () => assert.fail('foreign access was run')), error('forbidden'));
  controls.operator.registerProject({ ...alpha.scope, gameId: 'another' }, alpha.operator, definition);
  assert.throws(() => controls.projects.withProject({ ...alpha.scope, gameId: 'another' }, alpha.proof,
    () => assert.fail('access was used in a different game')), error('forbidden'));
  assert.deepEqual(controls.operator.audit('beta', beta.operator), before);
  assert.equal(controls.operator.inspect('beta', beta.operator).status, 'active');
});

test('an observation beyond the safe total is refused without consuming the observation ID', t => {
  const { controls, alpha, beta } = setup(t);
  alpha.record('near-cap', Number.MAX_SAFE_INTEGER - 1);
  assert.throws(() => alpha.record('edge', 2), error('usage_limit'));
  assert.deepEqual(alpha.record('edge', 1), { status: 'recorded' });
  assert.throws(() => alpha.record('overflow', 1), error('usage_limit'));
  assert.deepEqual(totals(controls, alpha), [{ gameId: 'board', unit: 'requests', units: Number.MAX_SAFE_INTEGER }]);
  beta.record('overflow', 2);
  assert.deepEqual(totals(controls, beta), [{ gameId: 'board', unit: 'requests', units: 2 }]);
});

test('suspension survives reopen, permanently fences old access and leaves the peer usable', t => {
  const f = setup(t);
  const { alpha, beta } = f;
  const peerBefore = f.controls.operator.inspect('beta', beta.operator);
  f.controls.operator.suspend('alpha', alpha.operator);
  f.reopen();
  assert.equal(f.controls.operator.inspect('alpha', alpha.operator).status, 'suspended');
  assert.throws(alpha.projectPlayer, error('suspended'));
  assert.throws(() => alpha.record('refused', 20), error('suspended'));
  assert.throws(alpha.access, error('suspended'));
  assert.deepEqual(f.controls.operator.inspect('beta', beta.operator), peerBefore);
  assert.deepEqual(beta.projectPlayer(), { participantId: beta.player.participantId });
  beta.record('still-running', 1);

  f.controls.operator.resume('alpha', alpha.operator);
  assert.throws(alpha.projectPlayer, error('forbidden'));
  alpha.proof.accessToken = alpha.access();
  assert.deepEqual(alpha.projectPlayer(), { participantId: alpha.player.participantId });
  assert.deepEqual(totals(f.controls, alpha), []);
  const freshSession = f.identity.host.openStaffSession(alpha.projectId, alpha.authorRole.credential).sessionToken;
  assert.throws(() => f.controls.projects.withProject(alpha.scope, { ...alpha.proof, sessionToken: freshSession },
    () => assert.fail('another session used the old access')), error('forbidden'));
  f.identity.host.revokeRole(alpha.projectId, alpha.admin, alpha.authorRole.staffId);
  assert.throws(alpha.projectPlayer, error('forbidden'));
  assert.throws(alpha.access, error('forbidden'));
  assert.deepEqual(beta.projectPlayer(), { participantId: beta.player.participantId });
  f.advance(60_000);
  assert.throws(beta.projectPlayer, error('forbidden'));
  assert.throws(() => f.controls.operator.suspend('beta', beta.operator), error('forbidden'));
});

test('a scoped archive recovers project registrations without rewinding metering, audit, or revocation', t => {
  const f = setup(t);
  const { alpha, beta } = f;
  alpha.record('cut', 3);
  beta.record('peer-only', 9);
  const { archive } = f.controls.operator.backup('alpha', alpha.operator);
  const cut = JSON.parse(archive);
  assert.equal(cut.tenantId, 'alpha');
  assert.deepEqual(cut.projects, [{ gameId: 'board', definition }]);
  assert.deepEqual(cut.usage, [{ gameId: 'board', id: 'cut', unit: 'requests', units: 3 }]);
  for (const secret of [alpha.projectId, alpha.operator, alpha.author, alpha.proof.accessToken, alpha.player.sessionToken]) {
    assert.equal(archive.includes(secret), false);
  }
  assert.throws(() => f.controls.operator.restore('alpha', alpha.operator, archive), error('invalid_state'));
  const later = { ...alpha.scope, gameId: 'later' };
  f.controls.operator.registerProject(later, alpha.operator, definition);
  const laterAccess = f.controls.operator.issueAccess(later, alpha.operator, alpha.author);
  alpha.record('after-cut', 2);
  const recoveryCut = f.controls.operator.backup('alpha', alpha.operator).archive;
  f.controls.operator.suspend('alpha', alpha.operator);
  f.controls.operator.suspend('beta', beta.operator);
  const peerBefore = f.controls.operator.inspect('beta', beta.operator);
  assert.throws(() => f.controls.operator.restore('beta', beta.operator, archive), error('invalid_backup'));
  assert.deepEqual(f.controls.operator.inspect('beta', beta.operator), peerBefore);
  assert.throws(() => f.controls.operator.restore('alpha', alpha.operator, archive.replace('main.mjs', 'else.mjs')),
    error('invalid_backup'));
  assert.equal(f.controls.operator.inspect('alpha', alpha.operator).projects.length, 2);
  f.reopen();
  f.controls.operator.restore('alpha', alpha.operator, archive);
  const restored = f.controls.operator.inspect('alpha', alpha.operator);
  assert.equal(restored.status, 'suspended');
  assert.deepEqual(restored.projects, cut.projects);
  assert.deepEqual(restored.usage, [{ gameId: 'board', unit: 'requests', units: 5 }]);
  assert.deepEqual(actions(f.controls, alpha), ['provisioned', 'project-registered', 'access-issued', 'usage-recorded',
    'backup-created', 'project-registered', 'access-issued', 'usage-recorded', 'backup-created', 'suspended', 'restored']);
  f.controls.operator.restore('alpha', alpha.operator, recoveryCut);
  assert.deepEqual(f.controls.operator.inspect('alpha', alpha.operator).projects,
    [...cut.projects, { gameId: 'later', definition }]);
  f.controls.operator.resume('alpha', alpha.operator);
  assert.throws(alpha.projectPlayer, error('forbidden'));
  assert.throws(() => f.controls.projects.withProject(later, { sessionToken: alpha.author, accessToken: laterAccess },
    () => assert.fail('restoring registration restored old access')), error('forbidden'));
  alpha.proof.accessToken = alpha.access();
  assert.deepEqual(alpha.record('after-cut', 2), { status: 'duplicate' });
  assert.deepEqual(alpha.projectPlayer(), { participantId: alpha.player.participantId });
  assert.deepEqual(f.controls.operator.inspect('beta', beta.operator), peerBefore);
});

test('delete purges operational data, keeps a minimal tombstone and cannot be undone by an old archive', t => {
  const f = setup(t);
  const { alpha, beta } = f;
  alpha.record('old', 3);
  beta.record('live', 7);
  const { archive } = f.controls.operator.backup('alpha', alpha.operator);
  const peerBefore = f.controls.operator.inspect('beta', beta.operator);
  assert.throws(() => f.controls.operator.delete('alpha', alpha.operator), error('invalid_state'));
  assert.throws(() => f.controls.operator.delete('alpha', beta.operator), error('forbidden'));
  f.controls.operator.suspend('alpha', alpha.operator);
  f.controls.operator.delete('alpha', alpha.operator);
  f.reopen();
  assert.deepEqual(f.controls.operator.inspect('alpha', alpha.operator), { status: 'deleted', projects: [], usage: [] });
  assert.deepEqual(actions(f.controls, alpha), ['deleted']);
  assert.throws(alpha.projectPlayer, error('forbidden'));
  assert.throws(() => f.controls.operator.restore('alpha', alpha.operator, archive), error('invalid_state'));
  assert.throws(() => f.controls.operator.backup('alpha', alpha.operator), error('invalid_state'));
  assert.throws(() => f.controls.operator.resume('alpha', alpha.operator), error('invalid_state'));
  assert.throws(() => f.controls.provision('alpha', alpha.projectId, alpha.admin), error('conflict'));
  assert.deepEqual(f.controls.operator.inspect('beta', beta.operator), peerBefore);
  assert.deepEqual(beta.projectPlayer(), { participantId: beta.player.participantId });
});
