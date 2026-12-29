import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { captureStep } from '../../tools/stellar/capture.mjs';
import { makeCaptureRpc } from '../../tools/stellar/fixtures/capture-rpc.mjs';
import { SCHEMA, SOURCE } from './accounting.mjs';
import { digest, openSponsorship } from '@bagle/sponsor';
import { reconcile } from '@bagle/sponsor/reconcile';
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

async function setup(t, { settlement = 'separate', gateway, authorizeFixture = async intent => intent, wrapClient } = {}) {
  const room = await fixtureRoom(t);
  let left = await room.seat('player-left', 'L');
  const right = await room.seat('player-right', 'R');
  const operator = {}, sponsor = {}, players = [{}, {}];
  const actors = new Map([[players[0], left], [players[1], right]]);
  const { config, hashes, requestFor } = makeCaptureRpc({ settlement });
  const captures = Object.fromEntries(await Promise.all(Object.entries(hashes).map(async ([kind, hash]) =>
    [kind, await captureStep(requestFor(kind), config.pins, kind, hash)])));
  const launch = mkdtempSync(join(tmpdir(), 'bagle-sponsor-fixture-'));
  const directory = process.platform === 'win32' ? join(parse(launch).root, `bagle-sponsor-fixture-${randomUUID()}`) : join(launch, 'operator');
  const { pins, routes, allowedSources, depositStroops } = config;
  const approval = { source: SOURCE, scope: room.scope, funding: { pins, routes, allowedSources, depositStroops },
    stages: Object.fromEntries(Object.entries(captures).map(([kind,capture]) => [kind, digest(capture)])), expiresAt: Date.now() + 120_000,
    activity: 'choose-beacon-like-intent', otari: { port: 1, provider, servedModel: 'text-model', model: `${provider}:text-model`,
      maximumPromptTokens: 40, maximumOutputTokens: 3, framingTokens: 3, timeoutMs: 120_000 },
    catalog: { input: '0.000001', cacheRead: '0.0000005', cacheWrite: '0.000002', output: '0.000009', other: null },
    services: { agentService: { quantity: '1', rate: '0.15' }, bagleFee: { quantity: '1', rate: '0.01' },
      bundledCompute: null, conversion: null } };
  const approvedDigest = digest(approval);
  const calls = [];
  const hooks = { operator, sponsor, roomHost: room.host,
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
  const open = options => openSponsorship({ directory, approval, approvedDigest, ...options }, hooks);
  let adapter = open();
  t.after(async () => {
    try { await adapter?.close(operator); } finally {
      rmSync(directory, { recursive: true, force: true }); rmSync(launch, { recursive: true, force: true });
    }
  });
  function credit() { return adapter.credit(operator, captures['deposit-a'], captures['deposit-b']); }
  function observe(kind) { return adapter.observe(operator, kind, captures[kind]); }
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
  return { room, left, right, operator, sponsor, players, calls, captures, launch, approval, open, credit, observe, activate, reserve,
    get adapter() { return adapter; },
    async replaceLeft() {
      await room.revoke(left);
      left = await room.seat('replacement-left', 'L');
      players[0] = {};
      actors.set(players[0], left);
      return left;
    },
    async restart() { await adapter.close(operator); adapter = open(); },
    run: (offer, seat = 0) => adapter.attempt(operator, players[seat], offer.offerId),
    read: (actor = operator) => adapter.read(actor), effects: (actor = operator) => adapter.readEffects(actor),
  };
}

test('equal deposits credit their own campaigns once; roles and exact grants cannot be substituted', async t => {
  const x = await setup(t);
  const { adapter, operator, sponsor, players, captures } = x;
  assert.throws(() => x.open(), /storage/i, 'existing operator owns the allocation root');
  assert.throws(() => x.open({ approval: { ...x.approval, source: 'live' } }), /offline approval/);
  assert.throws(() => adapter.credit(operator, captures['deposit-b'], captures['deposit-a']), /not the approved/);
  assert.throws(() => adapter.credit(sponsor, captures['deposit-a'], captures['deposit-b']), /authority/);
  assert.deepEqual(x.credit().map(row => row.applied), [true, true]);
  assert.deepEqual(x.credit().map(row => row.applied), [false, false]);
  assert.deepEqual(x.read().campaigns.map(row => row.creditedStroops), ['1000', '1000']);
  assert.equal(x.read(sponsor).campaigns.length, 1);
  assert.throws(() => x.read(players[0]), /authority/);
  x.activate();
  const binding = await x.room.binding(x.left);
  assert.equal(adapter.offer(players[1], binding), null);
  assert.equal(adapter.offer(sponsor, binding), null);
  const offer = adapter.offer(players[0], binding);
  assert.deepEqual({ maximum: offer.maximumLiabilityStroops, route: offer.routeId, activity: offer.activity,
    tariff: offer.tariff, consent: offer.consentRequired, stop: offer.stopAvailable, fallback: offer.freeFallback },
  { maximum: '55', route: '1', activity: 'choose-beacon-like-intent', tariff: 'xlm-stroops-tokens-v1', consent: true,
    stop: true, fallback: true });
  assert.deepEqual(await x.run(offer), { status: 'denied' });
  assert.equal(adapter.consent(players[1], { offerId: offer.offerId, consent: true }), false);
  assert.equal(adapter.consent(players[0], { offerId: offer.offerId, consent: false }), false);
  assert.equal(adapter.consent(players[0], { offerId: offer.offerId, consent: true }), true);
  assert.equal(adapter.consent(players[0], { offerId: offer.offerId, consent: true }), false);
  assert.throws(() => adapter.attempt(sponsor, players[0], offer.offerId), /authority/);
  assert.equal((await x.run(offer)).status, 'unknown');
  assert.deepEqual(await x.run(offer), { status: 'denied' });
  assert.equal(x.calls.length, 1);
});

test('competing seats cannot over-reserve; Stop aborts inference but a late report never applies an action', async t => {
  const entered = deferred(), late = deferred();
  const x = await setup(t, { settlement: 'delayed', gateway: (_, signal) => { entered.resolve(signal); return late.promise; } });
  x.activate();
  const [one, two] = await Promise.all([x.reserve(0), x.reserve(1)]);
  const left = x.run(one, 0);
  try {
    const abort = await reached(entered, left, 'inference');
    assert.equal(x.read().settlement.pendingHoldStroops, '55');
    assert.equal((await x.run(two, 1)).status, 'insufficient');
    assert.equal(x.calls.length, 1);
    x.adapter.stop(x.players[0]);
    assert.equal(abort.aborted, true);
    assert.equal(x.adapter.offer(x.players[1], await x.room.binding(x.right)), null);
  } finally {
    late.resolve(complete(1, '1', { gatewayCost: estimated }));
  }
  assert.equal((await left).status, 'stopped');
  const report = x.read();
  assert.equal(report.attempts[0].reason, 'operator-stop');
  assert.equal(report.attempts[0].lateResult, true);
  assert.equal(report.attempts[0].gatewayEstimateUsd, '0.0004');
  assert.equal(report.attempts[0].submissionId, null);
  assert.equal(report.settlement.authorizedStroops, '0');
  assert.deepEqual(x.effects().effects, []);
  assert.deepEqual(x.room.recorded, []);
  assert.deepEqual(x.adapter.prepare(x.operator, 'close'), { kind: 'close_start', source: SOURCE });
  assert.equal(x.observe('close_start'), 'refund-pending');
  assert.equal(x.read().settlement.payoutStroops, '0');
  assert.equal(x.read().settlement.refundStroops, null);
  assert.equal(x.read().settlement.unrecoveredStroops, '100');
  assert.equal(x.observe('refund'), 'reconciled');
  assert.equal(reconcile(x.read(), x.effects()).charges.refundStroops, '100');
  // Stop affects sponsorship only; the old holder can still play without a payment path.
  const { memberId, ...binding } = await x.room.binding(x.left);
  const { result: local } = await x.left.player.request('action', { ...binding, key: 'local-fallback', choice: 'push' }, x.room.scope);
  await x.room.acknowledge(local.submissionId, 'applied');
  assert.deepEqual(x.room.host.evidence(x.room.scope, local.submissionId).status, 'applied');
});

test('separate payout/refund, provider/cost lines and confirmed effects reconcile without proving each other', async t => {
  const x = await setup(t, { gateway: index => index === 1 ? complete(1, '1', { providerCost: reported, gatewayCost: reported }) :
    index === 2 ? complete(2, '1', { gatewayCost: estimated }) :
      { ...complete(3), usage: { promptTokens: '8', outputTokens: '1', cacheReadTokens: null, cacheWriteTokens: null } } });
  x.activate();
  for (const status of ['applied', 'applied', 'rejected']) {
    assert.equal((await x.run(await x.reserve())).status, 'unknown');
    await x.room.acknowledge(x.room.recorded.at(-1), status);
    await x.room.next();
  }
  x.adapter.stop(x.sponsor);
  assert.deepEqual(x.adapter.prepare(x.operator, 'close'), { kind: 'close', source: SOURCE });
  assert.equal(x.observe('close'), 'refund-pending');
  const paid = x.read();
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
  assert.equal(x.observe('refund'), 'reconciled');
  assert.equal(x.observe('refund'), 'reconciled', 'an exact archive replay adds no second refund or fee');
  const redacted = x.read(), effects = x.effects();
  const outcome = reconcile(redacted, effects);
  assert.deepEqual(outcome.game, { accepted: 2, rejected: 1, unknown: 0, notSubmitted: 0 });
  assert.equal(outcome.charges.refundStroops, '63');
  assert.equal(outcome.charges.unrecoveredStroops, '0');
  assert.equal(outcome.charges.totalFeesStroops, '6000600');
  assert.equal(outcome.charges.missingProviderReports, 2);
  assert.equal(outcome.charges.providerInvoicesVerified, false);
  const sponsorView = x.read(x.sponsor);
  assert.equal(sponsorView.settlement.fees.some(fee => fee.kind === 'deposit-b'), false);
  assert.equal(sponsorView.settlement.totalFeesStroops, '5000500');
  assert.deepEqual(reconcile(sponsorView, x.effects(x.sponsor)).game, outcome.game);
  const exported = JSON.stringify({ redacted, effects });
  for (const hidden of ['private-role-fixture', 'synthetic-public-prompt', 'synthetic-private-output', 'provider-request-',
    x.left.memberId, x.approval.funding.pins.recipient, 'signature', 'envelopeXdr']) assert.equal(exported.includes(hidden), false);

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
  const cli = fileURLToPath(new URL('./reconcile.mjs', import.meta.url));
  const charges = join(x.launch, 'charges.json'), roomFile = join(x.launch, 'room-effects.json');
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
  const x = await setup(t, { wrapClient: player => ({
    memberId: player.memberId, scope: player.scope,
    async request(op, ...rest) {
      if (op !== 'action') return player.request(op, ...rest);
      actionCalls++;
      await player.request(op, ...rest);
      throw new Error('transport failed after room enqueue');
    },
  }) });
  x.activate();
  const offer = await x.reserve();
  assert.equal((await x.run(offer)).status, 'unknown');
  assert.equal(reconcile(x.read(), x.effects()).game.unknown, 1);
  await x.restart();
  assert.deepEqual(await x.run(offer), { status: 'denied' });
  const [submission] = x.room.recorded;
  await x.room.acknowledge(submission, 'rejected');
  assert.equal(reconcile(x.read(), x.effects()).game.rejected, 1);
  assert.equal(x.read().settlement.authorizedStroops, '12');
  assert.equal(actionCalls, 1);
  assert.equal(x.calls.length, 1);
});

test('lost authorization is retained across restart; a matching reconciliation does not invent a room dispatch', async t => {
  let offered;
  const x = await setup(t, { authorizeFixture: async request => { offered = request; throw new Error('no reply'); } });
  x.activate();
  assert.equal((await x.run(await x.reserve())).status, 'unreconciled');
  assert.equal(x.read().settlement.pendingHoldStroops, '12');
  assert.equal(reconcile(x.read(), x.effects()).charges.unresolvedAuthorizationStroops, '12');
  assert.throws(() => x.adapter.prepare(x.operator, 'close'), /pending/);
  await x.restart();
  assert.throws(() => x.adapter.reconcileAuthorization(x.operator, { ...offered, cumulativeStroops: '13' }), /matching/);
  x.adapter.reconcileAuthorization(x.operator, offered);
  assert.throws(() => x.adapter.reconcileAuthorization(x.operator, offered), /No stopped/);
  assert.equal(x.read().settlement.authorizedStroops, '12');
  assert.equal(x.read().settlement.pendingHoldStroops, '0');
  assert.deepEqual(x.effects(), { schema: SCHEMA, source: SOURCE, scope: x.room.scope,
    allocationId: x.approval.funding.pins.releaseId, effects: [] });
  assert.equal(reconcile(x.read(), x.effects()).game.notSubmitted, 1);
});

test('Stop during authorization permits only the original result, not a paid room dispatch', async t => {
  const offered = deferred(), disposition = deferred();
  const x = await setup(t, { authorizeFixture: intent => { offered.resolve(intent); return disposition.promise; } });
  x.activate();
  const running = x.run(await x.reserve());
  let assertion;
  try {
    assertion = await reached(offered, running, 'authorization');
    x.adapter.stop(x.players[0]);
    assert.equal(x.read().settlement.pendingHoldStroops, '12');
  } finally {
    disposition.resolve(assertion);
  }
  assert.equal((await running).status, 'stopped');
  assert.equal(x.read().attempts[0].deliveryNote, 'stopped');
  assert.equal(x.read().attempts[0].submissionId, null);
  assert.deepEqual(x.room.recorded, []);
  assert.equal(reconcile(x.read(), x.effects()).charges.authorizedStroops, '12');
  assert.equal(await x.reserve(), null);
});

test('a recycled provider request identity cannot create another charge or room effect', async t => {
  const x = await setup(t, { gateway: index => ({ ...complete(index), requestId: 'same-request' }) });
  x.activate();
  assert.equal((await x.run(await x.reserve())).status, 'unknown');
  await x.room.acknowledge(x.room.recorded[0], 'applied');
  await x.room.next();
  assert.equal((await x.run(await x.reserve())).status, 'uncertain');
  const report = x.read();
  assert.equal(report.stopReason, 'duplicate-completion');
  assert.equal(report.attempts[1].requestGroupId, null);
  assert.equal(report.attempts[1].tariffStroops, null);
  assert.equal(x.room.recorded.length, 1);
  const outcome = reconcile(report, x.effects());
  assert.equal(outcome.charges.authorizedStroops, '12');
  assert.deepEqual(outcome.game, { accepted: 1, rejected: 0, unknown: 0, notSubmitted: 1 });
});

test('controller replacement does not sponsor a second attempt for the same seat decision', async t => {
  const x = await setup(t);
  x.activate();
  assert.equal((await x.run(await x.reserve())).status, 'unknown');
  await x.room.acknowledge(x.room.recorded[0], 'rejected');
  const prior = await x.room.binding(x.left);
  const replacement = await x.replaceLeft();
  const fresh = await x.room.binding(replacement);
  assert.equal(fresh.generation, prior.generation + 1);
  assert.equal(fresh.revision, prior.revision);
  assert.equal((await x.run(await x.reserve())).status, 'decision-used');
  assert.equal(x.calls.length, 1);
  assert.equal(reconcile(x.read(), x.effects()).charges.authorizedStroops, '12');
});

test('a pre-dispatch member mismatch cannot reserve or invoke the fixture', async t => {
  const x = await setup(t, { wrapClient: player => ({ memberId: 'another-member', scope: player.scope, request: player.request }) });
  x.activate();
  assert.deepEqual(await x.run(await x.reserve()), { status: 'denied' });
  assert.equal(x.calls.length, 0);
  assert.deepEqual(x.read().attempts, []);
});
