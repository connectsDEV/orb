import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { openReleaseController, startBeaconTrial } from './index.mjs';

const executable = process.env.BAGLE_BEACON_WORKERD;
const alpha = { tenantId: 'alpha', gameId: 'beacon' };
const beta = { tenantId: 'beta', gameId: 'beacon' };
const controller = {
  database: ':memory:', gameDomain: 'beacon-games.test',
  controlOrigins: { console: 'https://console.bagle.test', identity: 'https://identity.bagle.test',
    signer: 'https://signer.bagle.test', operator: 'https://operator.bagle.test' },
};
const error = code => ({ name: 'ReleaseError', code });
const deny = (code, action) => assert.throws(action, error(code));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

test('the release controller cannot be supplied a substitute execution binding', async () => {
  deny('isolation_unavailable', () => openReleaseController({ ...controller, beaconTrial: { invoke: () => 'fake' } }));
  const notWorkerd = fileURLToPath(new URL('./beacon.capnp.in', import.meta.url));
  await assert.rejects(startBeaconTrial(notWorkerd), error(process.platform === 'win32' && process.arch === 'x64' ?
    'runtime_changed' : 'isolation_unavailable'));
});

function checkPreviewWorkBudget(trial) {
  const candidate = trial.candidate('1.0.0');
  const workBytes = candidate.manifest.files
    .filter(file => file.visibility === 'server').reduce((sum, file) => sum + file.bytes, 0) - 1;
  const { authority, releases, close } = openReleaseController({ ...controller, beaconTrial: trial, limits: { workBytes } });
  try {
    authority.register(alpha, trial.definition);
    const creator = authority.issue(alpha, 'creator', 60_000).token;
    const reviewer = authority.issue(alpha, 'reviewer', 60_000).token;
    const operator = authority.issue(alpha, 'operator', 60_000).token;
    const review = releases.plan(creator, alpha, candidate.manifest);
    releases.approve(reviewer, alpha, candidate.manifest, review.reviewId);
    const { artifact } = releases.build(creator, alpha, candidate.manifest, candidate.inputs);
    const ticket = releases.preview(creator, alpha, artifact);
    const page = releases.invoke(ticket.token, alpha, { origin: ticket.origin, op: 'read', path: trial.definition.preview });
    assert.match(Buffer.from(page).toString(), /<h1>Beacon · private release preview<\/h1>/);
    deny('work_quota', () => releases.invoke(ticket.token, alpha, { origin: ticket.origin, op: 'execute', path: 'board' }));
    deny('invalid_transition', () => releases.stage(operator, alpha, artifact));
  } finally {
    close();
  }
}

