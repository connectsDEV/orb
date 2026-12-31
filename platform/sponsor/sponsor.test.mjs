import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { captureStep, validateStage } from '../../tools/stellar/capture.mjs';
import { buildSynthetic } from '../../tools/stellar/fixtures/build-synthetic.mjs';
import { makeCaptureRpc } from '../../tools/stellar/fixtures/capture-rpc.mjs';
import { SCHEMA, SOURCE } from './accounting.mjs';
import { digest, openSponsorship } from '@bagle/sponsor';
import { offerSponsoredHandback } from '@bagle/sponsor/handoff';
import { reconcile } from '@bagle/sponsor/reconcile';
import { compareManaged, openManagedDispatch, MANAGED_DISPATCH_VERSION } from '@bagle/sponsor/managed';
import { fixtureRoom } from './room-fixture.mjs';

const provider = 'synthetic-model-fixture';
const complete = (index, outputTokens = '1', pricing = {}) => ({ status: 'measured', text: 'synthetic-private-output',
  requestId: `provider-request-${index}`, generationId: `provider-generation-${index}`,
  usage: { promptTokens: '7', outputTokens, cacheReadTokens: '2', cacheWriteTokens: '1' }, ...pricing });
const reported = { units: '239', decimalPlaces: 6 };
const estimated = { units: '400', decimalPlaces: 6 };
const deferred = () => Promise.withResolvers();
const reached = (gate, attempt, phase) => Promise.race([
  gate.promise,
  attempt.then(({ status }) => assert.fail(`Attempt ended during ${phase}: ${status}`)),
]);

async function setup(t, { settlement = 'separate', gateway, authorizeFixture = async intent => intent, wrapClient, openAdapter = openSponsorship,
  transformCaptures, durableRoom, operator = {}, servedModel = 'text-model', agentService = { quantity: '1', rate: '0.15' } } = {}) {
  const room = await fixtureRoom(t, { durable: durableRoom });
  let left = await room.seat('player-left', 'L');
  const right = await room.seat('player-right', 'R');
  const sponsor = {}, players = [{}, {}];
  const actors = new Map([[players[0], left], [players[1], right]]);
  const launch = mkdtempSync(join(tmpdir(), 'bagle-sponsor-fixture-'));
  const directory = process.platform === 'win32' ? join(parse(launch).root, `bagle-sponsor-fixture-${randomUUID()}`) : join(launch, 'operator');
  let adapter;
  t.after(async () => {
    try { await adapter?.close(operator); } finally {
      rmSync(directory, { recursive: true, force: true }); rmSync(launch, { recursive: true, force: true });
    }
  });
  async function fixture(run) {
    const { config, hashes, requestFor } = makeCaptureRpc({ settlement, run });
    const captures = Object.fromEntries(await Promise.all(Object.entries(hashes).map(async ([kind, hash]) =>
      [kind, await captureStep(requestFor(kind), config.pins, kind, hash)])));
    transformCaptures?.(captures, config);
    const { pins, routes, allowedSources, depositStroops } = config;
    const approval = { source: SOURCE, scope: room.scope, funding: { pins, routes, allowedSources, depositStroops },
      stages: Object.fromEntries(Object.entries(captures).map(([kind,capture]) => [kind, digest(capture)])), expiresAt: Date.now() + 120_000,
      activity: 'choose-beacon-like-intent', otari: { port: 1, provider, servedModel, model: `${provider}:${servedModel}`,
        maximumPromptTokens: 40, maximumOutputTokens: 3, framingTokens: 3, timeoutMs: 120_000 },
      catalog: { input: '0.000001', cacheRead: '0.0000005', cacheWrite: '0.000002', output: '0.000009', other: null },
      services: { agentService, bagleFee: { quantity: '1', rate: '0.01' },
        bundledCompute: null, conversion: null } };
    return { captures, approval, approvedDigest: digest(approval) };
  }
  let plan = await fixture();
  const calls = [];
  const hooks = { operator, sponsor, get roomHost() { return room.host; },
    verifyPlayer(actor, binding) {
      const seat = actors.get(actor);
      return !!seat && seat.memberId === binding.memberId && seat.seatId === binding.seatId && seat.generation === binding.generation;
    },
    seatClient(binding) {
      const player = binding.seatId === 'L' ? left.player : right.player;
      return wrapClient ? wrapClient(player) : player;
    },
    makeMessages({ publicState }) {
      assert.deepEqual(Object.keys(publicState), ['count']);
      return [{ role: 'user', content: 'synthetic-public-prompt' }];
    },
    choose() { return 'push'; },
    completeSynthetic(body, signal) {
      calls.push(body);
      return gateway ? gateway(calls.length, signal) : complete(calls.length);
    }, authorizeFixture,
  };
  const open = options => openAdapter({ directory, approval: plan.approval, approvedDigest: plan.approvedDigest, ...options }, hooks);
  adapter = open();
  function credit() { return adapter.credit(operator, plan.captures['deposit-a'], plan.captures['deposit-b']); }
  function observe(kind) { return adapter.observe(operator, kind, plan.captures[kind]); }
  function activate() {
    credit();
    assert.deepEqual(adapter.prepare(operator, 'release'), { kind: 'release', source: SOURCE });
    assert.equal(observe('release'), 'released');
    assert.deepEqual(adapter.prepare(operator, 'open'), { kind: 'open', source: SOURCE });
    assert.equal(observe('open'), 'active');
  }
  async function reserve(seat = 0) {
    const binding = await room.binding(seat === 0 ? left : right);
    const offer = adapter.offer(players[seat], binding);
    if (!offer) return null;
    assert.equal(adapter.consent(players[seat], { offerId: offer.offerId, consent: true }), true);
    return offer;
  }
  function useLeft(seat) {
    left = seat;
    players[0] = {};
    actors.set(players[0], left);
    return left;
  }
  return { room, left, right, operator, sponsor, players, calls, launch, open, credit, observe, activate, reserve, useLeft,
    get approval() { return plan.approval; },
    get captures() { return plan.captures; },
    async anotherAllocation(run) {
      await adapter.close(operator);
      adapter = null;
      plan = await fixture(run);
      adapter = open();
    },
    get adapter() { return adapter; },
    async replaceLeft() {
      await room.revoke(left);
      return useLeft(await room.seat('replacement-left', 'L'));
    },
    async restart() { await adapter.close(operator); adapter = open(); },
    run: (offer, seat = 0) => adapter.attempt(operator, players[seat], offer.offerId),
    read: (actor = operator) => adapter.read(actor), effects: (actor = operator) => adapter.readEffects(actor),
  };
}

function managedQuote(scope, allocationId, model, capUsd) {
  return { scope, allocationId, provider, model, capUsd, feeUsd: '0.01',
    meterCapsUsd: { input: '0.00004', cache_read: '0.000004', cache_write: '0.000005', output: '0.00019' } };
}

