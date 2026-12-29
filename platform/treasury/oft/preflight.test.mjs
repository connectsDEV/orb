import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ARTIFACT, EXERCISE, PROJECT, openTreasury, routes, treasuryRoles } from '@bagle/treasury';
import { controlledOftPair, observeOftPreflight } from '@bagle/treasury/oft';

const DAY = 86_400_000;
const CLI = fileURLToPath(new URL('../reconcile.mjs', import.meta.url));
const OBLIGATION = 'oft-reserve-shortfall';
const LEDGERS = {
  stellar: { account: 'fixture-oft-sponsor', asset: 'fixture-stellar-oft-sac', epoch: 'fixture-stellar-1',
    one: '10000000', two: '20000000', three: '30000000' },
  sepolia: { account: 'fixture-oft-treasury', asset: 'fixture-sepolia-oft-erc20', epoch: 'fixture-sepolia-1',
    one: '1000000000000000000', two: '2000000000000000000', three: '3000000000000000000' },
};
const LIMITS = { stellar: '1000000', sepolia: '1000000000000000' };

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'bagle-oft-'));
  const path = join(dir, 'book.db');
  const roles = Object.fromEntries(treasuryRoles.map(role => [role, Object.freeze({})]));
  const f = { now: 1_000_000, dir, path, roles };
  f.reopen = () => {
    f.host?.close();
    f.host = openTreasury({ path, principals: roles, clock: () => f.now });
  };
  f.reopen();
  t.after(() => {
    f.host.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return f;
}

function observe(f, { direction = 'forward', covered = false, surplus = true, dueAt = f.now + 300_000,
  messagingFee, change = () => {} } = {}) {
  const { source, target } = direction === 'forward' ? routes.oft : { source: routes.oft.target, target: routes.oft.source };
  const amountLd = LEDGERS[source.network].one;
  const nativeFee = messagingFee ?? LIMITS[source.network];
  const recipient = direction === 'forward' ? `${'00'.repeat(12)}${'61'.repeat(20)}` : '60'.repeat(32);
  const evidence = { at: f.now, pair: structuredClone(controlledOftPair), canSend: true, quote: { amountLd,
    sentLd: amountLd, receivedLd: amountLd, minAmountLd: amountLd, tokenFeeLd: '0', zroFee: '0', nativeFee,
    recipient, compose: false } };
  change(evidence);
  return observeOftPreflight(f.host, f.roles.observer, { project: PROJECT, obligation: OBLIGATION, lane: 'oft', direction,
    purpose: direction === 'forward' ? 'reserve' : 'return', at: f.now, dueAt, source, target,
    route: routes.oft[direction], ready: true, sourceAvailable: LEDGERS[source.network][surplus ? 'three' : 'two'],
    targetAvailable: LEDGERS[target.network][covered ? 'two' : 'one'], uncovered: '0',
    fees: { [`${source.network}-messaging`]: nativeFee, [`${source.network}-execution`]: LIMITS[source.network],
      [`${target.network}-execution`]: LIMITS[target.network] },
    feeBalances: { 'fixture-oft-stellar-fee-purse': '4000000', 'fixture-oft-sepolia-fee-purse': '4000000000000000' } }, evidence);
}

function propose(f, direction = 'forward') {
  return f.host.propose(f.roles.proposer, { obligation: OBLIGATION, lane: 'oft', direction });
}

function approve(f, plan, id, overrides = {}) {
  const { host, roles, now } = f;
  host.grant(roles.owner, { id, project: PROJECT, exercise: EXERCISE, artifact: ARTIFACT, planId: plan.planId,
    issuedAt: now, expiresAt: now + 60_000, fixtureEndsAt: now + 300_000, ...overrides });
  const signer = plan.direction === 'forward' ? 'stellar:asset-signer' : 'sepolia:asset-signer';
  for (const role of ['oft:sponsor', 'oft:recipient', signer, 'stellar:fee-signer', 'sepolia:fee-signer']) {
    host.consent(roles[role], id, plan.planId);
  }
}

// The synthetic envelope supplies join coordinates only; balances, fees and outcomes are independent fixture values.
function receipts(envelope, operation, observedAt, direction, state) {
  const [source, target] = direction === 'forward' ? ['stellar', 'sepolia'] : ['sepolia', 'stellar'];
  const { dispatch, sourceTx, destinationTx, message } = envelope;
  const rejected = state === 'source-rejected';
  const delivered = state === 'delivered';
  const attempted = delivered || state === 'destination-failed';
  const packet = rejected ? null : message;
  const amount = (network, phase) => LEDGERS[network][phase];
  const asset = (network, transaction, before, after, spendable) => {
    const { account, asset, epoch } = LEDGERS[network];
    return { network, account, asset, epoch, operation, transaction, message: packet, final: true,
      before: amount(network, before), after: amount(network, after), spendable };
  };
  const fee = (network, transaction, amount) => ({ network, epoch: LEDGERS[network].epoch, transaction,
    payer: `fixture-oft-${network}-fee-purse`, dispatch, final: true, amount });
  const charged = { stellar: '400000', sepolia: '500000000000000' };
  return { dispatch, observedAt, source: asset(source, sourceTx, 'three', rejected ? 'three' : 'two', !rejected),
    destination: attempted ? asset(target, destinationTx, 'one', delivered ? 'two' : 'one', delivered) : null,
    packet: { id: packet, state, sourceTransaction: sourceTx, destinationTransaction: attempted ? destinationTx : null,
      route: routes.oft[direction], consumed: delivered, attested: null, raw: null },
    fees: { [`${source}-messaging`]: fee(source, sourceTx, rejected ? '0' : charged[source]),
      [`${source}-execution`]: fee(source, sourceTx, charged[source]),
      [`${target}-execution`]: fee(target, destinationTx, attempted ? charged[target] : '0') } };
}

function audit(f, plan, evidence, exitCode) {
  const input = join(f.dir, 'independent-observation.json');
  writeFileSync(input, JSON.stringify(evidence));
  const result = spawnSync(process.execPath, [CLI, f.path, plan.operation, plan.direction, input], { encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.status, exitCode, result.stderr);
  if (exitCode !== 1) return JSON.parse(result.stdout);
}

function apply(f, plan, evidence) {
  const id = f.host.recordSettlement(f.roles.observer, plan.operation, plan.direction, evidence);
  return f.host.reconcile(f.roles.operator, plan.operation, plan.direction, id);
}

for (const [name, reason, change] of [
  ['source-local dust with a rounded successful quote', 'oft-dust', e => { e.quote.amountLd = '10000001'; }],
  ['shared amount outside u64', 'oft-shared-overflow', e => { e.quote.amountLd = '184467440737095516160'; }],
  ['wrong shared decimals', 'oft-path-mismatch', e => { e.pair.sepolia.sharedDecimals = 7; }],
  ['different destination peer', 'oft-path-mismatch', e => { e.pair.stellar.peer = 'unapproved-peer'; }],
  ['missing reciprocal peer', 'oft-path-mismatch', e => { delete e.pair.sepolia.peer; }],
  ['wrong endpoint', 'oft-path-mismatch', e => { e.pair.stellar.eid = 30600; }],
  ['wrong receive library', 'oft-path-mismatch', e => { e.pair.sepolia.receive.library = 'default-library'; }],
  ['unapproved DVN', 'oft-path-mismatch', e => { e.pair.stellar.send.requiredDvns = ['deprecated-dvn']; }],
  ['changed receive verification threshold', 'oft-path-mismatch', e => { e.pair.sepolia.receive.optionalThreshold = 1; }],
  ['wrong executor', 'oft-path-mismatch', e => { e.pair.stellar.send.executor = 'another-executor'; }],
  ['changed execution gas', 'oft-path-mismatch', e => { e.pair.stellar.send.receiveGas = '100'; }],
  ['recipient bytes changed under the same quote amount', 'oft-recipient-mismatch', e => { e.quote.recipient = '00'.repeat(32); }],
  ['destination-local units substituted for source-local floor', 'oft-quote-mismatch',
    e => { e.quote.minAmountLd = '1000000000000000000'; }],
  ['changed token fee', 'oft-quote-mismatch', e => { e.quote.tokenFeeLd = '10'; }],
  ['ZRO fee', 'oft-quote-mismatch', e => { e.quote.zroFee = '1'; }],
  ['stale quote or configuration snapshot', 'unconfirmed-oft-observation', e => { e.at -= 1; }],
  ['successful quote with unavailable send', 'oft-send-unavailable', e => { e.canSend = false; }],
]) {
  test(`OFT preflight fences a previously reserved debit on ${name}`, t => {
    const f = fixture(t);
    assert.equal(observe(f).ready, true);
    const plan = propose(f);
    approve(f, plan, 'oft-initial');
    assert.throws(() => f.host.reserve(f.roles.proposer, plan.planId, 'oft-initial'), /role/);
    f.host.reserve(f.roles.operator, plan.planId, 'oft-initial');
    f.now += 1;
    assert.equal(observe(f, { change, dueAt: plan.dueAt }).reason, reason);
    f.reopen();
    assert.throws(() => f.host.dispatch(f.roles.operator, plan.planId, 'oft-initial'), /no longer matches/);
    f.host.cancel(f.roles.operator, plan.operation, 'forward');
    assert.deepEqual(f.host.status(f.roles.auditor, plan.operation).legs, [{ leg: 'forward', status: 'cancelled' }]);
  });
}

test('OFT invalidates a reserved quote across restart when both the new quote and snapshot exceed the messaging cap', t => {
  const f = fixture(t);
  observe(f);
  const plan = propose(f);
  approve(f, plan, 'oft-initial');
  f.host.reserve(f.roles.operator, plan.planId, 'oft-initial');
  f.now += 1;
  assert.throws(() => observe(f, { messagingFee: '1000001', dueAt: plan.dueAt }), /Per-action fee cap exceeded/);
  f.reopen();
  assert.throws(() => f.host.dispatch(f.roles.operator, plan.planId, 'oft-initial'), /no longer matches/);
});

test('OFT quote is not a source debit: a final source rejection reconciles only the charged execution fee', t => {
  const f = fixture(t);
  observe(f);
  const plan = propose(f);
  approve(f, plan, 'oft-initial');
  f.host.reserve(f.roles.operator, plan.planId, 'oft-initial');
  const envelope = f.host.dispatch(f.roles.operator, plan.planId, 'oft-initial');
  f.reopen();
  const evidence = receipts(envelope, plan.operation, f.now, 'forward', 'source-rejected');
  const checked = audit(f, plan, evidence, 0);
  assert.equal(checked.status, 'not-applied');
  assert.equal(checked.sourceDebit, '0');
  assert.equal(checked.spendableCredit, '0');
  assert.deepEqual(checked.fees.map(fee => fee.amount), ['0', '400000', '0']);
  assert.equal(apply(f, plan, evidence).status, 'not-applied');
});

test('OFT holds a final debit with no spendable recipient credit across restart, refusing replay and reverse', t => {
  const f = fixture(t);
  observe(f);
  const plan = propose(f);
  approve(f, plan, 'oft-initial');
  f.host.reserve(f.roles.operator, plan.planId, 'oft-initial');
  const envelope = f.host.dispatch(f.roles.operator, plan.planId, 'oft-initial');
  const failed = receipts(envelope, plan.operation, f.now, 'forward', 'destination-failed');
  const falseDelivery = structuredClone(failed);
  Object.assign(falseDelivery.packet, { state: 'delivered', consumed: true });
  audit(f, plan, falseDelivery, 1);
  assert.throws(() => f.host.recordSettlement(f.roles.observer, plan.operation, 'forward', falseDelivery), /No exact, spendable credit/);
  const report = audit(f, plan, failed, 2);
  assert.equal(report.reason, 'destination-failed');
  assert.equal(report.sourceDebit, '10000000');
  assert.equal(report.spendableCredit, '0');
  assert.equal(report.fees.find(fee => fee.network === 'sepolia').amount, '500000000000000');
  assert.equal(apply(f, plan, failed).status, 'held');
  f.now += DAY;
  f.reopen();
  assert.equal(propose(f).reason, 'prior-delivery-unresolved');
  assert.throws(() => f.host.dispatch(f.roles.operator, plan.planId, 'oft-initial'), /not dispatchable/);
  assert.throws(() => observe(f, { direction: 'reverse' }), /Only a reconciled original credit/);
});

test('OFT recovers evidence for the original GUID and returns only with fresh authority and independently observed surplus', t => {
  const f = fixture(t);
  const observed = observe(f, { covered: true });
  assert.deepEqual(propose(f), { status: 'abstain', reason: 'reserve-covered' });
  assert.deepEqual(f.host.status(f.roles.auditor, observed.operation).legs, []);
  f.now += 1;
  observe(f);
  const plan = propose(f);
  assert.deepEqual([plan.operation, plan.canonical, plan.debit, plan.credit],
    [observed.operation, '1000000', '10000000', '1000000000000000000']);
  assert.throws(() => approve(f, plan, 'substitute', { exercise: 'contributor-shares' }), /exact treasury exercise/);
  approve(f, plan, 'oft-initial');
  f.host.reserve(f.roles.operator, plan.planId, 'oft-initial');
  f.reopen();
  const envelope = f.host.dispatch(f.roles.operator, plan.planId, 'oft-initial');
  f.reopen();
  assert.equal(propose(f).reason, 'prior-delivery-unresolved');
  const pending = receipts(envelope, plan.operation, f.now, 'forward', 'pending');
  assert.equal(audit(f, plan, pending, 2).reason, 'pending');
  assert.equal(apply(f, plan, pending).status, 'held');
  f.now += 1;
  const credit = receipts(envelope, plan.operation, f.now, 'forward', 'delivered');
  const wrongGuid = structuredClone(credit);
  wrongGuid.packet.id = 'a'.repeat(64);
  audit(f, plan, wrongGuid, 1);
  const wrongRecipient = structuredClone(credit);
  wrongRecipient.destination.account = 'unapproved-recipient';
  audit(f, plan, wrongRecipient, 1);
  const excessCredit = structuredClone(credit);
  excessCredit.destination.after = '3000000000000000000';
  audit(f, plan, excessCredit, 1);
  const excessFee = structuredClone(credit);
  excessFee.fees['stellar-execution'].amount = '1000001';
  audit(f, plan, excessFee, 1);
  const checked = audit(f, plan, credit, 0);
  assert.deepEqual([checked.synthetic, checked.operation, checked.sourceDebit, checked.spendableCredit],
    [true, observed.operation, '10000000', '1000000000000000000']);
  assert.deepEqual(checked.fees.map(fee => fee.amount), ['400000', '400000', '500000000000000']);
  const published = f.host.recordSettlement(f.roles.observer, plan.operation, 'forward', credit);
  assert.equal(f.host.audit(f.roles.auditor, plan.operation, 'forward', published).status, 'credited');
  assert.throws(() => f.host.reconcile(f.roles.auditor, plan.operation, 'forward', published), /role/);
  assert.equal(f.host.status(f.roles.auditor, plan.operation).legs[0].status, 'held');
  f.host.reconcile(f.roles.operator, plan.operation, 'forward', published);
  f.reopen();
  assert.equal(propose(f).reason, 'obligation-already-used');
  assert.throws(() => f.host.dispatch(f.roles.operator, plan.planId, 'oft-initial'), /not dispatchable/);
  audit(f, plan, excessCredit, 1);
  assert.deepEqual(apply(f, plan, credit), f.host.audit(f.roles.auditor, plan.operation, 'forward', published));

  // The return has its own observed surplus and need; the original credit alone did not create a surplus.
  f.now = envelope.at + DAY - 60_000;
  observe(f, { direction: 'reverse' });
  assert.equal(propose(f, 'reverse').reason, 'rolling-debit-limit');
  f.now = envelope.at + DAY + 60_000;
  observe(f, { direction: 'reverse', surplus: false });
  assert.equal(propose(f, 'reverse').reason, 'source-floor-after-fees');
  f.now += 1;
  const dusty = observe(f, { direction: 'reverse', change: e => { e.quote.amountLd = '1000000000000000001'; } });
  assert.equal(dusty.reason, 'oft-dust');
  assert.equal(propose(f, 'reverse').reason, 'route-not-ready');
  f.now += 1;
  observe(f, { direction: 'reverse' });
  const reverse = propose(f, 'reverse');
  assert.equal(reverse.operation, plan.operation);
  assert.throws(() => f.host.reserve(f.roles.operator, reverse.planId, 'oft-initial'), /Fresh exact grant/);
  approve(f, reverse, 'oft-return');
  f.host.reserve(f.roles.operator, reverse.planId, 'oft-return');
  const returned = f.host.dispatch(f.roles.operator, reverse.planId, 'oft-return');
  assert.notEqual(returned.message, envelope.message);
  audit(f, reverse, credit, 1);
  const reverseCredit = receipts(returned, plan.operation, f.now, 'reverse', 'delivered');
  const reverseReport = audit(f, reverse, reverseCredit, 0);
  assert.deepEqual([reverseReport.operation, reverseReport.sourceDebit, reverseReport.spendableCredit],
    [plan.operation, '1000000000000000000', '10000000']);
  assert.equal(apply(f, reverse, reverseCredit).status, 'credited');
});
