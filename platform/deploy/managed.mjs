import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { listenPreview } from '../../kit/preview.mjs';
import { requireThat } from '../../kit/release-policy.mjs';
import { openIdentity } from '../identity/index.mjs';
import { openTenantControls } from '../tenants/index.mjs';
import { openReleaseController, startBeaconTrial } from '../releases/index.mjs';
import { controls, gameDomain, limits } from './bundle.mjs';
import { exerciseAdmission } from './rehearse.mjs';
import { withPinnedTrial } from './tls.mjs';

const forbidden = { code: 'forbidden' };

// Only this host owns the staff sessions, review decisions and release roles. The
// creator names a version or artifact, never a file, origin or controller token.
async function provision(root, tenantId, trial, { authority, releases }, resources) {
  const directory = join(root, tenantId);
  await mkdir(directory);
  const identity = openIdentity({ storePath: join(directory, 'identity.sqlite') });
  const { host } = identity;
  resources.defer(() => host.close());
  const tenants = openTenantControls({ storePath: join(directory, 'tenants.sqlite'), identity });
  resources.defer(() => tenants.close());
  const { projects, operator } = tenants;
  const scope = { tenantId, gameId: 'beacon' };
  const { projectId, administrator } = host.createProject({ progressKeys: [], itemIds: [] });
  const session = credential => host.openStaffSession(projectId, credential).sessionToken;
  const admin = session(administrator.credential);
  const staff = role => session(host.grantRole(projectId, admin, role).credential);
  const ops = staff('operator'), sessionToken = staff('game-author');
  tenants.provision(tenantId, projectId, admin);
  operator.registerProject(scope, ops, trial.definition);
  const access = () => operator.issueAccess(scope, ops, sessionToken);
  const proof = { sessionToken, accessToken: access() };
  authority.register(scope, trial.definition);
  const role = name => authority.issue(scope, name, limits.ticketMs).token;
  const creator = role('creator'), reviewer = role('reviewer'), deployer = role('operator'), player = role('player');
  const status = (credentials = proof) => projects.withProject(scope, credentials,
    bound => releases.status(creator, bound));
  const tickets = new Set();
  function end(ticket) {
    if (tickets.delete(ticket)) releases.end(ticket.token, scope);
  }
  resources.defer(() => { for (const ticket of tickets) end(ticket); });
  function invoke(ticket, path, origin = ticket.origin) {
    status();
    return releases.invoke(ticket.token, scope, { origin, op: 'execute', path }).then(reply => {
      status();
      assert.equal(reply.status, 200);
      assert.equal(reply.tenant, tenantId);
      return reply;
    });
  }
  async function preview(artifact, manifest) {
    const ticket = releases.preview(creator, scope, artifact);
    tickets.add(ticket);
    let listener;
    try {
      listener = await listenPreview(manifest.files, trial.definition.preview, path => {
        status();
        return releases.invoke(ticket.token, scope, { op: 'read', origin: ticket.origin, path });
      });
      const page = await fetch(listener.url);
      assert.equal(page.status, 200);
      assert.match(await page.text(), /Beacon · private release preview/);
      assert.equal((await fetch(new URL(trial.definition.entry, listener.url))).status, 404);
      assert.throws(() => invoke(ticket, 'board', controls.operator), forbidden);
      assert.equal((await invoke(ticket, 'board')).version, manifest.version);
    } finally {
      try { await listener?.close(); } finally { end(ticket); }
    }
    status();
  }

  // Fixed host-reviewed sequence. A review is scoped to the current baseline;
  // advancing a stage never grants permission to select another artifact.
  const approved = new Map();
  function review(version, base) {
    const { manifest } = trial.candidate(version);
    const plan = releases.plan(reviewer, scope, manifest);
    requireThat(plan.base === base, 'review_changed');
    releases.approve(reviewer, scope, manifest, plan.reviewId);
    approved.set(plan.id, { manifest, base });
    return plan.id;
  }
  function action(verb, { version, artifact }) {
    const current = status();
    if (verb === 'build') {
      const { manifest, inputs } = trial.candidate(version);
      return releases.build(creator, scope, manifest, inputs).artifact;
    }
    const plan = approved.get(artifact);
    requireThat(plan, 'forbidden');
    if (verb === 'rollback') {
      requireThat(current.active === artifact && current.fallback === plan.base, 'review_changed');
      return releases.rollback(deployer, scope, artifact).active;
    }
    requireThat(current.active === plan.base, 'review_changed');
    switch (verb) {
      case 'preview': return preview(artifact, plan.manifest);
      case 'stage': return releases.stage(deployer, scope, artifact);
      case 'promote': return releases.promote(deployer, scope, artifact);
      case 'retire': return releases.finishDrain(deployer, scope, artifact);
      default: throw new Error('Unknown creator action');
    }
  }
  async function publish(version, base) {
    assert.throws(() => action('build', { version }), { code: 'review_required' });
    const artifact = review(version, base);
    assert.equal(action('build', { version }), artifact);
    await action('preview', { artifact });
    action('stage', { artifact });
    await action('preview', { artifact });
    action('promote', { artifact });
    return artifact;
  }
  function admit(expected) {
    assert.equal(status().active, expected);
    const ticket = releases.admit(player, scope);
    tickets.add(ticket);
    assert.equal(ticket.artifact, expected);
    return ticket;
  }
  const inspect = () => operator.inspect(tenantId, ops);
  const audit = () => operator.audit(tenantId, ops).map(row => row.action);
  function meter() {
    const record = units => projects.recordUsage(scope, proof, { id: 'admission-board', unit: 'requests', units });
    assert.equal(record(1).status, 'recorded');
    assert.equal(record(1).status, 'duplicate');
    assert.throws(() => record(2), { code: 'usage_conflict' });
    assert.deepEqual(inspect().usage, [{ gameId: scope.gameId, unit: 'requests', units: 1 }]);
  }
  function suspend() {
    operator.suspend(tenantId, ops);
    for (const ticket of tickets) end(ticket);
    assert.throws(() => status(), { code: 'suspended' });
  }
  async function recover(ticket, checkNeighbor) {
    const before = inspect();
    const { archive } = operator.backup(tenantId, ops);
    const pending = invoke(ticket, 'turn');
    suspend();
    await assert.rejects(pending, forbidden);
    await checkNeighbor();
    operator.restore(tenantId, ops, archive);
    assert.equal(inspect().status, 'suspended');
    operator.resume(tenantId, ops);
    assert.throws(() => status(), forbidden);
    proof.accessToken = access();
    assert.deepEqual(inspect(), before);
    assert.deepEqual(audit().slice(-5), ['backup-created', 'suspended', 'restored', 'resumed', 'access-issued']);
    const restored = admit(ticket.artifact);
    assert.equal((await invoke(restored, 'board')).board.position, 4);
    suspend();
    operator.delete(tenantId, ops);
    assert.deepEqual(audit(), ['deleted']);
    assert.throws(() => status(), forbidden);
  }
  return { directory, scope, proof, action, publish, admit, invoke, end, status, inspect, meter, recover };
}