for (const delivery of ['lost', 'measured']) test(`managed ${delivery} reply retains the quote across adapters without retry`, async t => {
  const root = mkdtempSync(join(tmpdir(), 'managed-book-'));
  const actors = { owner: {}, creator: {}, operator: {}, payer: {}, recipient: {}, auditor: {} };
  const candidate = { revision: 'build-1', executableHash: 'aa'.repeat(32) };
  const parties = { payer: 'fixture:operator-balance', recipient: 'fixture:hosted-provider' };
  const costs = usdMicros => ({ assetStroops: '0', feeStroops: '0', usdMicros });
  const policy = { version: MANAGED_DISPATCH_VERSION, source: SOURCE, network: 'offline', exercise: 'managed-inference',
    ...candidate, ...parties, adapters: ['first', 'second'], ceilings: costs('20479') };
  let admissionDelay = 0;
  const open = adapterId => openManagedDispatch({ adapterId, path: join(root, 'book.sqlite'), policy,
    policyDigest: digest(policy) }, actors, () => {
    const now = Date.now();
    if (admissionDelay) t.mock.method(Date, 'now', () => now + admissionDelay);
    return now;
  });
  const first = open('first');
  let second = open('second');
  t.after(() => { first.close(); second.close(); rmSync(root, { recursive: true, force: true }); });
  function approve(book, action, overrides = {}) {
    const grant = { version: policy.version, policyDigest: digest(policy), grantId: randomUUID(), ownerDecision: 'fixture:owner',
      issuedAt: 1, expiresAt: Number.MAX_SAFE_INTEGER, ...candidate, parameterHash: digest(action), actions: [action], ...overrides };
    const grantDigest = book.approve(actors.owner, { grant, approvedDigest: digest(grant) });
    const request = { grantDigest, ...candidate, parameterHash: grant.parameterHash, action };
    for (const role of ['creator', 'payer', 'recipient']) book.consent(actors[role], request);
    return request;
  }
  let action, request, phaseAtGateway, alternate;
  const f = await setup(t, { operator: actors.operator, servedModel: 'vendor/model', agentService: null, openAdapter(config, hooks) {
    if (alternate) {
      const directory = `${config.directory}-alternate`;
      if (alternate === 'standalone') {
        t.after(() => rmSync(directory, { recursive: true, force: true }));
        return openSponsorship({ ...config, directory }, { ...hooks, completeSynthetic: () => complete(2) });
      }
      return first.openAllocation(actors.operator, request, { ...config, directory }, hooks);
    }
    if (request) return first.openAllocation(actors.operator, request, config, hooks);
    const { approval } = config;
    const quote = managedQuote(approval.scope, approval.funding.pins.releaseId, approval.otari.servedModel, '0.0102391');
    action = { ...parties, adapterId: 'first', quote, obligation: quote.allocationId,
      sponsorshipDigest: config.approvedDigest, costs: costs('10240') };
    assert.throws(() => approve(first, { ...action, costs: costs('10239') }), /invalid fixture grant/);
    assert.throws(() => approve(first, action, { executableHash: 'bb'.repeat(32) }), /invalid fixture grant/);
    request = approve(first, action);
    for (const swap of [{ payer: parties.recipient }, { recipient: parties.payer }, { quote: { ...quote, capUsd: '1' } }]) {
      assert.throws(() => first.reserve(actors.operator, { ...request, action: { ...action, ...swap } }), /reviewed/);
    }
    assert.equal(first.reserve(actors.operator, request).phase, 'reserved');
    const changed = { ...action, quote: { ...quote, capUsd: '1' } };
    assert.throws(() => first.openAllocation(actors.operator,
      { ...request, parameterHash: digest(changed), action: changed }, config, hooks), /reviewed candidate/);
    return first.openAllocation(actors.operator, request, config, hooks);
  }, gateway() {
    phaseAtGateway = second.read(actors.auditor, action.obligation).phase;
    if (delivery === 'lost') throw new Error('lost reply');
    return complete(1);
  } });
  f.activate();
  if (delivery === 'measured') {
    const delayed = await f.reserve();
    admissionDelay = 130_000;
    try {
      assert.deepEqual(await f.run(delayed), { status: 'late' });
    } finally {
      admissionDelay = 0;
      t.mock.restoreAll();
    }
    assert.deepEqual(f.read().attempts, []);
  }
  const otherSeat = await f.reserve(1);
  await f.run(await f.reserve());
  if (delivery === 'measured') {
    const before = f.read();
    assert.equal(before.attempts[0].status, 'measured');
    assert.deepEqual(await f.run(otherSeat, 1), { status: 'denied' });
    assert.deepEqual(f.read().attempts, before.attempts);
  }
  assert.equal(f.calls.length, 1);
  assert.equal(phaseAtGateway, 'unknown');
  const priorAttempts = f.read().attempts;
  await f.restart();
  assert.deepEqual(f.read().attempts, priorAttempts);
  assert.equal(await f.reserve(1), null);
  assert.equal(f.calls.length, 1);
  second.close();
  second = open('second');
  const held = second.read(actors.auditor, action.obligation);
  assert.equal(held.phase, 'unknown');
  assert.deepEqual(held.costs, costs('10240'));
  const retry = approve(second, { ...action, adapterId: 'second' });
  assert.throws(() => second.reserve(actors.operator, retry), /already claimed/);
  const other = 'cd'.repeat(16);
  const fresh = approve(second, { ...action, adapterId: 'second', obligation: other, quote: { ...action.quote, allocationId: other } });
  assert.throws(() => second.reserve(actors.operator, fresh), /aggregate/);
  assert.equal(second.read(actors.auditor, other), null);

  const { row, statement } = managedEvidence(f.read());
  const pin = { dispatchId: held.dispatchId, statementPin: digest(statement) };
  const evidence = { usage: [row], statement };
  assert.throws(() => f.adapter.attestStatement(actors.operator, pin), /Independent/);
  assert.throws(() => f.adapter.attestStatement(actors.auditor, { ...pin, dispatchId: '00'.repeat(32) }), /original unknown/);
  const attestation = f.adapter.attestStatement(actors.auditor, pin);
  const settle = cut => f.adapter.reconcileStatement(actors.operator, attestation, cut);
  assert.throws(() => f.adapter.reconcileStatement(actors.auditor, attestation, evidence), /Operator/);
  assert.throws(() => settle({ ...evidence, statement: { ...statement, rows: [] } }), /payer statement/);
  assert.throws(() => settle({ ...evidence, usage: [] }), /unresolved/);
  assert.deepEqual(second.read(actors.auditor, action.obligation), held);
  if (delivery === 'lost') {
    assert.throws(() => settle(evidence), /Invalid or duplicate Otari attempt/);
    const unrelated = { ...row, request_group_id: 'ef'.repeat(16) };
    const otherBill = { ...statement, rows: [{ receiptId: 'ab'.repeat(16), generationId: 'cd'.repeat(16),
      payer: 'operator-balance', usageRow: unrelated }] };
    const otherPin = f.adapter.attestStatement(actors.auditor, { ...pin, statementPin: digest(otherBill) });
    assert.throws(() => f.adapter.reconcileStatement(actors.operator, otherPin,
      { usage: [unrelated], statement: otherBill }), /unresolved/);
    // A genuine receipt in a separate store under identical terms cannot
    // resolve the missing receipt from the managed dispatch.
    alternate = 'standalone';
    await f.restart();
    f.activate();
    await f.run(await f.reserve());
    alternate = 'recovery';
    await f.restart();
    const replacement = managedEvidence(f.read());
    const substituted = f.adapter.attestStatement(actors.auditor,
      { dispatchId: held.dispatchId, statementPin: digest(replacement.statement) });
    assert.throws(() => f.adapter.reconcileStatement(actors.operator, substituted,
      { usage: [replacement.row], statement: replacement.statement }), /not the original dispatched attempt/);
    assert.throws(() => second.reserve(actors.operator, fresh), /aggregate/);
    assert.deepEqual(second.read(actors.auditor, action.obligation), held);
  } else {
    const settled = settle(evidence);
    assert.deepEqual(settled, { ...held, phase: 'confirmed', evidenceDigest: pin.statementPin, costs: costs('10239') });
    assert.throws(() => settle(evidence), /original unknown/);
    assert.throws(() => second.reserve(actors.operator, retry), /already claimed/);
    second.close();
    second = open('second');
    assert.deepEqual(second.read(actors.auditor, action.obligation), settled);
    assert.equal(second.reserve(actors.operator, fresh).phase, 'reserved');
  }
  assert.equal(f.calls.length, 1);
});

