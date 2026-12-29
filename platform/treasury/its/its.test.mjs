import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ARTIFACT, EXERCISE, PROJECT, openTreasury, treasuryRoles } from '@bagle/treasury';

const DAY = 86_400_000;
const CLI = fileURLToPath(new URL('../reconcile.mjs', import.meta.url));
const UNIT = '10000000';
const FLOOR = '20000000';
const FUNDED = '30000000';
const OBLIGATION = 'its-reserve-shortfall';
// Same-ticker entries from axelar-contract-deployments aabb4cec92b6a6af9acc2908191f99dfd6930c97, not the offline policy.
const STELLAR_AXE = '0x1600ee6a7b3810f8a277226b0f3a54cc9f92eb2e0456fc64578a78762ab7f838';
const SEPOLIA_AXE = '0x7ad51200f49ebfc24aeaf79490ed545f1d803e1cf4ba8fb09db88640b9781cb0';

const stellar = { network: 'stellar', epoch: 'fixture-stellar-1', account: 'fixture-its-sponsor',
  asset: 'fixture-stellar-its-token', unit: UNIT };
const sepolia = { network: 'sepolia', epoch: 'fixture-sepolia-1', account: 'fixture-its-treasury',
  asset: 'fixture-sepolia-its-token', unit: UNIT };
const forward = { version: 'ITS', sourceChain: 'fixture-stellar', targetChain: 'fixture-sepolia',
  sourceId: 'fixture-its-id', targetId: 'fixture-its-id', sourceManager: 'fixture-stellar-its-manager',
  targetManager: 'fixture-sepolia-its-manager', managerMode: 'burn-mint', recipientEncoding: 'evm20',
  express: false, tokenFee: '0' };
const reverse = { ...forward, sourceChain: forward.targetChain, targetChain: forward.sourceChain,
  sourceManager: forward.targetManager, targetManager: forward.sourceManager, recipientEncoding: 'stellar-strkey' };
const feePurse = network => `fixture-its-${network}-fee-purse`;

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'bagle-its-preflight-'));
  const path = join(dir, 'treasury.db');
  const principals = Object.fromEntries(treasuryRoles.map(role => [role, Object.freeze({})]));
  const f = { p: principals, now: 1_000_000 };
  f.reopen = () => {
    f.host?.close();
    f.host = openTreasury({ path, principals, clock: () => f.now });
  };
  t.after(() => {
    f.host?.close();
    rmSync(dir, { recursive: true, force: true });
  });
  f.reopen();
  f.cli = (operation, direction, evidence, status) => {
    const input = join(dir, 'observed.json');
    writeFileSync(input, JSON.stringify(evidence));
    const result = spawnSync(process.execPath, [CLI, path, operation, direction, input], { encoding: 'utf8' });
    assert.ifError(result.error);
    assert.equal(result.status, status, result.stderr);
    if (status === 1) return result.stderr;
    const { synthetic, ...report } = JSON.parse(result.stdout);
    assert.equal(synthetic, true);
    return report;
  };
  return f;
}

function snapshot(f, direction = 'forward', patch = {}) {
  const [source, target, route] = direction === 'forward' ? [stellar, sepolia, forward] : [sepolia, stellar, reverse];
  const fees = { [`${source.network}-relay`]: source === stellar ? '800000' : '800000000000000',
    'stellar-execution': '900000', 'sepolia-execution': '900000000000000' };
  return { project: PROJECT, obligation: OBLIGATION, lane: 'its', direction,
    purpose: direction === 'forward' ? 'reserve' : 'return', at: f.now, dueAt: f.now + 900_000,
    source, target, route, sourceAvailable: FUNDED, targetAvailable: UNIT, uncovered: '0', ready: true, fees,
    feeBalances: { [feePurse('stellar')]: '2000000', [feePurse('sepolia')]: '2000000000000000' }, ...patch };
}

const request = (direction = 'forward', obligation = OBLIGATION) => ({ obligation, lane: 'its', direction });