function verified(report) {
  const { artifact, epochs, phases, effects, snapshot, staleGrant, terminalAction, terminalSubmit } = report;
  assert.deepEqual(epochs, [1, 2, 3, 4]);
  assert.deepEqual(phases, ['frozen', 'frozen', 'frozen', 'interrupted']);
  assert.equal(staleGrant, 'forbidden');
  assert.equal(report.duplicateSubmit, 'pending_effect');
  assert.equal(report.submissions, 1);
  assert.deepEqual(effects, [[report.submissionId, 'Ada:1']]);
  assert.equal(snapshot.position, 5);
  for (const result of [report.frozenSubmit, report.staleAdvance, report.stalePoll, report.restoreFailure,
    terminalAction, terminalSubmit]) assert.equal(result, 'unavailable');
  return { artifact, epochs, phases, effects, snapshot, staleGrant, terminalAction, terminalSubmit };
}

export async function rehearseManaged({ executable, onView } = {}) {
  return withPinnedTrial(async (root, WebSocketServer, issueTLS) => {
    await using resources = new AsyncDisposableStack();
    const tls = await issueTLS();
    const trial = await startBeaconTrial(executable);
    resources.defer(() => trial.close());
    const controller = openReleaseController({ database: ':memory:', gameDomain, controlOrigins: controls, beaconTrial: trial });
    resources.defer(() => controller.close());
    const alpha = await provision(root, 'alpha', trial, controller, resources);
    const beta = await provision(root, 'beta', trial, controller, resources);
    assert.throws(() => beta.status(alpha.proof), forbidden);
    const a = await alpha.publish('1.0.0', null);
    const b = await beta.publish('1.0.0', null);
    assert.throws(() => beta.action('stage', { artifact: a }), forbidden);
    const neighbor = beta.admit(b);
    assert.equal((await beta.invoke(neighbor, 'board')).board.position, 4);
    beta.meter();
    const before = beta.inspect();
    const exercise = ({ directory, scope }, ticket, options) => exerciseAdmission({ directory, scope,
      artifact: ticket.artifact, tls, WebSocketServer, onView: view => onView?.({ tenantId: scope.tenantId, ...view }), ...options });
    let evidence, rollback;
    const peer = await exercise(beta, neighbor, { async onReady({ snapshot, effects, refuseForeign }) {
      const board = await snapshot();
      async function checkNeighbor() {
        assert.deepEqual(await snapshot(), board);
        assert.equal(effects(), 1);
        assert.deepEqual(beta.inspect(), before);
        assert.equal(beta.status().active, neighbor.artifact);
        assert.equal((await beta.invoke(neighbor, 'board')).version, '1.0.0');
      }
      const next = await alpha.publish('1.0.1', a);
      const draining = alpha.admit(next);
      assert.throws(() => alpha.action('rollback', { artifact: a }), { code: 'review_changed' });
      const report = await exercise(alpha, draining, { foreign: refuseForeign, async onReady() {
        const restored = alpha.action('rollback', { artifact: next });
        assert.equal(restored, a);
        assert.throws(() => alpha.action('retire', { artifact: next }), { code: 'draining' });
        assert.equal((await alpha.invoke(draining, 'board')).version, '1.0.1');
        alpha.meter();
        const fresh = alpha.admit(restored);
        assert.equal((await alpha.invoke(fresh, 'board')).version, '1.0.0');
        rollback = { draining: draining.artifact, restored, newAdmission: fresh.artifact };
        alpha.end(fresh);
        await checkNeighbor();
      } });
      assert.equal(report.foreignGrant, 'forbidden');
      evidence = { ...verified(report), foreignGrant: report.foreignGrant };
      await checkNeighbor();
      alpha.end(draining);
      alpha.action('retire', { artifact: next });
      await alpha.recover(alpha.admit(a), checkNeighbor);
      await checkNeighbor();
    } });
    return { alpha: evidence, beta: verified(peer), rollback };
  });
}

if (import.meta.main) {
  console.log(JSON.stringify(await rehearseManaged({ executable: process.env.BAGLE_BEACON_WORKERD })));
}