function managedEvidence(charges) {
  const [a] = charges.attempts;
  const row = { id: 'ab'.repeat(16), request_group_id: a.requestGroupId, attempt_count: 1, attempt_position: 1,
    provider, model: charges.servedModel, deployment_paid: true, source: 'gateway', status: 'success',
    billing_meters: { input: '4', cache_read: '2', cache_write: '1', output: '1' }, cost: '0.000239',
    pricing_breakdown: [['input', '4', '10', '0.00004'], ['cache_read', '2', '2', '0.000004'],
      ['cache_write', '1', '5', '0.000005'], ['output', '1', '190', '0.00019']]
      .map(([meter, units, rate_per_million, cost]) => ({ meter, units, rate_per_million, cost })) };
  const statement = { source: 'synthetic-operator-statement', currency: 'USD', allocationId: charges.allocationId,
    rows: [{ receiptId: a.receiptId, generationId: a.requestGenerationId, payer: 'operator-balance', usageRow: structuredClone(row) }] };
  return { row, statement };
}

test('managed evidence compares only separately billed hosted costs, never the token tariff or estimated gateway total', async t => {
  const f = await setup(t, { agentService: null, gateway: i => complete(i, '1', { gatewayCost: estimated, providerCost: reported }) });
  f.activate();
  await f.run(await f.reserve());
  const charges = f.read(), effects = f.effects();
  const { row, statement } = managedEvidence(charges);
  const quote = managedQuote(charges.scope, charges.allocationId, charges.servedModel, '0.010239');
  const compare = (entry = row, terms = quote, bill = statement) => compareManaged(
    { charges, effects, quote: terms, usage: [entry], statement: bill }, { quotePin: digest(terms), statementPin: digest(bill) });
  const result = compare();
  assert.equal(result.comparisonUsd, '0.010239');
  assert.equal(result.collectibleUsd, null);
  assert.equal(result.rows[0].tariffStroops, '12');
  assert.equal(result.rows[0].effect, 'unknown');
  assert.equal(compare(row, { ...quote, capUsd: '0.010238999999999999' }).reason, 'over-cap');
  const shifted = structuredClone(row);
  Object.assign(shifted.pricing_breakdown[0], { rate_per_million: '20', cost: '0.00008' });
  Object.assign(shifted.pricing_breakdown[3], { rate_per_million: '150', cost: '0.00015' });
  assert.equal(compare(shifted, quote, { ...statement, rows: [{ ...statement.rows[0], usageRow: shifted }] }).reason, 'over-meter-cap');
  assert.equal(compare({ ...row, deployment_paid: false }).reason, 'not-hosted');
  assert.equal(compare({ ...row, attempt_count: 2 }).reason, 'unsupported-group');
  assert.equal(compare({ ...row, status: 'pending' }).reason, 'late-or-unconfirmed');
  assert.equal(compare({ ...row, pricing_breakdown: row.pricing_breakdown.slice(1) }).reason, 'incomplete-pricing');
  assert.equal(compare(row, quote, { ...statement, rows: [] }).reason, 'incomplete-group');
  assert.equal(compare({ ...row, cost: null }).reason, 'unpriced-or-unsupported');
  assert.equal(compare({ ...row, billing_meters: { ...row.billing_meters, tools: {} } }).reason, 'unpriced-or-unsupported');
  assert.equal(compare(row, quote, { ...statement, rows: [{ ...statement.rows[0], payer: 'subscription' }] }).reason, 'not-paid-from-balance');
  assert.throws(() => compare({ ...row, pricing_breakdown: [...row.pricing_breakdown, row.pricing_breakdown[0]] }), /Duplicate/);
  assert.throws(() => compare(row, quote, { ...statement, rows: [{ ...statement.rows[0], receiptId: 'cd'.repeat(16) }] }), /Payer/);
  assert.throws(() => compare(row, { ...quote, feeUsd: '0.009' }), /Separate fee/);

  const bundled = await setup(t, { gateway: i => complete(i, '1', { providerCost: reported }) });
  bundled.activate();
  await bundled.run(await bundled.reserve());
  const included = bundled.read();
  const terms = { ...quote, scope: included.scope, allocationId: included.allocationId };
  const { row: usageRow, statement: bill } = managedEvidence(included);
  const held = compareManaged({ charges: included, effects: bundled.effects(), quote: terms, usage: [usageRow], statement: bill },
    { quotePin: digest(terms), statementPin: digest(bill) });
  assert.equal(held.reason, 'compute-already-included');
  assert.equal(held.comparisonUsd, null);
  assert.equal(held.collectibleUsd, null);
});

test('equal deposits credit their own campaigns once; roles and exact grants cannot be substituted', async t => {
  const scenario = await setup(t);
  const { adapter, operator, sponsor, players, captures } = scenario;
  assert.throws(() => scenario.open(), /storage/i, 'existing operator owns the allocation root');
  assert.throws(() => scenario.open({ approval: { ...scenario.approval, source: 'live' } }), /offline approval/);
  assert.throws(() => adapter.credit(operator, captures['deposit-b'], captures['deposit-a']), /not the approved/);
  assert.throws(() => adapter.credit(sponsor, captures['deposit-a'], captures['deposit-b']), /authority/);
  assert.deepEqual(scenario.credit().map(row => row.applied), [true, true]);
  assert.deepEqual(scenario.credit().map(row => row.applied), [false, false]);
  assert.deepEqual(scenario.read().campaigns.map(row => row.creditedStroops), ['1000', '1000']);
  assert.equal(scenario.read(sponsor).campaigns.length, 1);
  assert.throws(() => scenario.read(players[0]), /authority/);
  scenario.activate();
  const binding = await scenario.room.binding(scenario.left);
  assert.equal(adapter.offer(players[1], binding), null);
  assert.equal(adapter.offer(sponsor, binding), null);
  const offer = adapter.offer(players[0], binding);
  assert.deepEqual({ maximum: offer.maximumLiabilityStroops, route: offer.routeId, activity: offer.activity,
    tariff: offer.tariff, consent: offer.consentRequired, stop: offer.stopAvailable, fallback: offer.freeFallback },
  { maximum: '55', route: '1', activity: 'choose-beacon-like-intent', tariff: 'xlm-stroops-tokens-v1', consent: true,
    stop: true, fallback: true });
  assert.deepEqual(await scenario.run(offer), { status: 'denied' });
  assert.equal(adapter.consent(players[1], { offerId: offer.offerId, consent: true }), false);
  assert.equal(adapter.consent(players[0], { offerId: offer.offerId, consent: false }), false);
  assert.equal(adapter.consent(players[0], { offerId: offer.offerId, consent: true }), true);
  assert.equal(adapter.consent(players[0], { offerId: offer.offerId, consent: true }), false);
  assert.throws(() => adapter.attempt(sponsor, players[0], offer.offerId), /authority/);
  assert.equal((await scenario.run(offer)).status, 'unknown');
  assert.deepEqual(await scenario.run(offer), { status: 'denied' });
  assert.equal(scenario.calls.length, 1);
});

