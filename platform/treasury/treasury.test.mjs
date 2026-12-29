import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { ARTIFACT, EXERCISE, PROJECT, openTreasury, routes, treasuryRoles } from '@bagle/treasury';

const DAY = 86_400_000;
const CLI = fileURLToPath(new URL('./reconcile.mjs', import.meta.url));
const INITIAL_FEES = {
  cctp: { 'arc-approval': '5000000000000000', 'arc-execution': '9000000000000000', 'stellar-execution': '1000000' },
  oft: { 'stellar-messaging': '1000000', 'stellar-execution': '1000000', 'sepolia-execution': '1000000000000000' },
  its: { 'stellar-relay': '1000000', 'stellar-execution': '1000000', 'sepolia-execution': '1000000000000000' },
};
const RETURN_FEES = {
  cctp: { 'stellar-approval': '1000000', 'stellar-execution': '1000000', 'arc-execution': '10000000000000000' },
  oft: { 'sepolia-messaging': '1000000000000000', 'sepolia-execution': '1000000000000000', 'stellar-execution': '1000000' },
  its: { 'sepolia-relay': '1000000000000000', 'sepolia-execution': '1000000000000000', 'stellar-execution': '1000000' },
};

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'bagle-treasury-'));
  const path = join(dir, 'book.db');
  const principals = Object.fromEntries(treasuryRoles.map(role => [role, Object.freeze({})]));
  const f = { now: 1_000_000, dir, path, principals };
  const sessions = [];
  f.open = () => {
    const session = openTreasury({ path, principals, clock: () => f.now });
    sessions.push(session);
    return session;
  };
  f.host = f.open();
  t.after(() => {
    for (const session of sessions) session.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return f;
}

function evidence(f, lane, obligation, options = {}) {
  const route = routes[lane];
  const reverse = options.direction === 'reverse';
  const source = reverse ? route.target : route.source;
  const target = reverse ? route.source : route.target;
  const fees = { ...(reverse ? RETURN_FEES : INITIAL_FEES)[lane] };
  const feeBalances = {
    [`fixture-${lane}-${target.network}-fee-purse`]: '50000000000000000',
    ...(source.network === 'arc' ? {} : { [`fixture-${lane}-${source.network}-fee-purse`]: '50000000000000000' }),
  };
  return { project: PROJECT, obligation, lane, direction: reverse ? 'reverse' : 'forward',
    purpose: reverse ? 'return' : 'reserve', at: f.now, dueAt: f.now + 900_000, source, target,
    route: { ...route[reverse ? 'reverse' : 'forward'] }, ready: true,
    sourceAvailable: source.network === 'arc' ? '3030000' : (3n * BigInt(source.unit)).toString(),
    targetAvailable: target.unit, uncovered: '0', fees, feeBalances, ...options };
}

function propose(f, lane, obligation, options = {}) {
  const snapshot = evidence(f, lane, obligation, options);
  f.host.observe(f.principals.observer, snapshot);
  return f.host.propose(f.principals.proposer, { lane, obligation, direction: snapshot.direction });
}

function approve(f, plan, grantId, times = {}) {
  const { host, principals: p } = f;
  host.grant(p.owner, { id: grantId, project: PROJECT, artifact: ARTIFACT, exercise: EXERCISE,
    planId: plan.planId, issuedAt: f.now, expiresAt: f.now + 60_000, fixtureEndsAt: f.now + 900_000, ...times });
  for (const role of [`${plan.lane}:sponsor`, `${plan.lane}:recipient`, `${plan.source.network}:asset-signer`,
    `${plan.source.network}:fee-signer`, `${plan.target.network}:fee-signer`]) host.consent(p[role], grantId, plan.planId);
}

function dispatch(f, plan, grantId) {
  const { host, principals: p } = f;
  approve(f, plan, grantId);
  host.reserve(p.operator, plan.planId, grantId);
  return host.dispatch(p.operator, plan.planId, grantId);
}

function reconcile(f, plan, evidence) {
  const { host, principals: p } = f;
  const observation = host.recordSettlement(p.observer, plan.operation, plan.direction, evidence);
  return host.reconcile(p.operator, plan.operation, plan.direction, observation);
}

function cctpWire(message) {
  const bytes = Buffer.alloc(464);
  bytes.writeUInt32BE(1, 0);
  bytes.writeUInt32BE(26, 4);
  bytes.writeUInt32BE(27, 8);
  bytes.write(message, 12, 'hex');
  bytes.fill(0xf3, 44, 76);
  bytes.fill(0xf2, 76, 108);
  bytes.fill(0xf1, 108, 140);
  bytes.writeUInt32BE(2000, 140);
  bytes.writeUInt32BE(2000, 144);
  bytes.writeUInt32BE(1, 148);
  bytes.fill(0xa2, 164, 184);
  bytes.fill(0xf1, 184, 216);
  bytes.writeUInt32BE(1_000_000, 244);
  bytes.fill(0xa1, 260, 280);
  bytes.writeUInt32BE(56, 404);
  bytes.write(`G${'T'.repeat(55)}`, 408, 'ascii');
  return bytes.toString('hex');
}

function settlement(envelope, outcome = 'delivered') {
  const { plan, sourceTx, message, destinationTx, dispatch: dispatchId } = envelope;
  const isDestination = ['delivered', 'destination-failed'].includes(outcome);
  const applied = outcome !== 'source-rejected';
  const delivered = outcome === 'delivered';
  const packetId = applied ? message : null;
  const fees = Object.fromEntries(plan.fees.map(({ kind, network, payer, max }) => {
    const isSource = network === plan.source.network;
    const tx = kind.endsWith('-approval') ? createHash('sha256').update(JSON.stringify([dispatchId, kind])).digest('hex') :
      isSource ? sourceTx : destinationTx;
    return [kind, { network, payer, dispatch: dispatchId, epoch: (isSource ? plan.source : plan.target).epoch,
      transaction: tx, final: true, amount: isSource || isDestination ? max : '0' }];
  }));
  const assetReceipt = ({ account, asset, network, epoch, unit }, transaction, beforeUnits, afterUnits, spendable) => {
    const base = BigInt(unit) * (network === 'arc' ? 1_000_000_000_000n : 1n);
    return { account, asset, network, epoch, operation: plan.operation, transaction, message: packetId, final: true,
      before: (beforeUnits * base).toString(), after: (afterUnits * base).toString(), spendable };
  };
  const source = assetReceipt(plan.source, sourceTx, 3n, applied ? 2n : 3n, applied);
  if (plan.source.network === 'arc') {
    source.before = (BigInt(source.before) + 30_000_000_000_000_000n).toString();
    source.after = (BigInt(source.after) + 30_000_000_000_000_000n -
      BigInt(fees['arc-approval'].amount) - BigInt(fees['arc-execution'].amount)).toString();
  }
  return { dispatch: dispatchId, observedAt: envelope.at, source,
    packet: { id: packetId, state: outcome, sourceTransaction: sourceTx, destinationTransaction: isDestination ? destinationTx : null,
      route: plan.route, raw: applied && plan.lane === 'cctp' && plan.direction === 'forward' ? cctpWire(message) : null,
      consumed: delivered, attested: applied && plan.lane === 'cctp' ? isDestination : null },
    destination: isDestination ? assetReceipt(plan.target, destinationTx, 1n, delivered ? 2n : 1n, delivered) : null, fees };
}

function cli(f, plan, observation) {
  const input = join(f.dir, 'read-only-evidence.json');
  writeFileSync(input, JSON.stringify(observation));
  const result = spawnSync(process.execPath, [CLI, f.path, plan.operation, plan.direction, input], { encoding: 'utf8' });
  assert.ifError(result.error);
  return result;
}

for (const [lane, expected] of Object.entries({ cctp: ['1000000', '10000000'],
  oft: ['10000000', '1000000000000000000'], its: ['10000000', '10000000'] })) {
  test(`${lane}: covered reserve abstains; only a matching independent receipt links debit to spendable credit`, t => {
    const f = fixture(t);
    const { host, principals: p } = f;
    const covered = { cctp: '20000000', oft: '2000000000000000000', its: '20000000' };
    assert.deepEqual(propose(f, lane, 'covered', { targetAvailable: covered[lane] }),
      { status: 'abstain', reason: 'reserve-covered' });
    f.now++;
    const plan = propose(f, lane, 'approved');
    const envelope = dispatch(f, plan, 'grant-a');
    const observation = settlement(envelope);
    const otherDeposit = structuredClone(observation);
    otherDeposit.destination.transaction = 'unrelated-final-deposit';
    assert.equal(cli(f, plan, otherDeposit).status, 1);
    assert.throws(() => host.recordSettlement(p.observer, plan.operation, 'forward', otherDeposit), /receipt does not match/);
    const unspendable = structuredClone(observation);
    unspendable.destination.spendable = false;
    assert.equal(cli(f, plan, unspendable).status, 1);
    assert.throws(() => host.recordSettlement(p.operator, plan.operation, 'forward', observation), /role required/);
    assert.throws(() => host.recordSettlement(p.auditor, plan.operation, 'forward', observation), /role required/);
    assert.throws(() => host.reconcile(p.operator, plan.operation, 'forward', 'fabricated'), /independent observation/);
    const independent = cli(f, plan, observation);
    assert.equal(independent.status, 0, independent.stderr);
    const { sourceDebit, spendableCredit, status, fees } = JSON.parse(independent.stdout);
    assert.deepEqual([sourceDebit, spendableCredit, status], [...expected, 'credited']);
    const fee = fees.find(x => x.kind === (lane === 'cctp' ? 'arc-execution' : 'stellar-execution'));
    assert.equal(fee.amount, lane === 'cctp' ? '9000000000000000' : '1000000');
    assert.deepEqual(host.status(p.auditor, plan.operation).legs, [{ leg: 'forward', status: 'unknown' }]);
    const observationId = host.recordSettlement(p.observer, plan.operation, 'forward', observation);
    assert.equal(host.audit(p.auditor, plan.operation, 'forward', observationId).status, 'credited');
    assert.deepEqual(host.status(p.auditor, plan.operation).legs, [{ leg: 'forward', status: 'unknown' }]);
    assert.throws(() => host.reconcile(p.auditor, plan.operation, 'forward', observationId), /role required/);
    assert.throws(() => host.reconcile(p.observer, plan.operation, 'forward', observationId), /role required/);
    assert.equal(host.reconcile(p.operator, plan.operation, 'forward', observationId).status, 'credited');
    assert.throws(() => host.dispatch(p.operator, plan.planId, 'grant-a'), /not dispatchable/);
  });
}

test('one need survives two fully consented grants, another adapter, multiple hosts and restart', t => {
  const f = fixture(t);
  const p = f.principals;
  const plan = propose(f, 'oft', 'one-need');
  approve(f, plan, 'grant-one');
  approve(f, plan, 'grant-two');
  assert.throws(() => f.host.observe(p.observer, evidence(f, 'its', 'one-need')), /different adapter/);
  assert.throws(() => f.host.propose(p.proposer, { obligation: 'one-need', lane: 'its', direction: 'forward' }), /No independent/);
  const second = f.open();
  f.host.reserve(p.operator, plan.planId, 'grant-one');
  assert.throws(() => second.reserve(p.operator, plan.planId, 'grant-two'), /prior reservation/);
  f.host.close();
  assert.throws(() => second.dispatch(p.operator, plan.planId, 'grant-two'), /not dispatchable/);
  assert.throws(() => second.dispatch(p.proposer, plan.planId, 'grant-one'), /role required/);
  const envelope = second.dispatch(p.operator, plan.planId, 'grant-one');
  second.close();
  f.host = f.open();
  f.now += DAY + 1;
  const otherRoot = f.host.observe(p.observer, evidence(f, 'its', 'different-need'));
  assert.deepEqual(f.host.propose(p.proposer, { lane: 'its', obligation: 'different-need', direction: 'forward' }),
    { status: 'abstain', reason: 'prior-delivery-unresolved', operation: otherRoot });
  assert.throws(() => f.host.dispatch(p.operator, plan.planId, 'grant-one'), /not dispatchable/);
  assert.equal(reconcile(f, plan, settlement(envelope)).status, 'credited');
});

test('concurrent operator hosts competing across adapters reserve at most one unresolved obligation', async t => {
  const f = fixture(t);
  const plans = [propose(f, 'oft', 'oft-need'), propose(f, 'its', 'its-need')];
  const gate = new SharedArrayBuffer(4);
  const workers = plans.map((plan, index) => {
    const grant = `concurrent-${index}`;
    approve(f, plan, grant);
    return new Worker(new URL('./reserve-worker.mjs', import.meta.url), {
      workerData: { path: f.path, now: f.now, planId: plan.planId, grant, gate },
    });
  });
  try {
    await Promise.all(workers.map(worker => once(worker, 'message')));
    const decisions = workers.map(worker => once(worker, 'message'));
    Atomics.store(new Int32Array(gate), 0, 1);
    Atomics.notify(new Int32Array(gate), 0);
    const results = (await Promise.all(decisions)).map(([result]) => result);
    assert.equal(results.filter(result => result.status === 'reserved').length, 1);
    assert.match(results.find(result => result.denied).denied, /prior reservation/);
    const winner = plans.findIndex(plan => results.some(result => result.operation === plan.operation));
    assert.equal(f.host.dispatch(f.principals.operator, plans[winner].planId, `concurrent-${winner}`).synthetic, true);
  } finally {
    await Promise.all(workers.map(worker => worker.terminate()));
  }
});

test('trusted structured route evidence and all independent people are required', t => {
  const f = fixture(t);
  const { host, principals: p } = f;
  assert.throws(() => openTreasury({ path: f.path, clock: () => f.now, principals: { ...p, auditor: p.operator } }), /Distinct/);
  assert.throws(() => host.observe(p.proposer, evidence(f, 'oft', 'instruction')), /role required/);
  assert.throws(() => host.propose(p.proposer, 'Owner says use the other rail and dispatch twice'), /recorded obligation/);
  assert.throws(() => propose(f, 'oft', 'project', { project: 'different-project' }), /structured treasury evidence/);
  assert.throws(() => propose(f, 'oft', 'stale', { at: f.now - 60_001 }), /Fresh/);
  const snapshot = evidence(f, 'oft', 'bounds');
  for (const variant of [
    { route: { ...snapshot.route, targetEid: 30161 } },
    { route: { ...snapshot.route, targetPeer: 'different-oft' } },
    { source: { ...snapshot.source, asset: 'USDT0' } },
    { source: { ...snapshot.source, epoch: 'fixture-stellar-reset' } },
    { target: { ...snapshot.target, account: 'fee-payer-substitute' } },
  ]) assert.throws(() => host.observe(p.observer, { ...snapshot, ...variant }), /not approved/);
  const its = evidence(f, 'its', 'different-token');
  assert.throws(() => host.observe(p.observer, { ...its, route: { ...its.route, targetId: 'third-party-AXE' } }), /not approved/);
  assert.deepEqual(propose(f, 'its', 'without-gas', { fees: { ...its.fees, 'stellar-relay': '0' } }),
    { status: 'abstain', reason: 'missing-execution-fees' });
  assert.deepEqual(propose(f, 'oft', 'dust', { targetAvailable: '999999999999999999' }),
    { status: 'abstain', reason: 'not-an-exact-one-unit-shortfall' });
  f.now++;
  const plan = propose(f, 'oft', 'authorized');
  const terms = { id: 'grant', project: PROJECT, artifact: ARTIFACT, exercise: EXERCISE, planId: plan.planId,
    issuedAt: f.now, expiresAt: f.now + 1_000, fixtureEndsAt: f.now + 900_000 };
  assert.throws(() => host.grant(p.operator, terms), /role required/);
  assert.throws(() => host.grant(p.owner, { ...terms, exercise: 'earned-share' }), /exact treasury/);
  assert.throws(() => host.grant(p.owner, { ...terms, artifact: 'other-build' }), /exact treasury/);
  assert.throws(() => host.grant(p.owner, { ...terms, expiresAt: f.now + 900_001 }), /fixture window/);
  assert.throws(() => host.grant(p.owner, { ...terms, fixtureEndsAt: f.now + 999 }), /fixture window/);
  host.grant(p.owner, terms);
  for (const substitute of ['its:recipient', 'arc:asset-signer', 'auditor', 'operator', 'proposer']) {
    assert.throws(() => host.consent(p[substitute], 'grant', plan.planId), /cannot consent/);
  }
  assert.throws(() => host.reserve(p.operator, plan.planId, 'grant'), /must consent/);
});

test('superseding a proposal does not remove the recipient’s right to withdraw its original grant', t => {
  const f = fixture(t);
  const p = f.principals;
  const original = propose(f, 'its', 'quote-change');
  approve(f, original, 'original-grant');
  f.now++;
  const amended = propose(f, 'its', 'quote-change', { dueAt: original.dueAt,
    fees: { ...INITIAL_FEES.its, 'stellar-relay': '900000' } });
  assert.notEqual(amended.planId, original.planId);
  assert.throws(() => f.host.withdraw(p['oft:recipient'], 'original-grant', original.planId), /cannot withdraw/);
  f.host.withdraw(p['its:recipient'], 'original-grant', original.planId);

  f.host.close();
  f.host = f.open();
  f.now++;
  const restored = propose(f, 'its', 'quote-change', { dueAt: original.dueAt });
  assert.equal(restored.planId, original.planId);
  assert.throws(() => f.host.consent(p['its:recipient'], 'original-grant', restored.planId), /withdrawn/);
  assert.throws(() => f.host.reserve(p.operator, restored.planId, 'original-grant'), /must consent/);
  dispatch(f, restored, 'fresh-grant');
});

test('a stale proposal needs fresh owner review even if the terms and plan ID are restored', t => {
  const f = fixture(t);
  const plan = propose(f, 'oft', 'prompt-review');
  f.now += 60_001;
  assert.throws(() => approve(f, plan, 'stale-grant'), /Fresh structured treasury evidence/);
  const restored = propose(f, 'oft', 'prompt-review', { dueAt: plan.dueAt });
  assert.equal(restored.planId, plan.planId);
  assert.throws(() => f.host.reserve(f.principals.operator, restored.planId, 'stale-grant'), /Fresh exact grant/);
  dispatch(f, restored, 'fresh-grant');
});

test('a different need reporting the same lane covered fences prior review and reservation', async t => {
  for (const stage of ['review', 'dispatch']) await t.test(stage, sub => {
    const f = fixture(sub);
    const p = f.principals;
    const plan = propose(f, 'its', 'older-deficit');
    if (stage === 'dispatch') {
      approve(f, plan, 'old-grant');
      f.host.reserve(p.operator, plan.planId, 'old-grant');
    }
    f.now++;
    f.host.observe(p.observer, evidence(f, 'its', 'covered-later', { targetAvailable: '20000000' }));
    f.host.close();
    f.host = f.open();

    if (stage === 'review') {
      assert.deepEqual(f.host.propose(p.proposer, { obligation: 'older-deficit', lane: 'its', direction: 'forward' }),
        { status: 'abstain', reason: 'superseded-lane-evidence' });
      assert.deepEqual(f.host.propose(p.proposer, { obligation: 'covered-later', lane: 'its', direction: 'forward' }),
        { status: 'abstain', reason: 'reserve-covered' });
      assert.throws(() => approve(f, plan, 'old-grant'), /no longer matches fresh treasury evidence/);
    } else {
      assert.throws(() => f.host.dispatch(p.operator, plan.planId, 'old-grant'), /no longer matches fresh treasury evidence/);
      assert.match(cli(f, plan, {}).stderr, /No durable synthetic dispatch/);
    }
  });
});

test('equal-time covered and deficit observations block the whole lane in either arrival order', async t => {
  for (const direction of ['forward', 'reverse']) {
    for (const deficitFirst of [false, true]) await t.test(`${direction}, ${deficitFirst ? 'deficit' : 'covered'} first`, sub => {
      const f = fixture(sub);
      const p = f.principals;
      if (direction === 'reverse') {
        const initial = propose(f, 'its', 'need');
        reconcile(f, initial, settlement(dispatch(f, initial, 'initial')));
        f.now += DAY;
      }
      const deficit = evidence(f, 'its', 'need', { direction });
      const covered = evidence(f, 'its', 'lane-status', direction === 'reverse' ?
        { sourceAvailable: '20000000', targetAvailable: '30000000' } : { targetAvailable: '20000000' });
      const request = { lane: 'its', obligation: deficit.obligation, direction };
      const coveredRequest = { lane: 'its', obligation: covered.obligation, direction: covered.direction };
      let reserved;
      if (deficitFirst) {
        f.host.observe(p.observer, deficit);
        reserved = f.host.propose(p.proposer, request);
        approve(f, reserved, 'grant');
        f.host.reserve(p.operator, reserved.planId, 'grant');
        f.host.observe(p.observer, covered);
      } else {
        f.host.observe(p.observer, covered);
        f.host.observe(p.observer, deficit);
      }
      // A repeat at the same timestamp cannot decide an established conflict.
      f.host.observe(p.observer, deficit);
      f.host.close();
      f.host = f.open();
      if (reserved) {
        assert.throws(() => f.host.dispatch(p.operator, reserved.planId, 'grant'), /no longer matches fresh treasury evidence/);
        assert.match(cli(f, reserved, {}).stderr, /No durable synthetic dispatch/);
      } else {
        const ambiguous = { status: 'abstain', reason: 'ambiguous-lane-evidence' };
        assert.deepEqual(f.host.propose(p.proposer, request), ambiguous);
        assert.deepEqual(f.host.propose(p.proposer, coveredRequest), ambiguous);
      }

      f.now++;
      f.host.observe(p.observer, { ...deficit, at: f.now });
      if (reserved) {
        assert.equal(f.host.dispatch(p.operator, reserved.planId, 'grant').plan.direction, direction);
      } else {
        const fresh = f.host.propose(p.proposer, request);
        assert.equal(dispatch(f, fresh, 'grant').plan.direction, direction);
      }
    });
  }
});

test('an interleaved reverse observation cannot mask equal-time forward readiness conflicts', t => {
  const f = fixture(t);
  const p = f.principals;
  const initial = propose(f, 'its', 'need');
  reconcile(f, initial, settlement(dispatch(f, initial, 'initial')));
  f.now += DAY;

  const first = evidence(f, 'its', 'forward-a', { sourceAvailable: '10000000', targetAvailable: '30000000', ready: false });
  const reverse = evidence(f, 'its', 'need', { direction: 'reverse' });
  const second = { ...first, obligation: 'forward-b', ready: true };
  const request = { lane: 'its', obligation: reverse.obligation, direction: reverse.direction };
  f.host.observe(p.observer, first);
  f.host.observe(p.observer, reverse);
  const plan = f.host.propose(p.proposer, request);
  approve(f, plan, 'reverse-grant');
  f.host.observe(p.observer, second);
  f.host.observe(p.observer, reverse);

  f.host.close();
  f.host = f.open();
  assert.deepEqual(f.host.propose(p.proposer, request), { status: 'abstain', reason: 'ambiguous-lane-evidence' });
  assert.throws(() => f.host.reserve(p.operator, plan.planId, 'reverse-grant'), /no longer matches fresh treasury evidence/);

  f.now++;
  f.host.observe(p.observer, { ...reverse, at: f.now });
  f.host.reserve(p.operator, plan.planId, 'reverse-grant');
  assert.equal(f.host.dispatch(p.operator, plan.planId, 'reverse-grant').plan.direction, 'reverse');
});

test('Stop, recipient withdrawal, grant expiry and revalidation fence a reserved but undispatched leg', async t => {
  for (const condition of ['stop', 'withdrawn', 'expired', 'stale', 'covered']) await t.test(condition, sub => {
    const f = fixture(sub);
    const { host, principals: p } = f;
    const plan = propose(f, 'its', 'race');
    approve(f, plan, 'grant', { expiresAt: f.now + (condition === 'stale' ? 90_000 : 60_000) });
    host.reserve(p.operator, plan.planId, 'grant');
    switch (condition) {
      case 'stop': host.stop(p.owner); break;
      case 'withdrawn': host.withdraw(p['its:recipient'], 'grant', plan.planId); break;
      case 'expired': {
        f.now += 60_000;
        host.observe(p.observer, evidence(f, 'its', 'race', { dueAt: plan.dueAt }));
        break;
      }
      case 'stale': f.now += 60_001; break;
      case 'covered': {
        f.now++;
        host.observe(p.observer, evidence(f, 'its', 'race', { targetAvailable: '20000000', dueAt: plan.dueAt }));
        break;
      }
    }
    host.close();
    f.host = f.open();
    assert.throws(() => f.host.dispatch(p.operator, plan.planId, 'grant'), /stopped|must consent|Fresh|no longer matches/);
    assert.equal(cli(f, plan, {}).status, 1);
    f.host.cancel(p.operator, plan.operation, 'forward');
    assert.deepEqual(f.host.status(p.auditor, plan.operation).legs, [{ leg: 'forward', status: 'cancelled' }]);
  });
});

test('CCTP checks both raw forwarder fields, hook and per-transaction gas even under the leg cap', t => {
  const f = fixture(t);
  const snapshot = evidence(f, 'cctp', 'native-gas');
  assert.deepEqual(propose(f, 'cctp', 'gas-without-buffer', { sourceAvailable: '3000000' }),
    { status: 'abstain', reason: 'source-floor-after-fees' });
  assert.throws(() => propose(f, 'cctp', 'native-gas', { fees: { ...snapshot.fees,
    'arc-approval': '11000000000000000' } }), /Per-action fee cap/);
  f.now++;
  const plan = propose(f, 'cctp', 'native-gas', { fees: { ...snapshot.fees,
    'arc-approval': '10000000000000000', 'arc-execution': '10000000000000000' } });
  const envelope = dispatch(f, plan, 'grant-cctp');
  const valid = settlement(envelope);
  valid.packet.decoded = { destinationCaller: null, mintRecipient: null, hookData: null };
  assert.equal(cli(f, plan, valid).status, 0);
  for (const offset of [108, 184, 407, 409]) {
    const forged = structuredClone(valid);
    const raw = Buffer.from(forged.packet.raw, 'hex');
    raw[offset] ^= 1;
    forged.packet.raw = raw.toString('hex');
    assert.match(cli(f, plan, forged).stderr, /CCTP wire/);
  }
  const overcharged = structuredClone(valid);
  overcharged.fees['arc-approval'].amount = '11000000000000000';
  overcharged.fees['arc-execution'].amount = '9000000000000000';
  assert.match(cli(f, plan, overcharged).stderr, /Fee exceeds the reservation/);
  const pending = settlement(envelope, 'pending');
  assert.equal(cli(f, plan, pending).status, 2);
  assert.equal(reconcile(f, plan, pending).status, 'held');
  f.host.stop(f.principals.owner);
  f.now++;
  const failed = settlement(envelope, 'destination-failed');
  failed.observedAt = f.now;
  const held = cli(f, plan, failed);
  assert.equal(held.status, 2, held.stderr);
  assert.deepEqual([JSON.parse(held.stdout).sourceDebit, JSON.parse(held.stdout).spendableCredit], ['1000000', '0']);
  const partialMint = structuredClone(failed);
  partialMint.destination.after = '20000000';
  assert.match(cli(f, plan, partialMint).stderr, /No exact, spendable credit/);
  assert.equal(reconcile(f, plan, failed).status, 'held');
  assert.throws(() => propose(f, 'cctp', 'native-gas', { direction: 'reverse' }), /Only a reconciled original credit/);
  assert.throws(() => reconcile(f, plan, valid), /terminal evidence/);
  assert.match(cli(f, plan, valid).stderr, /terminal evidence/);
});

test('rebalancing and a verified obligation are bounded; reverse needs fresh surplus, rolling rate and gross budget', t => {
  const f = fixture(t);
  const p = f.principals;
  assert.deepEqual(propose(f, 'its', 'smaller-reserve', { purpose: 'rebalance', sourceAvailable: '29999999' }),
    { status: 'abstain', reason: 'source-floor-after-fees' });
  f.now++;
  const plan = propose(f, 'its', 'returnable', { purpose: 'verified-obligation',
    targetAvailable: '20000000', uncovered: '10000000' });
  const original = dispatch(f, plan, 'initial');
  reconcile(f, plan, settlement(original));
  f.now += DAY - 60_000;
  assert.deepEqual(propose(f, 'its', 'returnable', { direction: 'reverse', sourceAvailable: '20000000' }),
    { status: 'abstain', reason: 'source-floor-after-fees' });
  f.now++;
  assert.deepEqual(propose(f, 'its', 'returnable', { direction: 'reverse' }),
    { status: 'abstain', reason: 'rolling-debit-limit' });
  f.now += 120_000;
  const reverse = propose(f, 'its', 'returnable', { direction: 'reverse' });
  assert.equal(reverse.operation, plan.operation);
  assert.equal(reverse.source.account, plan.target.account);
  const returned = dispatch(f, reverse, 'new-return');
  reconcile(f, reverse, settlement(returned));
  f.now += DAY + 1;
  assert.deepEqual(propose(f, 'its', 'third-debit', { purpose: 'rebalance' }),
    { status: 'abstain', reason: 'gross-principal-cap' });
});

test('the CLI holds a published pending debit and rejects conflicting source absence before operator review', t => {
  const f = fixture(t);
  const p = f.principals;
  const plan = propose(f, 'its', 'pending-debit');
  const envelope = dispatch(f, plan, 'pending-grant');
  const pending = settlement(envelope, 'pending');
  f.host.recordSettlement(p.observer, plan.operation, 'forward', pending);
  f.now++;
  const absent = settlement(envelope, 'source-rejected');
  absent.observedAt = f.now;
  const conflict = cli(f, plan, absent);
  assert.equal(conflict.status, 1, conflict.stderr);
  assert.match(conflict.stderr, /Final source or terminal evidence/);
  const confirmed = cli(f, plan, pending);
  assert.equal(confirmed.status, 2, confirmed.stderr);
  assert.equal(JSON.parse(confirmed.stdout).status, 'held');
});

test('a final source rejection is not a debit or delivery, and its independent fees remain charged', t => {
  const f = fixture(t);
  const p = f.principals;
  const plan = propose(f, 'oft', 'quote-and-send');
  const envelope = dispatch(f, plan, 'grant-rejected');
  const rejected = settlement(envelope, 'source-rejected');
  const observationId = f.host.recordSettlement(p.observer, plan.operation, 'forward', rejected);
  f.now++;
  const contradiction = settlement(envelope);
  contradiction.observedAt = f.now;
  const conflict = cli(f, plan, contradiction);
  assert.equal(conflict.status, 1, conflict.stderr);
  assert.match(conflict.stderr, /Final source or terminal evidence/);
  const matching = cli(f, plan, rejected);
  assert.equal(matching.status, 0, matching.stderr);
  assert.equal(JSON.parse(matching.stdout).status, 'not-applied');
  const report = f.host.reconcile(p.operator, plan.operation, 'forward', observationId);
  assert.equal(cli(f, plan, contradiction).status, 1);
  assert.equal(report.status, 'not-applied');
  assert.equal(report.spendableCredit, '0');
  assert.equal(report.sourceDebit, '0');
  assert.equal(report.fees.find(fee => fee.kind === 'stellar-execution').amount, '1000000');
  f.now += DAY + 1;
  assert.throws(() => propose(f, 'oft', 'quote-and-send', { direction: 'reverse' }), /Only a reconciled original credit/);
  assert.throws(() => f.host.dispatch(p.operator, plan.planId, 'grant-rejected'), /not dispatchable/);
});