function grant(f, { planId, source }, id) {
  f.host.grant(f.p.owner, { id, project: PROJECT, exercise: EXERCISE, artifact: ARTIFACT, planId,
    issuedAt: f.now, expiresAt: f.now + 60_000, fixtureEndsAt: f.now + 900_000 });
  for (const role of ['its:sponsor', 'its:recipient', `${source.network}:asset-signer`,
    'stellar:fee-signer', 'sepolia:fee-signer']) f.host.consent(f.p[role], id, planId);
}

function observed(f, { dispatch, sourceTx, message, destinationTx }, operation, direction, state) {
  const [source, target, route] = direction === 'forward' ? [stellar, sepolia, forward] : [sepolia, stellar, reverse];
  const delivered = state === 'delivered';
  const attempted = state !== 'pending';
  const receipt = ({ network, account, asset, epoch }, transaction, before, after, spendable) =>
    ({ network, account, asset, epoch, operation, transaction, message, final: true, before, after, spendable });
  const fee = ({ network, epoch }, transaction, amount) =>
    ({ network, epoch, payer: feePurse(network), transaction, amount, dispatch, final: true });
  // Only join coordinates come from dispatch. Balances and actual charges are separately specified fixture inputs.
  return { dispatch, observedAt: f.now, source: receipt(source, sourceTx, FUNDED, FLOOR, true),
    packet: { id: message, state, sourceTransaction: sourceTx, destinationTransaction: attempted ? destinationTx : null,
      route, raw: null, consumed: delivered, attested: null },
    destination: attempted ? receipt(target, destinationTx, UNIT, delivered ? FLOOR : UNIT, delivered) : null,
    fees: { [`${source.network}-relay`]: fee(source, sourceTx, source === stellar ? '700000' : '700000000000000'),
      [`${source.network}-execution`]: fee(source, sourceTx, source === stellar ? '500000' : '500000000000000'),
      [`${target.network}-execution`]: fee(target, destinationTx, attempted ?
        (target === stellar ? '600000' : '600000000000000') : '0') } };
}

function apply(f, operation, direction, evidence) {
  const observation = f.host.recordSettlement(f.p.observer, operation, direction, evidence);
  const report = f.host.audit(f.p.auditor, operation, direction, observation);
  assert.deepEqual(f.host.reconcile(f.p.operator, operation, direction, observation), report);
  return report;
}

function dispatch(f, plan, id) {
  grant(f, plan, id);
  assert.equal(f.host.reserve(f.p.operator, plan.planId, id).operation, plan.operation);
  return f.host.dispatch(f.p.operator, plan.planId, id);
}

test('ITS preflight refuses wrong chain, same-ticker AXE IDs, manager or reset and abstains outside the one-unit lane', t => {
  const f = fixture(t);
  const input = snapshot(f);
  for (const patch of [
    { route: { ...forward, targetChain: 'Ethereum' } },
    { route: { ...forward, targetId: 'other-fixture-id' } },
    { route: { ...forward, sourceId: STELLAR_AXE, targetId: SEPOLIA_AXE } },
    { route: { ...forward, sourceManager: 'other-source-manager' } },
    { route: { ...forward, targetManager: 'other-target-manager' } },
    { route: { ...forward, managerMode: 'lock-unlock' } },
    { source: { ...stellar, epoch: 'fixture-stellar-2' } },
    { target: { ...sepolia, epoch: 'fixture-sepolia-2' } },
  ]) assert.throws(() => f.host.observe(f.p.observer, { ...input, ...patch }), /not approved/);
  assert.throws(() => f.host.propose(f.p.proposer, request()), /No independent evidence/);
  assert.throws(() => f.host.observe(f.p.observer, { ...input,
    fees: { ...input.fees, 'stellar-relay': '1000001' } }), /Per-action fee cap/);

  for (const [patch, reason] of [
    [{ targetAvailable: FLOOR }, 'reserve-covered'],
    [{ targetAvailable: '0' }, 'not-an-exact-one-unit-shortfall'],
    [{ targetAvailable: '9999999' }, 'not-an-exact-one-unit-shortfall'],
    [{ fees: { ...input.fees, 'stellar-relay': '0' } }, 'missing-execution-fees'],
  ]) {
    f.now++;
    const operation = f.host.observe(f.p.observer, snapshot(f, 'forward', patch));
    assert.deepEqual(f.host.propose(f.p.proposer, request()), { status: 'abstain', reason });
    assert.deepEqual(f.host.status(f.p.auditor, operation).legs, []);
  }

  f.now++;
  const operation = f.host.observe(f.p.observer, snapshot(f));
  const plan = f.host.propose(f.p.proposer, request());
  grant(f, plan, 'its-before-reset');
  f.host.reserve(f.p.operator, plan.planId, 'its-before-reset');
  f.now++;
  assert.throws(() => f.host.observe(f.p.observer, snapshot(f, 'forward', {
    source: { ...stellar, epoch: 'fixture-stellar-2' },
  })), /not approved/);
  // Report the approved lane unavailable, rather than substituting the new epoch into its policy.
  f.host.observe(f.p.observer, snapshot(f, 'forward', { ready: false }));
  f.reopen();
  assert.throws(() => f.host.dispatch(f.p.operator, plan.planId, 'its-before-reset'), /no longer matches/);
  assert.match(f.cli(operation, 'forward', {}, 1), /No durable synthetic dispatch/);
});