test('a second approved release can reconcile with earlier movements in the same campaigns', async t => {
  const scenario = await setup(t, { settlement: 'delayed' });
  scenario.activate();
  const firstId = scenario.read().allocationId;
  scenario.adapter.stop(scenario.operator);
  scenario.adapter.prepare(scenario.operator, 'close');
  scenario.observe('close_start');
  scenario.observe('refund');
  const secondId = '25'.repeat(16);
  await scenario.anotherAllocation(buildSynthetic({ releaseId: secondId, salt: '21'.repeat(32), ledgerOffset: 100,
    receiverOpeningBalance: 1900n }));
  scenario.credit();
  scenario.adapter.prepare(scenario.operator, 'release');
  const reserved = scenario.read();
  assert.equal(reconcile(reserved, scenario.effects()).charges.phase, 'reserved');
  const missingReservation = structuredClone(reserved);
  missingReservation.campaigns[0].reservedStroops = '0';
  missingReservation.campaigns[0].releasableStroops = '1900'; // Lifetime credit still sums with the earlier 100 returned.
  assert.throws(() => reconcile(missingReservation, scenario.effects()), /missing this allocation/);
  scenario.observe('release');
  scenario.adapter.prepare(scenario.operator, 'open');
  scenario.observe('open');
  const report = scenario.read();
  assert.notEqual(firstId, secondId);
  assert.equal(report.allocationId, secondId);
  assert.deepEqual(report.campaigns.map(({ creditedStroops, treasuryHeldStroops }) => [creditedStroops, treasuryHeldStroops]),
    [['2000', '100'], ['2000', '0']]);
  assert.deepEqual(report.funding.map(({ creditedStroops, releasedStroops }) => [creditedStroops, releasedStroops]),
    [['1000', '100'], ['1000', '0']]);
  assert.equal(reconcile(report, scenario.effects()).charges.unrecoveredStroops, '100');
  const missingRelease = structuredClone(report);
  missingRelease.campaigns[0].releasedStroops = '0';
  missingRelease.campaigns[0].releasableStroops = '1900';
  assert.throws(() => reconcile(missingRelease, scenario.effects()), /missing this allocation/);
  const inflated = structuredClone(report);
  inflated.funding[0].releasedStroops = '200';
  inflated.funding[0].releasableStroops = '800';
  assert.throws(() => reconcile(inflated, scenario.effects()), /allocation funding replay/i);
});

test('individually valid approved captures cannot splice conflicting hashes at the same ledger', async t => {
  const scenario = await setup(t, { transformCaptures(captures, config) {
    captures.release.chain.evidenceLedger = captures.open.chain.evidenceLedger;
    captures.release.chain.evidenceLedgerHash = 'af'.repeat(32);
    validateStage(config, 'release', captures.release);
    validateStage(config, 'open', captures.open);
  } });
  scenario.credit();
  scenario.adapter.prepare(scenario.operator, 'release');
  assert.equal(scenario.observe('release'), 'released');
  scenario.adapter.prepare(scenario.operator, 'open');
  assert.throws(() => scenario.observe('open'), /conflicting capture ledger anchors/);
  assert.equal(scenario.read().settlement.phase, 'opening');
  assert.equal(scenario.calls.length, 0);
});

test('a Stop issued before funding survives reopening and prohibits new preparation', async t => {
  const scenario = await setup(t);
  scenario.adapter.stop(scenario.sponsor);
  await scenario.restart();
  scenario.credit();
  assert.equal(scenario.read().stopReason, 'operator-stop');
  assert.throws(() => scenario.adapter.prepare(scenario.operator, 'release'), /Sponsorship is stopped/);
  assert.throws(() => scenario.adapter.prepare(scenario.operator, 'open'), /Sponsorship is stopped/);
  assert.equal(scenario.read().allocation, null);
  assert.equal(scenario.adapter.offer(scenario.players[0], await scenario.room.binding(scenario.left)), null);
});

test('competing seats cannot over-reserve; Stop aborts inference but a late report never applies an action', async t => {
  const entered = deferred(), late = deferred();
  const scenario = await setup(t, { settlement: 'delayed', gateway: (_, signal) => { entered.resolve(signal); return late.promise; } });
  scenario.activate();
  const [one, two] = await Promise.all([scenario.reserve(0), scenario.reserve(1)]);
  const left = scenario.run(one, 0);
  try {
    const abort = await reached(entered, left, 'inference');
    const inFlight = scenario.read();
    assert.equal(inFlight.settlement.pendingHoldStroops, '55');
    const prematurelyClosed = structuredClone(inFlight);
    prematurelyClosed.settlement.phase = 'closing';
    prematurelyClosed.stopReason = 'operator-stop';
    assert.throws(() => reconcile(prematurelyClosed, scenario.effects()), /pending paid work/);
    const beforeOpen = structuredClone(inFlight);
    beforeOpen.settlement.phase = 'opening';
    assert.throws(() => reconcile(beforeOpen, scenario.effects()), /require an observed channel open/);
    assert.equal((await scenario.run(two, 1)).status, 'insufficient');
    assert.equal(scenario.calls.length, 1);
    scenario.adapter.stop(scenario.players[0]);
    assert.equal(abort.aborted, true);
    assert.equal(scenario.adapter.offer(scenario.players[1], await scenario.room.binding(scenario.right)), null);
  } finally {
    late.resolve(complete(1, '1', { gatewayCost: estimated }));
  }
  assert.equal((await left).status, 'stopped');
  const report = scenario.read();
  assert.equal(report.attempts[0].reason, 'operator-stop');
  assert.equal(report.attempts[0].lateResult, true);
  assert.equal(report.attempts[0].gatewayEstimateUsd, '0.0004');
  assert.equal(report.attempts[0].submissionId, null);
  assert.equal(report.settlement.authorizedStroops, '0');
  assert.deepEqual(scenario.effects().effects, []);
  assert.deepEqual(scenario.room.recorded, []);
  assert.deepEqual(scenario.adapter.prepare(scenario.operator, 'close'), { kind: 'close_start', source: SOURCE });
  const waiting = scenario.read();
  assert.equal(reconcile(waiting, scenario.effects()).charges.phase, 'waiting');
  assert.throws(() => reconcile({ ...waiting, settlement: { ...waiting.settlement, phase: 'closing' } }, scenario.effects()),
    /phase does not match/);
  assert.throws(() => reconcile({ ...waiting, stopReason: null }, scenario.effects()), /without Stop/);
  assert.equal(scenario.observe('close_start'), 'refund-pending');
  assert.equal(scenario.read().settlement.payoutStroops, '0');
  assert.equal(scenario.read().settlement.refundStroops, null);
  assert.equal(scenario.read().settlement.unrecoveredStroops, '100');
  assert.equal(scenario.observe('refund'), 'reconciled');
  const refunded = scenario.read();
  assert.equal(reconcile(refunded, scenario.effects()).charges.refundStroops, '100');
  const missingRefund = structuredClone(refunded);
  missingRefund.settlement.fees = missingRefund.settlement.fees.filter(fee => fee.kind !== 'refund');
  missingRefund.settlement.totalFeesStroops = '5000500';
  missingRefund.settlement.refundSource = 'close';
  assert.throws(() => reconcile(missingRefund, scenario.effects()), /distinct observed stage/);
  const zeroRefund = structuredClone(refunded);
  zeroRefund.settlement.refundStroops = '0';
  assert.throws(() => reconcile(zeroRefund, scenario.effects()), /zero return transfer/);
  assert.throws(() => reconcile({ ...refunded, stopReason: null }, scenario.effects()), /cannot close/i);
  // Stop affects sponsorship only; the old holder can still play without a payment path.
  const { memberId, ...binding } = await scenario.room.binding(scenario.left);
  const { result: local } = await scenario.left.player.request('action', { ...binding, key: 'local-fallback', choice: 'push' }, scenario.room.scope);
  await scenario.room.acknowledge(local.submissionId, 'applied');
  assert.deepEqual(scenario.room.host.evidence(scenario.room.scope, local.submissionId).status, 'applied');
});

