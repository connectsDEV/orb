import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { routeDigest } from '@bagle/sponsor-routes';
import { openSponsorRouteDispatch, ROUTE_DISPATCH_VERSION } from '@bagle/sponsor-routes/dispatch';

const amount = (assetStroops, feeStroops, usdMicros) => ({ assetStroops, feeStroops, usdMicros });
const version = ROUTE_DISPATCH_VERSION;
const sponsorA = 'fixture:sponsor-a', sponsorB = 'fixture:sponsor-b';
const principals = () => ({ owner: {}, creator: {}, operator: {}, signer: {}, feePayer: {}, auditor: {},
  sponsors: new Map([[sponsorA, {}], [sponsorB, {}]]) });
const action = (id, adapterId, costs = amount('6', '3', '4'), sponsorId = sponsorA) => ({
  obligation: id.repeat(16), operation: 'release', routeId: sponsorId === sponsorA ? '0' : '1', sponsorId,
  account: 'fixture:release-authority', feeAccount: 'fixture:fee-account', recipient: 'fixture:campaign-treasury', adapterId, costs,
});

function fixture(t, ceilings = amount('10', '5', '6'), clock) {
  const folder = mkdtempSync(join(tmpdir(), 'bagle-route-dispatch-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const path = join(folder, 'dispatch.sqlite');
  const policy = { version, source: 'synthetic-offline', exercise: 'w-routing', network: 'offline', projectId: 'fixture:game',
    poolId: 'fixture:pool', epochId: 'fixture:reset', asset: 'fixture:native-sac', adapters: ['first', 'second'], ceilings };
  const policyDigest = routeDigest(policy);
  const config = adapterId => ({ path, policy, policyDigest, adapterId });
  const actors = principals();
  const open = adapterId => openSponsorRouteDispatch(config(adapterId), actors, clock);
  const grant = (grantId, actions, overrides = {}) => ({ version, policyDigest, grantId, ownerDecision: 'fixture:local-review',
    issuedAt: 1, expiresAt: Number.MAX_SAFE_INTEGER, revision: 'candidate-a', executableHash: 'a1'.repeat(32),
    parameterHash: 'ab'.repeat(32), actions, ...overrides });
  function register(sdk, terms) {
    const { revision, executableHash, parameterHash, actions } = terms;
    const grantDigest = sdk.approve(actors.owner, { grant: terms, approvedDigest: routeDigest(terms) });
    return actions.map(action => ({ grantDigest, revision, executableHash, parameterHash, action }));
  }
  function consent(sdk, request) {
    for (const actor of [actors.sponsors.get(request.action.sponsorId), actors.signer, actors.feePayer]) sdk.consent(actor, request);
    return request;
  }
  return { open, actors, config, grant, register, consent };
}

async function race(config, requests, denial) {
  const workers = requests.map(request => new Worker(new URL(import.meta.url), {
    workerData: { config: config(request.action.adapterId), request, denial },
  }));
  try {
    const ready = workers.map(worker => once(worker, 'message'));
    assert.deepEqual(await Promise.all(ready), [['ready'], ['ready']]);
    const results = workers.map(worker => once(worker, 'message'));
    const exits = workers.map(worker => once(worker, 'exit'));
    for (const worker of workers) worker.postMessage('race');
    assert.deepEqual((await Promise.all(results)).flat().sort(), [false, true]);
    assert.deepEqual(await Promise.all(exits), [[0], [0]]);
  } finally {
    await Promise.all(workers.map(worker => worker.terminate()));
  }
}

if (!isMainThread) {
  const actors = principals();
  using sdk = openSponsorRouteDispatch(workerData.config, actors);
  parentPort.postMessage('ready');
  await once(parentPort, 'message');
  let won = false;
  try {
    sdk.reserve(actors.operator, workerData.request);
    // Ignore the response completely. The durable unknown, not a reply, is the only recovery input.
    sdk.dispatch(actors.operator, workerData.request);
    won = true;
  } catch (error) {
    assert.match(error.message, workerData.denial);
  }
  parentPort.postMessage(won);
} else {
  test('two grants on independent adapters race one obligation; a lost reply retains all three ceilings after restart', async t => {
    const { open, actors, config, grant, register, consent } = fixture(t);
    const contenders = [];
    {
      using first = open('first');
      using second = open('second');
      const [a] = register(first, grant('a', [action('10', 'first')]));
      const [b] = register(second, grant('b', [action('10', 'second')]));
      contenders.push(consent(first, a), consent(second, b));
    }
    await race(config, contenders, /obligation already claimed/);

    using restarted = open('second');
    const unknown = restarted.read(actors.auditor, '10'.repeat(16));
    assert.equal(unknown.phase, 'unknown');
    assert.deepEqual(unknown.costs, amount('6', '3', '4'));
    const [asset, fee, usd, fits] = register(restarted, grant('independent-sponsor', [
      action('11', 'second', amount('5', '1', '1'), sponsorB), action('12', 'second', amount('1', '3', '1'), sponsorB),
      action('13', 'second', amount('1', '1', '3'), sponsorB), action('14', 'second', amount('4', '2', '2'), sponsorB),
    ]));
    for (const request of [asset, fee, usd]) {
      consent(restarted, request);
      assert.throws(() => restarted.reserve(actors.operator, request), /aggregate/);
    }
    assert.equal(restarted.reserve(actors.operator, consent(restarted, fits)).phase, 'reserved');
    const winningRequest = contenders.find(request => request.grantDigest === unknown.grantDigest);
    using winningAdapter = open(winningRequest.action.adapterId);
    assert.throws(() => winningAdapter.dispatch(actors.operator, winningRequest), /reservation or replay/);
    const observation = { obligation: unknown.obligation, dispatchId: unknown.dispatchId, outcome: 'not-applied',
      evidenceDigest: '7b'.repeat(32), actual: amount('0', '2', '3') };
    assert.throws(() => restarted.attest(actors.operator, observation), /principal/);
    const attestation = restarted.attest(actors.auditor, observation);
    assert.throws(() => restarted.reconcile(actors.auditor, attestation), /principal/);
    assert.throws(() => restarted.reconcile(actors.operator, observation), /independent attestation/);
    assert.equal(restarted.read(actors.auditor, unknown.obligation).phase, 'unknown');
    const [tooSoon] = register(restarted, grant('after-reconciliation', [action('15', 'second', amount('6', '1', '1'), sponsorB)]));
    consent(restarted, tooSoon);
    assert.throws(() => restarted.reserve(actors.operator, tooSoon), /aggregate/);
    const result = restarted.reconcile(actors.operator, attestation);
    assert.deepEqual(result.costs, amount('0', '2', '3'));
    assert.equal(restarted.reserve(actors.operator, tooSoon).phase, 'reserved');
    assert.throws(() => winningAdapter.dispatch(actors.operator, winningRequest), /reservation or replay/);
  });

  test('concurrent distinct affordable releases cannot jointly exceed the fixture limit', async t => {
    const { open, actors, config, grant, register, consent } = fixture(t);
    const contenders = [];
    {
      using first = open('first');
      using second = open('second');
      const [a] = register(first, grant('remaining-a', [action('16', 'first', amount('5', '3', '1'))]));
      const [b] = register(second, grant('remaining-b', [action('17', 'second', amount('5', '3', '1'), sponsorB)]));
      contenders.push(consent(first, a), consent(second, b));
    }
    // Both asset amounts would fit together, but their combined fees exceed the shared ceiling.
    await race(config, contenders, /aggregate/);
    using restarted = open('first');
    assert.deepEqual(contenders.map(({ action }) => restarted.read(actors.auditor, action.obligation)?.phase ?? 'unclaimed').sort(),
      ['unclaimed', 'unknown']);
  });

  test('Stop between reservation and simulated send cancels it, not a previously unknown dispatch or an independent sponsor', t => {
    const { open, actors, grant, register, consent } = fixture(t, amount('40', '20', '20'));
    using first = open('first');
    using second = open('second');
    const [sent, pending, independent] = register(first, grant('three-runs', [action('20', 'first'), action('21', 'second'),
      action('22', 'second', undefined, sponsorB)], { runCount: 3 }));
    first.reserve(actors.operator, consent(first, sent));
    const unknown = first.dispatch(actors.operator, sent);
    second.reserve(actors.operator, consent(second, pending));
    second.reserve(actors.operator, consent(second, independent));
    first.stop(actors.sponsors.get(sponsorA));
    using restarted = open('second');
    assert.equal(restarted.read(actors.auditor, pending.action.obligation).phase, 'stopped');
    assert.throws(() => restarted.dispatch(actors.operator, pending), /stopped/);
    assert.equal(restarted.dispatch(actors.operator, independent).phase, 'unknown');
    const observation = { obligation: unknown.obligation, dispatchId: unknown.dispatchId, outcome: 'confirmed',
      evidenceDigest: '8b'.repeat(32), actual: amount('6', '1', '0') };
    const wrongObligation = restarted.attest(actors.auditor, { ...observation, obligation: pending.action.obligation });
    assert.throws(() => restarted.reconcile(actors.operator, wrongObligation), /unknown dispatch/);
    const attestation = restarted.attest(actors.auditor, observation);
    assert.throws(() => first.reconcile(actors.operator, attestation), /independent attestation/);
    assert.equal(restarted.reconcile(actors.operator, attestation).phase, 'confirmed');
    assert.throws(() => restarted.reconcile(actors.operator, attestation), /unknown dispatch/);
  });

  test('fee payer Stop prevents an unsent reservation across adapters, but preserves earlier unknowns', t => {
    const { open, actors, grant, register, consent } = fixture(t, amount('40', '20', '20'));
    using first = open('first');
    using second = open('second');
    const [sent, pending] = register(first, grant('fee-payer-stop', [action('28', 'first'),
      action('29', 'second', undefined, sponsorB)], { runCount: 2 }));
    first.reserve(actors.operator, consent(first, sent));
    const earlier = first.dispatch(actors.operator, sent);
    second.reserve(actors.operator, consent(second, pending));
    second.stop(actors.feePayer);
    using restarted = open('second');
    assert.throws(() => restarted.dispatch(actors.operator, pending), /stopped/);
    assert.equal(restarted.read(actors.auditor, pending.action.obligation).phase, 'stopped');
    const unknown = restarted.read(actors.auditor, sent.action.obligation);
    assert.deepEqual(unknown, earlier);
    const attestation = restarted.attest(actors.auditor, { obligation: unknown.obligation, dispatchId: unknown.dispatchId,
      outcome: 'confirmed', evidenceDigest: 'f3'.repeat(32), actual: amount('6', '1', '1') });
    assert.equal(restarted.reconcile(actors.operator, attestation).phase, 'confirmed');
  });

  test('operator recovery makes observed expiry survive restart and clock rollback without granting the auditor writes', t => {
    let now = 100;
    const { open, actors, grant, register, consent } = fixture(t, undefined, () => now);
    let request;
    {
      using sdk = open('first');
      [request] = register(sdk, grant('expiring', [action('2a', 'first')], { issuedAt: 90, expiresAt: 110 }));
      sdk.reserve(actors.operator, consent(sdk, request));
      now = 110;
      assert.equal(sdk.read(actors.auditor, request.action.obligation).phase, 'expired');
      now = 105;
      assert.equal(sdk.read(actors.operator, request.action.obligation).phase, 'reserved');
      now = 110;
      assert.equal(sdk.read(actors.operator, request.action.obligation).phase, 'expired');
    }
    now = 105;
    using recovered = open('first');
    assert.throws(() => recovered.dispatch(actors.operator, request), /approval is not current/);
    assert.equal(recovered.read(actors.auditor, request.action.obligation).phase, 'expired');
  });

  test('exact approval, separate consent and default single use reject substitutions before dispatch', t => {
    const { config, open, actors, grant, register, consent } = fixture(t, amount('40', '20', '20'));
    using first = open('first');
    using second = open('second');
    assert.throws(() => openSponsorRouteDispatch(config('first'), { ...actors, signer: actors.operator }), /separate/);
    const foreignPolicy = { ...config('first').policy, exercise: 'other' };
    assert.throws(() => openSponsorRouteDispatch({ ...config('first'), policy: foreignPolicy, policyDigest: routeDigest(foreignPolicy) }, actors), /policy/);
    const terms = grant('two-candidates-one-run', [action('30', 'first'), action('31', 'second')]);
    assert.throws(() => first.approve(actors.operator, { grant: terms, approvedDigest: routeDigest(terms) }), /principal/);
    const expired = grant('expired', [action('33', 'first')], { expiresAt: 2 });
    assert.throws(() => first.approve(actors.owner, { grant: expired, approvedDigest: routeDigest(expired) }), /not current/);
    const outOfScope = { ...terms, policyDigest: 'fd'.repeat(32) };
    assert.throws(() => first.approve(actors.owner, { grant: outOfScope, approvedDigest: routeDigest(outOfScope) }), /invalid fixture grant/);
    const [a, b] = register(first, terms);
    assert.throws(() => first.reserve(actors.operator, a), /separate exact/);
    assert.throws(() => first.consent(actors.sponsors.get(sponsorB), a), /principal/);
    assert.throws(() => first.consent(actors.creator, a), /principal/);
    consent(first, a);
    first.reserve(actors.operator, a);
    assert.throws(() => first.dispatch(actors.signer, a), /principal/);
    assert.throws(() => second.dispatch(actors.operator, a), /reviewed adapter/);
    assert.throws(() => first.dispatch(actors.operator, { ...a, executableHash: '03'.repeat(32) }), /candidate/);
    assert.throws(() => first.dispatch(actors.operator, { ...a, parameterHash: '04'.repeat(32) }), /candidate/);
    for (const field of ['account', 'feeAccount', 'recipient']) {
      assert.throws(() => first.dispatch(actors.operator, { ...a, action: { ...a.action, [field]: 'fixture:another-lane' } }), /reviewed adapter/);
    }
    assert.throws(() => first.dispatch(actors.operator, { ...a, grantDigest: '08'.repeat(32) }), /owner approval/);
    assert.equal(first.dispatch(actors.operator, a).phase, 'unknown');
    consent(second, b);
    assert.throws(() => second.reserve(actors.operator, b), /run count/);
    const [pending] = register(first, grant('revoked', [action('32', 'first')]));
    first.reserve(actors.operator, consent(first, pending));
    second.revoke(actors.owner, pending.grantDigest);
    assert.throws(() => first.dispatch(actors.operator, pending), /no current owner approval/);
    assert.equal(first.read(actors.auditor, pending.action.obligation).phase, 'revoked');
    assert.equal(second.read(actors.auditor, a.action.obligation).phase, 'unknown');
    const [separate] = register(second, grant('unaffected', [action('34', 'second')]));
    second.reserve(actors.operator, consent(second, separate));
    assert.equal(second.dispatch(actors.operator, separate).phase, 'unknown');
  });
}