test('ITS reconciles the original debit after restart, then requires fresh surplus and authority for a bounded return', t => {
  const f = fixture(t);
  const operation = f.host.observe(f.p.observer, snapshot(f));
  const plan = f.host.propose(f.p.proposer, request());
  assert.deepEqual([plan.operation, plan.lane, plan.canonical, plan.debit, plan.credit], [operation, 'its', UNIT, UNIT, UNIT]);
  const envelope = dispatch(f, plan, 'its-initial');
  f.reopen();
  f.now += 60_001;
  assert.deepEqual(f.host.propose(f.p.proposer, request()),
    { status: 'abstain', reason: 'prior-delivery-unresolved', operation });
  assert.throws(() => f.host.dispatch(f.p.operator, plan.planId, 'its-initial'), /not dispatchable/);
  assert.throws(() => f.host.observe(f.p.observer, snapshot(f, 'reverse')), /Only a reconciled original credit/);

  const pending = observed(f, envelope, operation, 'forward', 'pending');
  assert.equal(f.cli(operation, 'forward', pending, 2).spendableCredit, '0');
  assert.equal(apply(f, operation, 'forward', pending).status, 'held');
  f.reopen();
  f.now++;
  const delivery = observed(f, envelope, operation, 'forward', 'delivered');
  for (const [patch, reason] of [
    [{ packet: { ...delivery.packet, id: 'unrelated-command' } }, /coordinates/],
    [{ destination: { ...delivery.destination, after: '20000001' } }, /No exact, spendable credit/],
    [{ destination: { ...delivery.destination, spendable: false } }, /No exact, spendable credit/],
    [{ destination: { ...delivery.destination, account: 'other-recipient' } }, /receipt does not match/],
    [{ destination: { ...delivery.destination, epoch: 'fixture-sepolia-2' } }, /receipt does not match/],
  ]) {
    const invalid = { ...delivery, ...patch };
    assert.match(f.cli(operation, 'forward', invalid, 1), reason);
    assert.throws(() => f.host.recordSettlement(f.p.observer, operation, 'forward', invalid), reason);
  }
  assert.deepEqual(f.host.status(f.p.auditor, operation).legs, [{ leg: 'forward', status: 'held' }]);
  const audit = f.cli(operation, 'forward', delivery, 0);
  assert.deepEqual([audit.operation, audit.status, audit.sourceDebit, audit.spendableCredit], [operation, 'credited', UNIT, UNIT]);
  assert.deepEqual(audit.fees.map(({ kind, amount }) => [kind, amount]), [
    ['stellar-relay', '700000'], ['stellar-execution', '500000'], ['sepolia-execution', '600000000000000'],
  ]);
  assert.deepEqual(apply(f, operation, 'forward', delivery), audit);
  f.reopen();
  assert.deepEqual(apply(f, operation, 'forward', delivery), audit);
  assert.deepEqual(f.host.propose(f.p.proposer, request()),
    { status: 'abstain', reason: 'obligation-already-used', operation });

  // Separate return need: Stellar spent one unit, and Sepolia gained one independently funded unit.
  f.now = envelope.at + DAY - 60_001;
  f.host.observe(f.p.observer, snapshot(f, 'reverse', { sourceAvailable: FLOOR }));
  assert.deepEqual(f.host.propose(f.p.proposer, request('reverse')), { status: 'abstain', reason: 'source-floor-after-fees' });
  f.now++;
  f.host.observe(f.p.observer, snapshot(f, 'reverse'));
  assert.deepEqual(f.host.propose(f.p.proposer, request('reverse')), { status: 'abstain', reason: 'rolling-debit-limit' });
  f.now = envelope.at + DAY + 60_000;
  f.host.observe(f.p.observer, snapshot(f, 'reverse'));
  const returnPlan = f.host.propose(f.p.proposer, request('reverse'));
  assert.deepEqual([returnPlan.operation, returnPlan.source.account, returnPlan.target.account], [operation, sepolia.account, stellar.account]);
  assert.throws(() => f.host.reserve(f.p.operator, returnPlan.planId, 'its-initial'), /Fresh exact grant/);
  assert.throws(() => grant(f, returnPlan, 'its-initial'), /Grant identity already used/);
  const returnEnvelope = dispatch(f, returnPlan, 'its-return');
  assert.notEqual(returnEnvelope.message, envelope.message);
  assert.match(f.cli(operation, 'reverse', delivery, 1), /Independent dispatch evidence/);
  const returned = observed(f, returnEnvelope, operation, 'reverse', 'delivered');
  assert.deepEqual(f.cli(operation, 'reverse', returned, 0), apply(f, operation, 'reverse', returned));
  assert.deepEqual(f.host.status(f.p.auditor, operation).legs,
    [{ leg: 'forward', status: 'credited' }, { leg: 'reverse', status: 'credited' }]);
});