test('separate payout/refund, provider/cost lines and confirmed effects reconcile without proving each other', async t => {
  const scenario = await setup(t, { gateway: index => index === 1 ? complete(1, '1', { providerCost: reported, gatewayCost: reported }) :
    index === 2 ? complete(2, '1', { gatewayCost: estimated }) :
      { ...complete(3), usage: { promptTokens: '8', outputTokens: '1', cacheReadTokens: null, cacheWriteTokens: null } } });
  scenario.activate();
  for (const status of ['applied', 'applied', 'rejected']) {
    assert.equal((await scenario.run(await scenario.reserve())).status, 'unknown');
    await scenario.room.acknowledge(scenario.room.recorded.at(-1), status);
    await scenario.room.next();
  }
  scenario.adapter.stop(scenario.sponsor);
  assert.deepEqual(scenario.adapter.prepare(scenario.operator, 'close'), { kind: 'close', source: SOURCE });
  const closing = scenario.read();
  assert.equal(reconcile(closing, scenario.effects()).charges.phase, 'closing');
  assert.throws(() => reconcile({ ...closing, settlement: { ...closing.settlement, phase: 'waiting' } }, scenario.effects()),
    /phase does not match/);
  assert.throws(() => reconcile({ ...closing, stopReason: null }, scenario.effects()), /without Stop/);
  assert.equal(scenario.observe('close'), 'refund-pending');
  const paid = scenario.read();
  assert.deepEqual(paid.increments.map(row => [row.incrementStroops, row.cumulativeStroops]), [['12', '12'], ['12', '24'], ['13', '37']]);
  const { payoutStroops, refundStroops, unrecoveredStroops } = paid.settlement;
  assert.deepEqual([payoutStroops, refundStroops, unrecoveredStroops], ['37', null, '63']);
  const [reportedAttempt, estimateAttempt, missingAttempt] = paid.attempts;
  assert.deepEqual(reportedAttempt.costs.providerCatalog.map(row => [row.quantity, row.lineCost]),
    [['4', '0.000004'], ['2', '0.000001'], ['1', '0.000002'], ['1', '0.000009'], [null, null]]);
  assert.equal(reportedAttempt.costs.providerReported.lineCost, '0.000239');
  assert.equal(reportedAttempt.costs.providerActual.lineCost, null);
  assert.equal(reportedAttempt.costs.gatewayEstimate.lineCost, null);
  assert.equal(estimateAttempt.costs.gatewayEstimate.lineCost, '0.0004');
  assert.equal(missingAttempt.costs.providerCatalog[0].lineCost, null);
  assert.equal(missingAttempt.costs.providerReported.provenance, 'missing');
  assert.equal(reportedAttempt.costs.otherCosts.find(row => row.kind === 'bundledCompute').provenance, 'included-in-agent-service');
  assert.equal(reportedAttempt.costs.otherCosts.find(row => row.kind === 'bundledCompute').lineCost, null);
  assert.equal(scenario.observe('refund'), 'reconciled');
  assert.equal(scenario.observe('refund'), 'reconciled', 'an exact archive replay adds no second refund or fee');
  const redacted = scenario.read(), effects = scenario.effects();
  const outcome = reconcile(redacted, effects);
  assert.deepEqual(outcome.game, { accepted: 2, rejected: 1, unknown: 0, notSubmitted: 0 });
  assert.equal(outcome.charges.refundStroops, '63');
  assert.equal(outcome.charges.unrecoveredStroops, '0');
  assert.equal(outcome.charges.totalFeesStroops, '6000600');
  assert.equal(outcome.charges.missingProviderReports, 2);
  assert.equal(outcome.charges.providerInvoicesVerified, false);
  for (const field of ['spentStroops', 'treasuryHeldStroops']) {
    const missingMovement = structuredClone(redacted);
    const campaign = missingMovement.campaigns[0];
    campaign.releasableStroops = String(BigInt(campaign.releasableStroops) + BigInt(campaign[field]));
    campaign[field] = '0';
    assert.throws(() => reconcile(missingMovement, effects), /missing this allocation/);
  }
  const sponsorView = scenario.read(scenario.sponsor);
  assert.equal(sponsorView.settlement.fees.some(fee => fee.kind === 'deposit-b'), false);
  assert.equal(sponsorView.settlement.totalFeesStroops, '5000500');
  assert.deepEqual(reconcile(sponsorView, scenario.effects(scenario.sponsor)).game, outcome.game);
  const exported = JSON.stringify({ redacted, effects });
  for (const hidden of ['private-role-fixture', 'synthetic-public-prompt', 'synthetic-private-output', 'provider-request-',
    scenario.left.memberId, scenario.approval.funding.pins.recipient, 'signature', 'envelopeXdr']) assert.equal(exported.includes(hidden), false);

  const swapped = structuredClone(effects);
  [swapped.effects[0].submissionId, swapped.effects[1].submissionId] = [swapped.effects[1].submissionId, swapped.effects[0].submissionId];
  assert.throws(() => reconcile(redacted, swapped), /original paid attempt/);
  const moved = structuredClone(effects);
  moved.effects[0].revision++;
  assert.throws(() => reconcile(redacted, moved), /original paid attempt/);
  const replay = structuredClone(effects);
  replay.effects.push(replay.effects[0]);
  assert.throws(() => reconcile(redacted, replay), /Mismatched room evidence/);
  assert.throws(() => reconcile(redacted, { ...effects, allocationId: 'a'.repeat(32) }));
  const changed = structuredClone(redacted);
  changed.increments[1].cumulativeStroops = '25';
  assert.throws(() => reconcile(changed, effects), /prior increments/);
  const swappedIncrements = structuredClone(redacted);
  [swappedIncrements.increments[0].attemptId, swappedIncrements.increments[1].attemptId] =
    [swappedIncrements.increments[1].attemptId, swappedIncrements.increments[0].attemptId];
  assert.throws(() => reconcile(swappedIncrements, effects), /original receipt/);
  const overReserved = structuredClone(redacted);
  for (const attempt of overReserved.attempts) {
    attempt.maximumTokens.promptTokens = '85';
    attempt.reservationStroops = '100';
    attempt.costs.reservation.maximumTokens = attempt.maximumTokens;
    attempt.costs.reservation.maximumLiabilityStroops = '100';
  }
  assert.throws(() => reconcile(overReserved, effects), /admission history exceeds/i);
  const cli = fileURLToPath(new URL('./reconcile.mjs', import.meta.url));
  const charges = join(scenario.launch, 'charges.json'), roomFile = join(scenario.launch, 'room-effects.json');
  writeFileSync(charges, JSON.stringify(redacted));
  writeFileSync(roomFile, JSON.stringify(effects));
  const run = () => spawnSync(process.execPath, [cli, charges, roomFile], { encoding: 'utf8', timeout: 30_000 });
  const checked = run();
  assert.equal(checked.status, 0, checked.stderr);
  assert.deepEqual(JSON.parse(checked.stdout).game, outcome.game);
  writeFileSync(roomFile, `{"schema":"hidden-private-fixture",${JSON.stringify(effects).slice(1)}`);
  const refused = run();
  assert.equal(refused.status, 1);
  assert.doesNotMatch(refused.stderr, /hidden-private-fixture/);
});

