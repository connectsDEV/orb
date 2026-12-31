import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ARTIFACT, EXERCISE, PROJECT, openTreasury, routes, treasuryRoles } from '@bagle/treasury';
import { observeCctpReserve } from '@bagle/treasury/cctp';

const CLI = fileURLToPath(new URL('../reconcile.mjs', import.meta.url));
const REQUEST = { obligation: 'cctp-shortfall', lane: 'cctp', direction: 'forward' };
const BENEFICIARY = `G${'T'.repeat(55)}`;
const FORWARDER = 'f1'.repeat(32);
const BURN_TOKEN = `${'00'.repeat(12)}${'a2'.repeat(20)}`;
const hookFor = account => `0x${'00'.repeat(28)}00000038${Buffer.from(account).toString('hex')}`;
const HOOK = hookFor(BENEFICIARY);
const BURN = { method: 'depositForBurnWithHook', destinationDomain: 27, amount: '1000000',
  mintRecipient: `0x${FORWARDER}`, destinationCaller: `0x${FORWARDER}`, burnToken: `0x${BURN_TOKEN.slice(24)}`,
  minFinalityThreshold: 2000, maxFee: '0', hookData: HOOK };

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'bagle-cctp-'));
  const path = join(dir, 'treasury.db');
  const input = join(dir, 'settlement.json');
  const principals = Object.fromEntries(treasuryRoles.map(role => [role, Object.freeze({})]));
  const f = { principals, now: 1_000_000 };
  const open = () => openTreasury({ path, principals, clock: () => f.now });
  f.host = open();
  f.restart = () => { f.host.close(); f.host = open(); };
  f.verify = (operation, evidence) => {
    writeFileSync(input, JSON.stringify(evidence));
    const result = spawnSync(process.execPath, [CLI, path, operation, 'forward', input], { encoding: 'utf8' });
    assert.ifError(result.error);
    return result;
  };
  t.after(() => {
    f.host.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return f;
}

function snapshot(f, changes = {}) {
  const lane = routes.cctp;
  return { project: PROJECT, ...REQUEST, purpose: 'reserve', at: f.now, dueAt: f.now + 900_000,
    source: lane.source, target: lane.target, route: lane.forward, ready: true, sourceAvailable: '3030000',
    targetAvailable: '10000000', uncovered: '0',
    fees: { 'arc-approval': '5000000000000000', 'arc-execution': '9000000000000000', 'stellar-execution': '1000000' },
    feeBalances: { 'fixture-cctp-stellar-fee-purse': '1000000' }, ...changes };
}

function readings(current) {
  const { at } = current;
  return { snapshot: current, burn: BURN,
    quote: { at, sourceDomain: 26, destinationDomain: 27,
      rows: [{ finalityThreshold: 2000, minimumFee: 0 }, { finalityThreshold: 1000, minimumFee: 1 }] },
    destination: { at, epoch: 'fixture-stellar-1', account: { id: BENEFICIARY, account_id: BENEFICIARY,
      balances: [{ asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: 'fixture-stellar-native-usdc',
        balance: current.targetAvailable === '20000000' ? '2.5000000' : '1.5000000', is_authorized: true,
        limit: '2.7500000', selling_liabilities: '0.5000000', buying_liabilities: '0.2500000' }] } } };
}

const line = evidence => evidence.destination.account.balances[0];

function review(f, current = snapshot(f), burn = BURN, standardFee = 0) {
  const evidence = readings(current);
  evidence.quote.rows[0].minimumFee = standardFee;
  return observeCctpReserve(f.host, f.principals.observer, { ...evidence, burn });
}

function grant(f, plan, id) {
  const { host, principals: p, now } = f;
  host.grant(p.owner, { id, project: PROJECT, exercise: EXERCISE, artifact: ARTIFACT, planId: plan.planId,
    issuedAt: now, expiresAt: now + 60_000, fixtureEndsAt: now + 900_000 });
  for (const role of ['cctp:sponsor', 'cctp:recipient', 'arc:asset-signer', 'arc:fee-signer', 'stellar:fee-signer']) {
    host.consent(p[role], id, plan.planId);
  }
}

function wire(nonce) {
  const raw = Buffer.alloc(464);
  raw.writeUInt32BE(1, 0);
  raw.writeUInt32BE(26, 4);
  raw.writeUInt32BE(27, 8);
  raw.write(nonce, 12, 'hex');
  raw.fill(0xf3, 44, 76);
  raw.fill(0xf2, 76, 108);
  raw.fill(0xf1, 108, 140);
  raw.writeUInt32BE(2000, 140);
  raw.writeUInt32BE(2000, 144);
  raw.writeUInt32BE(1, 148);
  raw.write(BURN_TOKEN, 152, 'hex');
  raw.fill(0xf1, 184, 216);
  raw.writeUInt32BE(1_000_000, 244);
  raw.fill(0xa1, 260, 280);
  raw.write(HOOK.slice(2), 376, 'hex');
  return raw.toString('hex');
}

function settlement(f, envelope, delivered) {
  const { plan, dispatch, sourceTx, destinationTx, message } = envelope;
  const receipt = (endpoint, transaction, before, after) => ({ account: endpoint.account, asset: endpoint.asset,
    network: endpoint.network, epoch: endpoint.epoch, operation: plan.operation, transaction, message, before, after,
    final: true, spendable: true });
  const fee = (epoch, network, payer, transaction, amount) =>
    ({ epoch, network, payer, transaction, amount, dispatch, final: true });
  const approvalTx = createHash('sha256').update(JSON.stringify([dispatch, 'arc-approval'])).digest('hex');
  return { dispatch, observedAt: f.now,
    source: receipt(plan.source, sourceTx, '3030000000000000000', '2016000000000000000'),
    packet: { id: message, state: delivered ? 'delivered' : 'pending', sourceTransaction: sourceTx,
      destinationTransaction: delivered ? destinationTx : null, route: plan.route, raw: wire(message),
      consumed: delivered, attested: delivered, decoded: { mintRecipient: null, destinationCaller: null, hookData: null } },
    destination: delivered ? receipt(plan.target, destinationTx, '10000000', '20000000') : null,
    fees: {
      'arc-approval': fee(plan.source.epoch, 'arc', plan.source.account, approvalTx, '5000000000000000'),
      'arc-execution': fee(plan.source.epoch, 'arc', plan.source.account, sourceTx, '9000000000000000'),
      'stellar-execution': fee(plan.target.epoch, 'stellar', 'fixture-cctp-stellar-fee-purse', destinationTx,
        delivered ? '1000000' : '0'),
    } };
}

test('CCTP preflight refuses incorrect burn intent before a treasury proposal exists', t => {
  const f = fixture(t);
  for (const [change, refusal] of [
    [{ destinationDomain: 26 }, /domain/],
    [{ mintRecipient: `0x${'00'.repeat(32)}` }, /mintRecipient/],
    [{ destinationCaller: `0x${'00'.repeat(32)}` }, /destinationCaller/],
    [{ hookData: `${HOOK.slice(0, -2)}41` }, /recipient hook/],
    [{ hookData: `${HOOK}00` }, /recipient hook/],
    [{ hookData: hookFor('CA66Q2WFBND6V4UEB7RD4SAXSVIWMD6RA4X3U32ELVFGXV5PJK4T4VSZ') }, /recipient hook/],
    [{ hookData: hookFor('CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA') }, /recipient hook/],
    [{ value: '1' }, /Exact CCTP burn arguments/],
    [{ maxFee: '1' }, /protocol fee/],
    [{ minFinalityThreshold: 1000 }, /Standard finality/],
    [{ burnToken: `0x${'b2'.repeat(20)}` }, /burn token/],
    [{ amount: '999999' }, /burn amount/],
  ]) assert.throws(() => review(f, snapshot(f), { ...BURN, ...change }), refusal);
  assert.throws(() => review(f, snapshot(f), BURN, 0.01), /protocol fee/);
  assert.throws(() => review(f, snapshot(f, { targetAvailable: '9999999' })), /not representable/);
  const overCap = snapshot(f);
  overCap.fees['arc-execution'] = '10000000000000001';
  assert.throws(() => review(f, overCap), /Per-action fee cap/);
  assert.throws(() => f.host.propose(f.principals.proposer, REQUEST), /No independent evidence/);

  f.now++;
  review(f, snapshot(f, { targetAvailable: '20000000' }));
  assert.deepEqual(f.host.propose(f.principals.proposer, REQUEST), { status: 'abstain', reason: 'reserve-covered' });
});

test('CCTP requires matching fee and recipient evidence at the reserve cut', t => {
  const f = fixture(t);
  for (const [alter, refusal] of [
    [e => e.quote.at--, /fee observation/],
    [e => e.quote.sourceDomain++, /fee observation/],
    [e => e.quote.rows.shift(), /Standard protocol fee missing/],
    [e => e.quote.rows.push(e.quote.rows[0]), /unambiguous/],
    [e => { e.quote.rows[0].forwardFee = { low: 1 }; }, /unambiguous/],
    [e => e.destination.at--, /account observation/],
    [e => { e.destination.epoch = 'other'; }, /account observation/],
    [e => { e.destination.account.account_id = 'other'; }, /account observation/],
    [e => e.destination.account.balances.push(line(e)), /one authorized/],
    [e => { line(e).asset_issuer = 'other'; }, /one authorized/],
    [e => { line(e).is_authorized = false; }, /one authorized/],
    [e => { line(e).balance = '1.50000000'; }, /seven-decimal/],
    [e => { line(e).limit = '922337203685.4775808'; }, /Stellar range/],
    [e => { line(e).selling_liabilities = '0.4999999'; }, /spendable reserve/],
    [e => { line(e).buying_liabilities = '0.2500001'; }, /trustline capacity/],
  ]) {
    const evidence = readings(snapshot(f));
    alter(evidence);
    assert.throws(() => observeCctpReserve(f.host, f.principals.observer, evidence), refusal);
  }
  assert.throws(() => f.host.propose(f.principals.proposer, REQUEST), /No independent evidence/);
});

test('CCTP refusal fences an earlier reservation across restart', async t => {
  for (const [name, refuse, reason] of [
    ['protocol fee', (f, current) => review(f, current, BURN, 1), /protocol fee/],
    ['trustline capacity', (f, current) => {
      const evidence = readings(current);
      line(evidence).limit = '2.7499999';
      observeCctpReserve(f.host, f.principals.observer, evidence);
    }, /trustline capacity/],
    ['forwarding hook', (f, current) => review(f, current, { ...BURN, hookData: `${HOOK}00` }), /recipient hook/],
    ['decimal remainder', (f, current) => review(f, { ...current, targetAvailable: '9999999' }), /not representable/],
    ['native fee', (f, current) => review(f, { ...current, fees: { ...current.fees,
      'arc-execution': '10000000000000001' } }), /Per-action fee cap/],
  ]) await t.test(name, sub => {
    const f = fixture(sub);
    const p = f.principals;
    const operation = review(f);
    const plan = f.host.propose(p.proposer, REQUEST);
    grant(f, plan, 'initial');
    f.host.reserve(p.operator, plan.planId, 'initial');

    f.now++;
    assert.throws(() => refuse(f, snapshot(f, { dueAt: plan.dueAt })), reason);
    f.restart();
    assert.throws(() => f.host.dispatch(p.operator, plan.planId, 'initial'), /no longer matches fresh treasury evidence/);
    assert.match(f.verify(operation, {}).stderr, /No durable synthetic dispatch/);
  });
});

test('different viable trustline readings at one cut fence the whole lane across restart', async t => {
  for (const obligation of [REQUEST.obligation, 'second-reserve']) await t.test(obligation, sub => {
    const f = fixture(sub);
    const p = f.principals;
    const original = snapshot(f);
    review(f, original);
    const plan = f.host.propose(p.proposer, REQUEST);
    grant(f, plan, 'initial');
    f.host.reserve(p.operator, plan.planId, 'initial');
    const other = readings({ ...original, obligation });
    line(other).limit = '3.0000000';
    observeCctpReserve(f.host, p.observer, other);
    review(f, original);
    f.restart();
    assert.throws(() => f.host.dispatch(p.operator, plan.planId, 'initial'), /no longer matches fresh treasury evidence/);
    review(f, { ...original, at: ++f.now });
    assert.equal(f.host.dispatch(p.operator, plan.planId, 'initial').synthetic, true);
  });
});

test('a delayed observation cannot fence a newer approved reservation', t => {
  const f = fixture(t);
  const p = f.principals;
  const older = snapshot(f);
  f.now++;
  review(f);
  const plan = f.host.propose(p.proposer, REQUEST);
  grant(f, plan, 'initial');
  f.host.reserve(p.operator, plan.planId, 'initial');
  assert.throws(() => review(f, older), /must advance/);
  f.restart();
  assert.equal(f.host.dispatch(p.operator, plan.planId, 'initial').synthetic, true);
});

test('CCTP restart holds the original burn until usable credit and refuses attestation replay', t => {
  const f = fixture(t);
  const p = f.principals;
  const operation = review(f);
  const plan = f.host.propose(p.proposer, REQUEST);
  assert.equal(plan.operation, operation);
  assert.deepEqual([plan.canonical, plan.debit, plan.credit], ['1000000', '1000000', '10000000']);
  grant(f, plan, 'initial');
  grant(f, plan, 'other-grant');
  f.host.reserve(p.operator, plan.planId, 'initial');
  f.restart();
  assert.throws(() => f.host.dispatch(p.operator, plan.planId, 'other-grant'), /not dispatchable/);
  const envelope = f.host.dispatch(p.operator, plan.planId, 'initial');
  f.restart();
  assert.throws(() => f.host.dispatch(p.operator, plan.planId, 'initial'), /not dispatchable/);
  assert.deepEqual(f.host.status(p.auditor, operation).legs, [{ leg: 'forward', status: 'unknown' }]);
  assert.deepEqual(f.host.propose(p.proposer, REQUEST), { status: 'abstain', reason: 'prior-delivery-unresolved', operation });
  assert.throws(() => f.host.reserve(p.operator, plan.planId, 'other-grant'), /prior reservation or delivery/);
  const lane = routes.cctp;
  const reverse = snapshot(f, { direction: 'reverse', purpose: 'return', source: lane.target, target: lane.source,
    route: lane.reverse, sourceAvailable: '30000000', targetAvailable: '1000000',
    fees: { 'stellar-approval': '1000000', 'stellar-execution': '1000000', 'arc-execution': '9000000000000000' },
    feeBalances: { 'fixture-cctp-stellar-fee-purse': '2000000', 'fixture-cctp-arc-fee-purse': '9000000000000000' } });
  assert.throws(() => f.host.observe(p.observer, reverse), /Only a reconciled original credit/);
  const pending = settlement(f, envelope, false);
  assert.equal(f.verify(operation, pending).status, 2);
  const pendingId = f.host.recordSettlement(p.observer, operation, 'forward', pending);
  assert.equal(f.host.reconcile(p.operator, operation, 'forward', pendingId).spendableCredit, '0');
  f.restart();
  assert.deepEqual(f.host.propose(p.proposer, REQUEST), { status: 'abstain', reason: 'prior-delivery-unresolved', operation });
  f.now++;
  const delivered = settlement(f, envelope, true);
  const wrongDomain = structuredClone(delivered);
  wrongDomain.packet.raw = `${delivered.packet.raw.slice(0, 16)}0000001a${delivered.packet.raw.slice(24)}`;
  assert.match(f.verify(operation, wrongDomain).stderr, /CCTP wire/);
  const intermediateOnly = structuredClone(delivered);
  intermediateOnly.destination.account = FORWARDER;
  assert.match(f.verify(operation, intermediateOnly).stderr, /receipt does not match/);
  const result = f.verify(operation, delivered);
  assert.equal(result.status, 0, result.stderr);
  const audited = JSON.parse(result.stdout);
  assert.deepEqual([audited.operation, audited.sourceDebit, audited.spendableCredit, audited.status],
    [operation, '1000000', '10000000', 'credited']);
  assert.deepEqual(Object.fromEntries(audited.fees.map(fee => [fee.kind, fee.amount])), {
    'arc-approval': '5000000000000000', 'arc-execution': '9000000000000000', 'stellar-execution': '1000000',
  });
  const deliveryId = f.host.recordSettlement(p.observer, operation, 'forward', delivered);
  const credited = f.host.reconcile(p.operator, operation, 'forward', deliveryId);
  f.restart();
  assert.deepEqual(f.host.reconcile(p.operator, operation, 'forward', deliveryId), credited);
  assert.throws(() => f.host.dispatch(p.operator, plan.planId, 'initial'), /not dispatchable/);
  assert.throws(() => f.host.reserve(p.operator, plan.planId, 'other-grant'), /Only one reservation/);
  assert.throws(() => f.host.recordSettlement(p.observer, operation, 'forward', { ...delivered, observedAt: ++f.now }),
    /terminal evidence/);
  const duplicate = structuredClone(delivered);
  duplicate.observedAt = f.now;
  duplicate.destination.after = '30000000';
  assert.match(f.verify(operation, duplicate).stderr, /No exact, spendable credit/);
  assert.deepEqual(f.host.status(p.auditor, operation).legs, [{ leg: 'forward', status: 'credited' }]);
});