test('standalone WorkerLoader serves only pinned Beacon revisions and isolates release recovery',
  { skip: !executable && 'requires the separately approved pinned Windows standalone binary' }, async t => {
    const limited = await startBeaconTrial(executable);
    try {
      checkPreviewWorkBudget(limited);
      deny('isolation_unavailable', () => openReleaseController({ ...controller, beaconTrial: limited }));
    } finally {
      await limited.close();
    }
    const trial = await startBeaconTrial(executable);
    let host;
    try {
      let now = 1000;
      const requests = 32;
      host = openReleaseController({ ...controller, beaconTrial: trial, clock: () => now, limits: { requests } });
      deny('isolation_unavailable', () => openReleaseController({ ...controller, beaconTrial: trial }));
      const { authority, releases } = host;
      function register(scope) {
        authority.register(scope, trial.definition);
        return Object.fromEntries(['creator', 'reviewer', 'operator', 'player'].map(role =>
          [role, authority.issue(scope, role, 180_000).token]));
      }
      const a = register(alpha);
      const b = register(beta);
      const v1 = '1.0.0', v2 = '1.0.1';
      const approve = (scope, roles, candidate) => {
        const review = releases.plan(roles.creator, scope, candidate.manifest);
        assert.equal(releases.approve(roles.reviewer, scope, candidate.manifest, review.reviewId), review.id);
        return review;
      };
      let unreviewed = trial.candidate(v1);
      unreviewed.inputs.dependencies.unreviewed = Buffer.from('not a reviewed input');
      unreviewed.manifest.dependencies.push({ name: 'unreviewed', version: '1.0.0', bytes: 20,
        sha256: hash(unreviewed.inputs.dependencies.unreviewed) });
      approve(alpha, a, unreviewed);
      deny('fixture_not_reviewed', () => releases.build(a.creator, alpha, unreviewed.manifest, unreviewed.inputs));

      const patched = trial.candidate(v1);
      const clean = trial.candidate(v1);
      approve(alpha, a, clean);
      patched.inputs.files[trial.definition.entry][0] ^= 1;
      deny('input_changed', () => releases.build(a.creator, alpha, clean.manifest, patched.inputs));
      const entry = patched.manifest.files.find(file => file.path === trial.definition.entry);
      entry.sha256 = hash(patched.inputs.files[trial.definition.entry]);
      approve(alpha, a, patched);
      deny('fixture_not_reviewed', () => releases.build(a.creator, alpha, patched.manifest, patched.inputs));

      function build(scope, roles, version) {
        const candidate = trial.candidate(version);
        const review = approve(scope, roles, candidate);
        const result = releases.build(roles.creator, scope, candidate.manifest, candidate.inputs);
        assert.equal(result.artifact, review.id);
        assert.equal(result.mode, 'local-beacon');
        return { artifact: result.artifact, bytes: result.bytes, review };
      }
      const call = (scope, ticket, path, op = 'execute', origin = ticket.origin) =>
        releases.invoke(ticket.token, scope, { origin, op, path });
      const readPreview = (scope, ticket) => assert.match(Buffer.from(call(scope, ticket, trial.definition.preview, 'read')).toString(),
        /<h1>Beacon · private release preview<\/h1>/);
      const observedKeys = new Set();
      const runtimeMs = [];
      async function observe(scope, ticket, path, version, status = 200) {
        const result = await call(scope, ticket, path);
        assert.equal(result.status, status);
        assert.equal(result.tenant, scope.tenantId);
        assert.equal(result.version, version);
        assert.ok(Number.isFinite(result.elapsedMs) && result.elapsedMs >= 0);
        observedKeys.add(result.key);
        runtimeMs.push(result.elapsedMs);
        return result;
      }
      async function promote(scope, roles, artifact, version) {
        const ticket = releases.preview(roles.creator, scope, artifact);
        readPreview(scope, ticket);
        deny('invalid_transition', () => releases.stage(roles.operator, scope, artifact));
        assert.equal((await observe(scope, ticket, 'board', version)).board.position, 4);
        releases.stage(roles.operator, scope, artifact);
        deny('forbidden', () => call(scope, ticket, 'board'));
        const staged = releases.preview(roles.creator, scope, artifact);
        assert.equal((await observe(scope, staged, 'board', version)).board.position, 4);
        deny('invalid_transition', () => releases.promote(roles.operator, scope, artifact));
        readPreview(scope, staged);
        releases.promote(roles.operator, scope, artifact);
        deny('forbidden', () => call(scope, staged, 'board'));
      }

      const a1 = build(alpha, a, v1);
      const b1 = build(beta, b, v1);
      assert.notEqual(a1.artifact, b1.artifact);
      deny('unavailable', () => releases.admit(a.player, alpha));
      deny('forbidden', () => releases.preview(a.creator, beta, b1.artifact));
      const privateTicket = releases.preview(a.creator, alpha, a1.artifact);
      deny('capability_denied', () => call(alpha, privateTicket, 'turn'));
      deny('forbidden', () => call(alpha, privateTicket, 'board', 'execute', controller.controlOrigins.operator));
      deny('not_found', () => call(alpha, privateTicket, trial.definition.entry, 'read'));
      releases.end(privateTicket.token, alpha);
      await promote(alpha, a, a1.artifact, v1);
      await promote(beta, b, b1.artifact, v1);
      const revokedPlayer = authority.issue(alpha, 'player', 180_000).token;
      const revoked = releases.admit(revokedPlayer, alpha);
      const unconfirmedTurn = call(alpha, revoked, 'turn');
      authority.revoke(alpha, revokedPlayer);
      await assert.rejects(unconfirmedTurn, error('forbidden'));
      const old = releases.admit(a.player, alpha);
      const neighbor = releases.admit(b.player, beta);
      const afterRevocation = await observe(alpha, old, 'board', v1);
      assert.equal(afterRevocation.board.position, 4);
      assert.equal(afterRevocation.storedBytes, 0);
      const firstTurn = await observe(alpha, old, 'turn', v1);
      assert.equal(firstTurn.board.position, 3);
      assert.ok(firstTurn.storedBytes > 0 && firstTurn.storedBytes <= 4096);
      assert.equal((await observe(beta, neighbor, 'board', v1)).board.position, 4);

      const a2 = build(alpha, a, v2);
      assert.equal(a2.review.base, a1.artifact);
      assert.deepEqual(a2.review.changes.files.map(change => [change.before?.path ?? null, change.after?.path ?? null]),
        [[null, 'beacon-v2.mjs'], ['beacon-v1.mjs', null]]);
      assert.deepEqual(a2.review.changes.dependencies, []);
      await promote(alpha, a, a2.artifact, v2);
      const current = releases.admit(a.player, alpha);
      assert.equal(current.artifact, a2.artifact);
      assert.equal((await observe(alpha, old, 'board', v1)).board.position, 3);
      deny('draining', () => releases.finishDrain(a.operator, alpha, a1.artifact));
      const secondTurn = await observe(alpha, current, 'turn', v2);
      assert.equal(secondTurn.board.position, 5);
      const overflow = await observe(alpha, current, 'capacity', v2, 413);
      assert.equal(overflow.error, 'fixture_storage_quota');
      assert.equal(overflow.storedBytes, secondTurn.storedBytes);
      assert.equal((await observe(alpha, current, 'board', v2)).board.position, 5);

      const outbound = await observe(alpha, current, 'denied', v2);
      assert.equal(outbound.outboundStatus, 403);
      assert.equal(outbound.outboundBody, 'blocked by local Beacon trial');
      assert.deepEqual(outbound.bindings, ['KEY', 'TENANT']);
      for (const op of ['secrets', 'shell', 'egress', 'storage']) deny('capability_denied', () => call(alpha, current, 'board', op));
      deny('capability_denied', () => call(alpha, current, 'unapproved'));
      const work = await observe(alpha, current, 'work', v2);
      assert.deepEqual([work.workBytes, work.checksum], [262_144, 33_423_360]);
      const canary = await observe(alpha, current, 'canary', v2, 503);
      assert.equal(canary.healthy, false);

      // An already-started invocation must not publish after its parent is revoked.
      const stale = call(alpha, old, 'board');
      await assert.rejects(call(alpha, current, 'board'), error('request_quota'));
      authority.revoke(alpha, a.player);
      await assert.rejects(stale, error('forbidden'));
      assert.deepEqual(releases.fail(a.operator, alpha, a2.artifact), { active: a1.artifact });
      deny('forbidden', () => call(alpha, old, 'board'));
      deny('forbidden', () => call(alpha, current, 'board'));
      const restoredPlayer = authority.issue(alpha, 'player', 180_000).token;
      const restored = releases.admit(restoredPlayer, alpha);
      assert.equal(restored.artifact, a1.artifact);
      assert.equal((await observe(alpha, restored, 'board', v1)).board.position, 3);
      assert.equal(releases.status(b.operator, beta).active, b1.artifact);
      assert.equal((await observe(beta, neighbor, 'board', v1)).board.position, 4);

      const b2 = build(beta, b, v2);
      await promote(beta, b, b2.artifact, v2);
      const draining = releases.admit(b.player, beta);
      assert.deepEqual(releases.rollback(b.operator, beta, b2.artifact), { active: b1.artifact });
      assert.equal(releases.admit(b.player, beta).artifact, b1.artifact);
      assert.equal((await observe(beta, draining, 'board', v2)).board.position, 4);
      deny('draining', () => releases.finishDrain(b.operator, beta, b2.artifact));
      releases.end(draining.token, beta);
      releases.finishDrain(b.operator, beta, b2.artifact);
      assert.equal(observedKeys.size, 4);

      now += 60_000;
      const newA = releases.admit(restoredPlayer, alpha);
      const newB = releases.admit(b.player, beta);
      assert.equal((await observe(alpha, newA, 'board', v1)).board.position, 3);
      for (let i = 1; i < requests; i++) deny('capability_denied', () => call(alpha, newA, 'board', 'secrets'));
      deny('request_quota', () => call(alpha, newA, 'board'));
      assert.equal((await observe(beta, newB, 'board', v1)).board.position, 4);
      t.diagnostic(JSON.stringify({ artifacts: { alpha: [a1.artifact, a2.artifact], beta: [b1.artifact, b2.artifact] },
        artifactBytes: [a1.bytes, a2.bytes], snapshotBytes: [firstTurn.storedBytes, secondTurn.storedBytes],
        loopbackRoundTripSamples: runtimeMs.length, loopbackRoundTripTotalMs: runtimeMs.reduce((sum, ms) => sum + ms, 0),
        workBytes: work.workBytes, workRoundTripMs: work.elapsedMs, acceptedAttemptsPerTenantWindow: requests,
        memoryMiBConfigured: 32, runtimeCpuCeiling: 'not enforced by this trial', runtimeDiskCeiling: 'not exercised', vmIsolation: false }));
    } finally {
      try { host?.close(); }
      finally { await trial.close(); }
    }
  });