test('restart does not repeat an ambiguous room dispatch; eventual rejection is not a charge reversal', async t => {
  let actionCalls = 0;
  const scenario = await setup(t, { wrapClient: player => ({
    memberId: player.memberId, scope: player.scope,
    async request(op, ...rest) {
      if (op !== 'action') return player.request(op, ...rest);
      actionCalls++;
      await player.request(op, ...rest);
      throw new Error('transport failed after room enqueue');
    },
  }) });
  scenario.activate();
  const offer = await scenario.reserve();
  assert.equal((await scenario.run(offer)).status, 'unknown');
  assert.equal(reconcile(scenario.read(), scenario.effects()).game.unknown, 1);
  await scenario.restart();
  assert.deepEqual(await scenario.run(offer), { status: 'denied' });
  const [submission] = scenario.room.recorded;
  await scenario.room.acknowledge(submission, 'rejected');
  assert.equal(reconcile(scenario.read(), scenario.effects()).game.rejected, 1);
  assert.equal(scenario.read().settlement.authorizedStroops, '12');
  assert.equal(actionCalls, 1);
  assert.equal(scenario.calls.length, 1);
});

test('lost authorization is retained across restart; a matching reconciliation does not invent a room dispatch', async t => {
  let offered;
  const scenario = await setup(t, { authorizeFixture: async request => { offered = request; throw new Error('no reply'); } });
  scenario.activate();
  assert.equal((await scenario.run(await scenario.reserve())).status, 'unreconciled');
  assert.equal(scenario.read().settlement.pendingHoldStroops, '12');
  const pending = scenario.read();
  assert.equal(reconcile(pending, scenario.effects()).charges.unresolvedAuthorizationStroops, '12');
  assert.equal(pending.attempts[0].receiptId, null);
  assert.equal(pending.attempts[0].authorizationId, offered.authorizationId);
  pending.increments[0].authorizationId = '9f'.repeat(16);
  assert.throws(() => reconcile(pending, scenario.effects()), /original intent/);
  const closedWithOffer = scenario.read();
  closedWithOffer.settlement.phase = 'closing';
  assert.throws(() => reconcile(closedWithOffer, scenario.effects()), /pending paid work/);
  assert.throws(() => scenario.adapter.prepare(scenario.operator, 'close'), /pending/);
  await scenario.restart();
  assert.throws(() => scenario.adapter.reconcileAuthorization(scenario.operator, { ...offered, cumulativeStroops: '13' }), /matching/);
  scenario.adapter.reconcileAuthorization(scenario.operator, offered);
  assert.throws(() => scenario.adapter.reconcileAuthorization(scenario.operator, offered), /No stopped/);
  assert.equal(scenario.read().settlement.authorizedStroops, '12');
  assert.equal(scenario.read().settlement.pendingHoldStroops, '0');
  assert.deepEqual(scenario.effects(), { schema: SCHEMA, source: SOURCE, scope: scenario.room.scope,
    allocationId: scenario.approval.funding.pins.releaseId, effects: [] });
  assert.equal(reconcile(scenario.read(), scenario.effects()).game.notSubmitted, 1);
});

test('an unsigned disposition retains the exact final intent on a stopped allocation', async t => {
  let pending;
  const scenario = await setup(t, { authorizeFixture: async intent => {
    if (intent.cumulativeStroops === '12') return intent;
    pending = intent;
    throw new Error('no reply');
  } });
  scenario.activate();
  assert.equal((await scenario.run(await scenario.reserve())).status, 'unknown');
  await scenario.room.acknowledge(scenario.room.recorded[0], 'rejected');
  await scenario.room.next();
  assert.equal((await scenario.run(await scenario.reserve())).status, 'unreconciled');
  scenario.adapter.reconcileAuthorization(scenario.operator, { unsigned: true, authorizationId: pending.authorizationId,
    cumulativeStroops: pending.cumulativeStroops });
  const report = scenario.read(), effects = scenario.effects();
  assert.deepEqual(report.increments.map(({ status }) => status), ['acknowledged', 'unsigned']);
  assert.equal(report.increments[1].authorizationId, pending.authorizationId);
  assert.equal(report.attempts[1].receiptId, null);
  assert.equal(report.attempts[1].authorizationId, pending.authorizationId);
  const replacedIntent = structuredClone(report);
  replacedIntent.increments[1].authorizationId = '9f'.repeat(16);
  assert.throws(() => reconcile(replacedIntent, effects), /original intent/);
  assert.equal(reconcile(report, effects).charges.authorizedStroops, '12');
  assert.throws(() => reconcile({ ...report, increments: report.increments.slice(0, 1) }, effects), /original authorization/);
  assert.throws(() => reconcile({ ...report, stopReason: null }, effects), /requires a stopped meter/);
  const [first, last] = report.increments;
  assert.throws(() => reconcile({ ...report, increments: [{ ...last, cumulativeStroops: '12' }, first] }, effects),
    /invalid authorization/);
});

test('Stop during authorization permits only the original result, not a paid room dispatch', async t => {
  const offered = deferred(), disposition = deferred();
  const scenario = await setup(t, { authorizeFixture: intent => { offered.resolve(intent); return disposition.promise; } });
  scenario.activate();
  const running = scenario.run(await scenario.reserve());
  let assertion;
  try {
    assertion = await reached(offered, running, 'authorization');
    scenario.adapter.stop(scenario.players[0]);
    assert.equal(scenario.read().settlement.pendingHoldStroops, '12');
  } finally {
    disposition.resolve(assertion);
  }
  assert.equal((await running).status, 'stopped');
  assert.equal(scenario.read().attempts[0].deliveryNote, 'stopped');
  assert.equal(scenario.read().attempts[0].submissionId, null);
  assert.deepEqual(scenario.room.recorded, []);
  assert.equal(reconcile(scenario.read(), scenario.effects()).charges.authorizedStroops, '12');
  assert.equal(await scenario.reserve(), null);
});

test('a recycled provider request identity cannot create another charge or room effect', async t => {
  const scenario = await setup(t, { gateway: index => ({ ...complete(index), requestId: 'same-request' }) });
  scenario.activate();
  assert.equal((await scenario.run(await scenario.reserve())).status, 'unknown');
  await scenario.room.acknowledge(scenario.room.recorded[0], 'applied');
  await scenario.room.next();
  assert.equal((await scenario.run(await scenario.reserve())).status, 'uncertain');
  const report = scenario.read();
  assert.equal(report.stopReason, 'duplicate-completion');
  assert.equal(report.attempts[1].requestGroupId, null);
  assert.equal(report.attempts[1].tariffStroops, null);
  assert.equal(scenario.room.recorded.length, 1);
  const outcome = reconcile(report, scenario.effects());
  assert.equal(outcome.charges.authorizedStroops, '12');
  assert.deepEqual(outcome.game, { accepted: 1, rejected: 0, unknown: 0, notSubmitted: 1 });
});

test('controller replacement does not sponsor a second attempt for the same seat decision', async t => {
  const scenario = await setup(t);
  scenario.activate();
  assert.equal((await scenario.run(await scenario.reserve())).status, 'unknown');
  await scenario.room.acknowledge(scenario.room.recorded[0], 'rejected');
  const prior = await scenario.room.binding(scenario.left);
  const replacement = await scenario.replaceLeft();
  const fresh = await scenario.room.binding(replacement);
  assert.equal(fresh.generation, prior.generation + 1);
  assert.equal(fresh.revision, prior.revision);
  assert.equal((await scenario.run(await scenario.reserve())).status, 'decision-used');
  assert.equal(scenario.calls.length, 1);
  assert.equal(reconcile(scenario.read(), scenario.effects()).charges.authorizedStroops, '12');
});

test('a delayed holder snapshot does not extend the paid dispatch deadline', async t => {
  let now;
  const scenario = await setup(t, { wrapClient: player => ({
    memberId: player.memberId, scope: player.scope,
    async request(op, ...rest) {
      const reply = await player.request(op, ...rest);
      if (op !== 'snapshot') return reply;
      now += 200; // Controlled delivery cost, with 100 ms remaining when sampled.
      return { ...reply, serverTimeMs: reply.result.deadlineMs - 100 };
    },
  }) });
  scenario.activate();
  const offer = await scenario.reserve();
  now = Date.now();
  t.mock.method(Date, 'now', () => now);
  assert.deepEqual(await scenario.run(offer), { status: 'late' });
  assert.equal(scenario.calls.length, 0);
  assert.deepEqual(scenario.read().attempts, []);
  assert.deepEqual(scenario.room.recorded, []);
});