test('ITS destination execution failure retains exposure and never passes as usable credit or permits resending', t => {
  const f = fixture(t);
  const operation = f.host.observe(f.p.observer, snapshot(f));
  const plan = f.host.propose(f.p.proposer, request());
  const envelope = dispatch(f, plan, 'its-failed');
  f.now++;
  const failed = observed(f, envelope, operation, 'forward', 'destination-failed');
  const held = f.cli(operation, 'forward', failed, 2);
  assert.deepEqual([held.reason, held.sourceDebit, held.spendableCredit], ['destination-failed', UNIT, '0']);
  assert.deepEqual(apply(f, operation, 'forward', failed), held);

  f.reopen();
  f.now += DAY;
  const other = f.host.observe(f.p.observer, snapshot(f, 'forward', { obligation: 'unrelated-shortfall' }));
  assert.deepEqual(f.host.propose(f.p.proposer, request('forward', 'unrelated-shortfall')),
    { status: 'abstain', reason: 'prior-delivery-unresolved', operation: other });
  assert.throws(() => f.host.propose(f.p.proposer, { ...request(), lane: 'oft' }), /No independent evidence/);
  assert.throws(() => f.host.dispatch(f.p.operator, plan.planId, 'its-failed'), /not dispatchable/);
  assert.throws(() => f.host.observe(f.p.observer, snapshot(f, 'reverse')), /Only a reconciled original credit/);
  const fabricatedCredit = observed(f, envelope, operation, 'forward', 'delivered');
  assert.match(f.cli(operation, 'forward', fabricatedCredit, 1), /terminal evidence/);
  assert.deepEqual(f.host.status(f.p.auditor, operation).legs, [{ leg: 'forward', status: 'held' }]);
});
