import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { listenPreview } from '../../kit/preview.mjs';
import { requireThat } from '../../kit/release-policy.mjs';
import { openProject } from '../console/project.mjs';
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
  let closePreview;
  async function preview(artifact, manifest) {
    const ticket = releases.preview(creator, scope, artifact);
    tickets.add(ticket);
    const listener = await listenPreview(manifest.files, trial.definition.preview, path => {
      status();
      return releases.invoke(ticket.token, scope, { op: 'read', origin: ticket.origin, path });
    });
    closePreview = async () => {
      closePreview = undefined;
      try { await listener.close(); } finally { end(ticket); }
    };
    assert.equal((await fetch(new URL(trial.definition.entry, listener.url))).status, 404);
    assert.throws(() => invoke(ticket, 'board', controls.operator), forbidden);
    assert.equal((await invoke(ticket, 'board')).version, manifest.version);
    return { url: listener.url, expiresAtMs: ticket.expiresAtMs };
  }
  resources.defer(() => closePreview?.());

  // Adapt the console studio protocol to one scoped controller. Selection is
  // private to this serialized console project, never used for admission.
  const revisions = new Map([['1.0.0', 'L'], ['1.0.1', 'R']]);
  const approved = new Map();
  let selected, proposal;
  function review(version, base) {
    const { manifest } = trial.candidate(version);
    const plan = releases.plan(reviewer, scope, manifest);
    requireThat(plan.base === base, 'review_changed');
    releases.approve(reviewer, scope, manifest, plan.reviewId);
    approved.set(plan.id, { manifest, base });
    return plan.id;
  }
  function command(text) {
    const [name, verb, value] = text.split(' ');
    requireThat(name === tenantId, 'forbidden');
    const current = status();
    if (verb === 'status') return current;
    if (verb === 'plan') {
      const { manifest } = trial.candidate(value);
      proposal = releases.plan(creator, scope, manifest);
      return proposal;
    }
    if (verb === 'build') {
      requireThat(proposal?.reviewId === value, 'review_changed');
      const { manifest, inputs } = trial.candidate(proposal.manifest.version);
      proposal = undefined;
      return releases.build(creator, scope, manifest, inputs);
    }
    if (verb === 'select') {
      requireThat(approved.has(value), 'forbidden');
      selected = value;
      return current;
    }
    const artifact = selected;
    selected = undefined;
    const plan = approved.get(artifact);
    requireThat(plan, 'forbidden');
    if (verb === 'rollback') {
      requireThat(current.active === artifact && current.fallback === plan.base, 'review_changed');
      return releases.rollback(deployer, scope, artifact);
    }
    requireThat(current.active === plan.base, 'review_changed');
    switch (verb) {
      case 'preview': return preview(artifact, plan.manifest);
      case 'stage': return releases.stage(deployer, scope, artifact);
      case 'promote': return releases.promote(deployer, scope, artifact);
      case 'drain': return releases.finishDrain(deployer, scope, artifact);
      default: throw new Error('Unknown studio command');
    }
  }
  const project = await openProject(tenantId, { revisions, command }, join(directory, 'console.sqlite'), status);
  resources.defer(() => project.close());
  const sessionGrant = { role: 'creator', projects: [tenantId], until: Date.now() + limits.ticketMs };
  async function run(action, input) {
    requireThat(['build', 'preview', 'stage', 'promote', 'rollback', 'retire'].includes(action), 'forbidden');
    const response = await project.run(sessionGrant, action, input);
    status();
    requireThat(response.state, 'unavailable');
    return response;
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
  return { directory, scope, proof, run, review, closePreview: () => closePreview(), admit, invoke, end, status, inspect, meter, recover };
}

// Recipient gets only the private URL and public build identity, never studio
// commands, project credentials, a ticket or a pairing grant.
async function readPreview({ url }) {
  const page = await fetch(url);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Beacon · private release preview/);
}

async function publish(project, version, base, recipient) {
  const { run } = project;
  await assert.rejects(run('build', { version }), { code: 'review_required' });
  const artifact = project.review(version, base);
  const built = await run('build', { version });
  assert.equal(built.result.artifact, artifact);
  for (const action of ['stage', 'promote']) {
    const { result } = await run('preview', { artifact });
    try {
      assert.equal(result.artifact, artifact);
      await recipient({ tenantId: project.scope.tenantId, artifact, url: result.url });
    } finally { await project.closePreview(); }
    await run(action, { artifact });
  }
  return artifact;
}

function verified(report) {
  const { artifact, epochs, phases, effects, snapshot, staleGrant, terminalAction, terminalSubmit } = report;
  assert.deepEqual(epochs, [1, 2, 3, 4]);
  assert.deepEqual(phases, ['frozen', 'frozen', 'frozen', 'interrupted']);
  assert.equal(staleGrant, 'forbidden');
  assert.equal(report.staleInputSent, true);
  assert.equal(report.duplicateSubmit, 'pending_effect');
  assert.equal(report.submissions, 1);
  assert.deepEqual(effects, [[report.submissionId, 'Ada:1']]);
  assert.equal(snapshot.position, 5);
  for (const result of [report.frozenSubmit, report.staleAdvance, report.stalePoll, report.restoreFailure,
    terminalAction, terminalSubmit]) assert.equal(result, 'unavailable');
  return { artifact, epochs, phases, effects, snapshot, staleGrant, terminalAction, terminalSubmit };
}

export async function rehearseManaged({ executable, onView, onPreview = readPreview } = {}) {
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
    const alphaInitial = await publish(alpha, '1.0.0', null, onPreview);
    const betaInitial = await publish(beta, '1.0.0', null, onPreview);
    await assert.rejects(beta.run('stage', { artifact: alphaInitial }), forbidden);
    await assert.rejects(alpha.run('suspend', {}), forbidden);
    const neighbor = beta.admit(betaInitial);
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
      const alphaUpgrade = await publish(alpha, '1.0.1', alphaInitial, onPreview);
      const draining = alpha.admit(alphaUpgrade);
      await assert.rejects(alpha.run('rollback', { artifact: alphaInitial }), { code: 'review_changed' });
      const report = await exercise(alpha, draining, { foreign: refuseForeign, async onReady() {
        const { state } = await alpha.run('rollback', { artifact: alphaUpgrade });
        const restored = state.releases.active;
        assert.equal(restored, alphaInitial);
        await assert.rejects(alpha.run('retire', { artifact: alphaUpgrade }), { code: 'draining' });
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
      await alpha.run('retire', { artifact: alphaUpgrade });
      await alpha.recover(alpha.admit(alphaInitial), checkNeighbor);
      await checkNeighbor();
    } });
    return { alpha: evidence, beta: verified(peer), rollback };
  });
}

if (import.meta.main) {
  console.log(JSON.stringify(await rehearseManaged({ executable: process.env.BAGLE_BEACON_WORKERD })));
}