test('a pre-dispatch member mismatch cannot reserve or invoke the fixture', async t => {
  const scenario = await setup(t, { wrapClient: player => ({ memberId: 'another-member', scope: player.scope, request: player.request }) });
  scenario.activate();
  assert.deepEqual(await scenario.run(await scenario.reserve()), { status: 'denied' });
  assert.equal(scenario.calls.length, 0);
  assert.deepEqual(scenario.read().attempts, []);
});

function handbackRequest({ room, left }, destination) {
  const { principal, memberId, seatId, generation } = left;
  return { scope: room.scope, from: { principal, memberId, seatId, generation },
    toMemberId: destination.memberId, expiresAtMs: room.time + 1_000, handoffId: 'left-handback' };
}
async function timedHandback(t, phase, work) {
  const started = performance.now();
  try { return await work(); }
  finally { t.diagnostic(`${phase}: ${(performance.now() - started).toFixed(2)} ms (one handback call)`); }
}
function assertHandbackReport(t, scenario, { attempts, charges, stroops, game, roomSubmissions }) {
  const report = scenario.read();
  const outcome = reconcile(report, scenario.effects());
  const counts = { attempts: report.attempts.length, charges: report.increments.filter(row => row.status === 'acknowledged').length,
    stroops: outcome.charges.authorizedStroops, game: outcome.game, roomSubmissions: scenario.room.recorded.length };
  assert.deepEqual(counts, { attempts, charges, stroops, game, roomSubmissions });
  assert.equal(scenario.calls.length, attempts);
  t.diagnostic(JSON.stringify(counts));
}
async function localAction(room, seat, key, choice = 'push') {
  const { memberId, ...binding } = await room.binding(seat);
  const { result } = await seat.player.request('action', { ...binding, key, choice }, room.scope);
  assert.equal(result.status, 'proposed');
  return result.submissionId;
}

test('handback before a paid attempt fences the original consent and retries a lost surrender reply once', async t => {
  const scenario = await setup(t);
  const { room, left, right, operator } = scenario;
  scenario.activate();
  const paid = await scenario.reserve();
  const free = await room.join('free-controller');
  const request = handbackRequest(scenario, free);
  const handback = (changes = {}) => offerSponsoredHandback({ roomHost: room.host, ...request, ...changes });

  await assert.rejects(handback({ from: { ...request.from, principal: 'wrong-actor' } }), { code: 'forbidden' });
  await assert.rejects(handback({ scope: { ...room.scope, roomId: 'wrong-room' } }), { code: 'forbidden' });
  await assert.rejects(handback({ toMemberId: right.memberId }), { code: 'forbidden' });
  await assert.rejects(handback({ toMemberId: left.memberId }), { code: 'forbidden' });
  await assert.rejects(handback({ expiresAtMs: room.time }), { code: 'expired' });
  await free.player.disconnect();
  await assert.rejects(handback(), { code: 'forbidden' });
  assert.deepEqual(await room.host.seatAuthority(room.scope, left.seatId), { seatId: left.seatId, generation: left.generation });
  const resumed = await room.resume(free);

  let displacements = 0;
  const roomHost = { ...room.host, async surrenderSeat(...args) {
    displacements++;
    await room.host.surrenderSeat(...args);
    throw new Error('Surrender reply lost after durable displacement');
  } };
  const directed = await timedHandback(t, 'before paid attempt', () => handback({ roomHost }));
  assert.deepEqual(await handback({ roomHost }), directed);
  assert.equal(displacements, 1);
  assert.deepEqual(await scenario.run(paid), { status: 'denied' });
  assert.equal(await room.host.seatAuthority(room.scope, left.seatId), null);
  const { result: unclaimed } = await resumed.player.request('snapshot', {}, room.scope);
  assert.equal(unclaimed.private, null);
  assert.equal(unclaimed.authority, null);
  const replacement = scenario.useLeft(await room.claim(resumed, directed));
  assert.equal(replacement.generation, left.generation + 1);
  assert.deepEqual(await scenario.run(paid), { status: 'denied' });
  const fresh = scenario.adapter.offer(scenario.players[0], await room.binding(replacement));
  assert.equal(fresh.generation, replacement.generation);
  assert.deepEqual(await scenario.adapter.attempt(operator, scenario.players[0], fresh.offerId), { status: 'denied' });
  assert.equal((await left.player.request('snapshot', {}, room.scope)).result.private, null);
  assertHandbackReport(t, scenario, { attempts: 0, charges: 0, stroops: '0',
    game: { accepted: 0, rejected: 0, unknown: 0, notSubmitted: 0 }, roomSubmissions: 0 });
});

test('handback after measurement preserves only the original authorization and drops its late reply', async t => {
  const offered = deferred(), disposition = deferred();
  const scenario = await setup(t, { authorizeFixture: intent => { offered.resolve(intent); return disposition.promise; } });
  const { room, left } = scenario;
  scenario.activate();
  const free = await room.join('free-controller'), request = handbackRequest(scenario, free);
  const running = scenario.run(await scenario.reserve());
  let assertion;
  try {
    assertion = await reached(offered, running, 'handback authorization');
    assert.equal(assertion.cumulativeStroops, '12');
    assert.equal(scenario.read().settlement.pendingHoldStroops, '12');
    const directed = await timedHandback(t, 'during authorization', () => offerSponsoredHandback({ roomHost: room.host, ...request }));
    const replacement = await room.claim(free, directed);
    assert.equal(replacement.generation, left.generation + 1);
  } finally {
    disposition.resolve(assertion);
  }
  assert.equal((await running).status, 'late');
  const [attempt] = scenario.read().attempts;
  assert.equal(attempt.generation, left.generation);
  assert.equal(attempt.submissionId, null);
  assertHandbackReport(t, scenario, { attempts: 1, charges: 1, stroops: '12',
    game: { accepted: 0, rejected: 0, unknown: 0, notSubmitted: 1 }, roomSubmissions: 0 });
});

test('pending paid effect drains once; lost directed offer survives restart without leaking or rebilling', async t => {
  const enqueued = deferred(), reply = deferred();
  const scenario = await setup(t, { durableRoom: true, wrapClient: player => ({
    memberId: player.memberId, scope: player.scope,
    async request(op, ...args) {
      const response = await player.request(op, ...args);
      if (op === 'action') { enqueued.resolve(response.result.submissionId); await reply.promise; }
      return response;
    },
  }) });
  const { left, right, room, sponsor, operator } = scenario;
  scenario.activate();
  const free = await room.join('free-controller'), bystander = await room.join('bystander');
  const request = handbackRequest(scenario, free);
  const paid = await scenario.reserve();
  const running = scenario.run(paid);
  let submissionId;
  try {
    submissionId = await reached(enqueued, running, 'held room reply');
    assert.equal((await room.host.reconcile(room.scope, submissionId)).status, 'proposed');
    assertHandbackReport(t, scenario, { attempts: 1, charges: 1, stroops: '12',
      game: { accepted: 0, rejected: 0, unknown: 1, notSubmitted: 0 }, roomSubmissions: 1 });
    await assert.rejects(timedHandback(t, 'while commit is pending',
      () => offerSponsoredHandback({ roomHost: room.host, ...request })), { code: 'pending_effect' });
    await assert.rejects(room.offer(left.seatId, bystander.memberId), { code: 'pending_effect' });
    assert.equal(await room.host.seatAuthority(room.scope, left.seatId), null);
    assert.deepEqual((await free.player.poll()).filter(event => event.result.name === 'offer'), []);
    const other = await localAction(room, right, 'other-seat', 'hold');
    await room.acknowledge(other, 'applied');
  } finally {
    reply.resolve();
  }
  assert.equal((await running).status, 'unknown');
  assert.deepEqual(await room.acknowledge(submissionId, 'applied'), { submissionId, status: 'applied' });
  assert.deepEqual(await room.host.reconcile(room.scope, submissionId), { submissionId, status: 'applied' });
  const oldBinding = { seatId: left.seatId, generation: left.generation };
  const oldDeliveries = await left.player.poll();
  assert.equal(oldDeliveries.some(({ result }) => result.name === 'outcome' ||
    (result.name === 'projection' && result.value.private !== null)), false);
  await assert.rejects(left.player.request('action', { ...oldBinding, revision: 1, key: 'late-original', choice: 'push' }, room.scope),
    { code: 'revoked' });

  const lostReply = new Error('Directed offer reply lost');
  let lostOffer, locator;
  const dropReply = { ...room.host, async offerAfterSurrender(scope, details) {
    locator = details;
    lostOffer = await room.host.offerAfterSurrender(scope, details);
    throw lostReply;
  } };
  await assert.rejects(timedHandback(t, 'after commit settles',
    () => offerSponsoredHandback({ roomHost: dropReply, ...request })), error => error === lostReply);
  await assert.rejects(room.host.offerAfterSurrender(room.scope, { ...locator, memberId: bystander.memberId }), { code: 'forbidden' });
  await assert.rejects(room.host.offerAfterSurrender(room.scope, { ...locator, expiresAtMs: locator.expiresAtMs + 1 }), { code: 'forbidden' });
  await assert.rejects(room.claim(bystander, lostOffer), { code: 'forbidden' });
  const visible = await free.player.poll();
  assert.deepEqual(visible.filter(event => event.result.name === 'offer').map(event => event.result.value), [lostOffer]);
  assert.equal((await bystander.player.poll()).some(event => event.result.name === 'offer' || event.result.name === 'outcome'), false);

  scenario.adapter.stop(sponsor);
  assert.equal(await scenario.reserve(1), null);
  await room.restart();
  const resumed = await room.resume(free);
  assert.deepEqual(resumed.offers, [lostOffer]);
  await scenario.restart();
  const recovered = await timedHandback(t, 'recover after room and sponsor restart',
    () => offerSponsoredHandback({ roomHost: room.host, ...request }));
  assert.deepEqual(recovered, lostOffer);
  const replacement = scenario.useLeft(await room.claim(resumed, recovered));
  assert.equal(replacement.generation, left.generation + 1);
  assert.deepEqual(await scenario.run(paid), { status: 'denied' });
  assert.equal(await scenario.reserve(), null);
  const { memberId, ...binding } = await room.binding(replacement);
  await assert.rejects(replacement.player.request('action', { ...binding, key: 'repeat-original', choice: 'push' }, room.scope),
    { code: 'already_acted' });
  await room.next();
  const next = await localAction(room, replacement, 'free-replacement');
  await room.acknowledge(next, 'applied');
  const { result: after } = await replacement.player.request('snapshot', {}, room.scope);
  assert.deepEqual(after.public, { count: 2 });
  assert.equal((await room.host.reconcile(room.scope, submissionId)).status, 'applied');
  await room.revoke(replacement);
  await assert.rejects(offerSponsoredHandback({ roomHost: room.host, ...request }), { code: 'revoked' });
  await assert.rejects(room.claim(resumed, recovered), { code: 'forbidden' });
  assertHandbackReport(t, scenario, { attempts: 1, charges: 1, stroops: '12',
    game: { accepted: 1, rejected: 0, unknown: 0, notSubmitted: 0 }, roomSubmissions: 3 });
});

test('handback cannot refresh an expired offer or replace a competing claim', async t => {
  const room = await fixtureRoom(t);
  const left = await room.seat('original-left', 'L'), right = await room.seat('original-right', 'R');
  const free = await room.join('free-controller'), competitor = await room.join('other-controller');
  const handback = request => offerSponsoredHandback({ roomHost: room.host, ...request });
  const expiring = { ...handbackRequest({ room, left }, free), expiresAtMs: room.time + 100 };
  const expiringOffer = await timedHandback(t, 'expiring offer', () => handback(expiring));
  await room.next();
  await assert.rejects(handback(expiring), { code: 'expired' });
  await assert.rejects(handback({ ...expiring, expiresAtMs: room.time + 100 }), { code: 'revoked' });
  await assert.rejects(room.claim(free, expiringOffer), { code: 'expired' });
  assert.equal(await room.host.seatAuthority(room.scope, left.seatId), null);

  const competing = handbackRequest({ room, left: right }, free);
  const directedOffer = await timedHandback(t, 'competing offer', () => handback(competing));
  const alternate = await room.offer(right.seatId, competitor.memberId);
  const winner = await room.claim(competitor, alternate);
  await assert.rejects(room.claim(free, directedOffer), { code: 'forbidden' });
  await assert.rejects(handback(competing), { code: 'revoked' });
  assert.deepEqual(await room.host.seatAuthority(room.scope, right.seatId), { seatId: right.seatId, generation: winner.generation });

  const lostRecipient = handbackRequest({ room, left: winner }, free);
  const roomHost = { ...room.host, async surrenderSeat(...args) {
    const result = await room.host.surrenderSeat(...args);
    await free.player.disconnect();
    return result;
  } };
  await assert.rejects(timedHandback(t, 'recipient disconnects after surrender',
    () => offerSponsoredHandback({ roomHost, ...lostRecipient })), { code: 'forbidden' });
  assert.equal(await room.host.seatAuthority(room.scope, right.seatId), null);
  assert.deepEqual((await room.resume(free)).offers, []);
  assert.deepEqual(room.recorded, []);
  t.diagnostic('Expiry, competing claim and disconnected recipient: zero paid attempts, charge authorizations or room submissions.');
});

for (const competing of [false, true]) {
  test(`refused ${competing ? 'competing' : 'directed'} claim invalidates the handback offer across restart`, async t => {
    let accept = true;
    const room = await fixtureRoom(t, { durable: true, acceptClaim: () => accept });
    const original = await room.seat('original', 'L');
    const recipient = await room.join('free-controller'), competitor = await room.join('other-controller');
    const request = handbackRequest({ room, left: original }, recipient);
    const handback = () => offerSponsoredHandback({ roomHost: room.host, ...request });
    const directedOffer = await handback();
    const ordinaryOffer = await room.offer(original.seatId, competitor.memberId);

    accept = false;
    await assert.rejects(
      competing ? room.claim(competitor, ordinaryOffer) : room.claim(recipient, directedOffer),
      { code: 'unavailable' });
    assert.deepEqual((await recipient.player.poll()).filter(event => event.result.name === 'offer'), []);
    assert.equal(await room.host.seatAuthority(room.scope, original.seatId), null);

    await room.restart();
    const resumedRecipient = await room.resume(recipient);
    assert.deepEqual(resumedRecipient.offers, []);
    await assert.rejects(handback(), { code: 'revoked' });
    accept = true;
    await assert.rejects(room.claim(resumedRecipient, directedOffer), { code: 'forbidden' });
    const resumedCompetitor = await room.resume(competitor);
    assert.deepEqual(resumedCompetitor.offers, [ordinaryOffer]);
    const winner = await room.claim(resumedCompetitor, ordinaryOffer);
    assert.equal(winner.generation, original.generation + 2);
  });
}
