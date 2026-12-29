import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { verifyFleetCapture } from './audit/verify.mjs';
import { attestFleetCapture, FLEET_DISPATCH_VERSION, fleetDigest, openFleetDispatch } from './dispatch.mjs';
import { routeDigest } from '../routes/index.mjs';
import { openSponsorRouteDispatch, ROUTE_DISPATCH_VERSION } from '../routes/dispatch.mjs';

const version = FLEET_DISPATCH_VERSION;
const exercise = 'seasonal-badges';
const hash = byte => byte.repeat(32);
const costs = feeStroops => ({ assetStroops: '0', feeStroops, usdMicros: '0' });
const fixtureFactory = `00000001${hash('ab')}`;
const fixtureExecutables = { factory: hash('01'), classic: hash('02'), foil: hash('03'), verdict: hash('04') };

function fixture(t, { factory = fixtureFactory, executables = fixtureExecutables, feeCeiling = '9' } = {}) {
  const folder = mkdtempSync(join(tmpdir(), 'bagle-fleet-dispatch-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const path = join(folder, 'dispatch.sqlite');
  const policy = { version, source: 'synthetic-offline', exercise, network: 'offline', factory, executables,
    adapters: ['first', 'second'], ceilings: costs(feeCeiling) };
  const policyDigest = fleetDigest(policy);
  const config = adapterId => ({ path, policy, policyDigest, adapterId });
  const actors = { owner: {}, creator: {}, operator: {}, issuer: {}, reviewer: {}, signer: {}, feePayer: {}, auditor: {} };
  let now = 100;
  const open = adapterId => openFleetDispatch(config(adapterId), actors, () => now);
  function action(operation = 'activate', adapterId = 'first', releaseId = 7, fee = '5') {
    const activate = operation === 'activate';
    const epoch = activate ? 0 : 1;
    return { operation, releaseId, epoch, expectedActive: activate ? executables.classic : executables.foil,
      target: activate ? executables.foil : executables.classic, adapterId, costs: costs(fee),
      obligation: fleetDigest([factory, exercise, epoch, operation]) };
  }
  function grant(grantId, candidate, overrides = {}) {
    return { version, policyDigest, grantId, ownerDecision: 'fixture:local-review', issuedAt: 90, expiresAt: 110,
      revision: 'candidate-a', executableHash: executables.factory, parameterHash: fleetDigest(candidate),
      actions: [candidate], ...overrides };
  }
  function register(book, terms) {
    const { revision, executableHash, parameterHash, actions: [action] } = terms;
    const grantDigest = book.approve(actors.owner, { grant: terms, approvedDigest: fleetDigest(terms) });
    return { grantDigest, revision, executableHash, parameterHash, action };
  }
  function consent(book, request, roles = ['signer', 'feePayer', request.action.operation === 'activate' ? 'reviewer' : 'issuer']) {
    for (const role of roles) book.consent(actors[role], request);
    return request;
  }
  return { config, actors, open, action, grant, register, consent, tick: value => { now = value; } };
}

function observation(request, dispatch, changes = {}) {
  const { obligation, operation, releaseId, epoch, expectedActive, target } = request.action;
  return { obligation, dispatchId: dispatch.dispatchId, outcome: 'confirmed', actual: costs('2'), releaseId,
    evidenceDigest: hash(operation === 'activate' ? 'a1' : 'b1'), before: { epoch, tagHash: expectedActive },
    after: { epoch: epoch + 1, tagHash: target }, ...changes };
}

test('one factory activation survives a lost response without a resend or speculative rollback', t => {
  const { actors, open, action, grant, register, consent } = fixture(t);
  let activation, contender, rollback;
  {
    using first = open('first');
    using second = open('second');
    activation = consent(first, register(first, grant('activate', action())));
    contender = consent(second, register(second, grant('alias', action('activate', 'second', 8))));
    rollback = consent(second, register(second, grant('rollback', action('rollback', 'second'))));
    assert.throws(() => second.reserve(actors.operator, rollback), /confirmed activation/);
    assert.equal(second.read(actors.auditor, rollback.action.obligation), null);
    first.reserve(actors.operator, activation);
    assert.throws(() => second.reserve(actors.operator, contender), /already claimed/);
    first.dispatch(actors.operator, activation); // Lose the reply; recover from the durable record only.
  }
  using first = open('first');
  using second = open('second');
  const unknown = second.read(actors.auditor, activation.action.obligation);
  assert.equal(unknown.phase, 'unknown');
  assert.deepEqual(unknown.costs, costs('5'));
  assert.throws(() => first.dispatch(actors.operator, activation), /reservation or replay/);
  assert.throws(() => second.reserve(actors.operator, contender), /already claimed/);
  assert.throws(() => second.reserve(actors.operator, rollback), /confirmed activation/);
  const wrongRelease = second.attest(actors.auditor, observation(contender, unknown));
  assert.throws(() => second.reconcile(actors.operator, wrongRelease), /reviewed fleet action/);
  assert.deepEqual(first.read(actors.operator, activation.action.obligation), unknown);

  const exactActivation = second.attest(actors.auditor, observation(activation, unknown));
  assert.throws(() => first.reconcile(actors.operator, exactActivation), /independent attestation/);
  assert.equal(second.reconcile(actors.operator, exactActivation).phase, 'confirmed');
  assert.equal(second.reserve(actors.operator, rollback).phase, 'reserved');
  assert.equal(second.dispatch(actors.operator, rollback).phase, 'unknown');
});

test('exact synthetic policy and grant bytes cannot be substituted at reservation or dispatch', t => {
  const { config, actors, open, action, grant, register, consent } = fixture(t);
  const firstConfig = config('first');
  const reopen = policy => openFleetDispatch({ ...firstConfig, policy, policyDigest: fleetDigest(policy) }, actors);
  using first = open('first');
  assert.throws(() => openFleetDispatch(firstConfig, { ...actors, reviewer: actors.issuer }), /separate/);
  assert.throws(() => reopen({ ...firstConfig.policy, network: 'testnet' }), /invalid offline dispatch policy/);
  assert.throws(() => reopen({ ...firstConfig.policy, factory: `00000001${hash('ac')}` }), /different policy/);
  assert.throws(() => reopen({ ...firstConfig.policy, executables: { ...fixtureExecutables, verdict: hash('05') } }), /different policy/);
  assert.throws(() => reopen({ ...firstConfig.policy, executables: { ...fixtureExecutables, verdict: fixtureExecutables.factory } }),
    /invalid offline dispatch policy/);
  assert.throws(() => reopen({ ...firstConfig.policy, ceilings: { ...costs('9'), usdMicros: '1' } }), /invalid offline dispatch policy/);

  const wPolicy = { version: ROUTE_DISPATCH_VERSION, source: 'synthetic-offline', network: 'offline', exercise: 'w-routing',
    projectId: 'fixture:game', poolId: 'fixture:pool', epochId: 'fixture:reset', asset: 'fixture:native-sac',
    adapters: ['first'], ceilings: { assetStroops: '5', feeStroops: '3', usdMicros: '2' } };
  const { reviewer, issuer, ...sharedActors } = actors;
  assert.throws(() => openSponsorRouteDispatch({ ...firstConfig, policy: wPolicy, policyDigest: routeDigest(wPolicy) },
    { ...sharedActors, sponsors: new Map([['fixture:sponsor', {}]]) }), /different policy/);

  const terms = grant('activate', action());
  const invalid = edits => assert.throws(() => register(first, { ...terms, ...edits }), /invalid fixture grant/);
  invalid({ executableHash: fixtureExecutables.foil });
  invalid({ parameterHash: hash('05') });
  invalid({ runCount: 2 });
  invalid({ actions: [terms.actions[0], action('rollback')] });
  for (const edits of [{ epoch: 1 }, { target: fixtureExecutables.verdict }, { expectedActive: fixtureExecutables.foil },
    { releaseId: 0 }, { releaseId: 0x1_0000_0000 }, { obligation: hash('44') }, { costs: { ...costs('5'), assetStroops: '1' } }]) {
    const changed = { ...terms.actions[0], ...edits };
    invalid({ actions: [changed], parameterHash: fleetDigest(changed) });
  }

  const request = register(first, terms);
  consent(first, request, ['signer', 'feePayer']);
  assert.throws(() => first.consent(actors.issuer, request), /wrong consent principal/);
  assert.throws(() => first.reserve(actors.operator, request), /separate exact/);
  assert.equal(first.read(actors.auditor, request.action.obligation), null);
  consent(first, request, ['reviewer']);
  assert.equal(first.reserve(actors.operator, request).phase, 'reserved');
  for (const edits of [{ grantDigest: hash('77') }, { revision: 'other' }, { executableHash: fixtureExecutables.foil },
    { parameterHash: hash('05') }, { action: { ...request.action, target: fixtureExecutables.verdict } }]) {
    assert.throws(() => first.dispatch(actors.operator, { ...request, ...edits }), /owner approval|reviewed/);
  }
  assert.equal(first.read(actors.auditor, request.action.obligation).phase, 'reserved');
});

test('a refused expired dispatch persists the time floor, and issuer Stop beats an unsent reservation', t => {
  const expired = fixture(t);
  let pending;
  {
    using book = expired.open('first');
    pending = expired.consent(book, expired.register(book, expired.grant('expired', expired.action())));
    book.reserve(expired.actors.operator, pending);
    expired.tick(110);
    assert.throws(() => book.dispatch(expired.actors.operator, pending), /approval is not current/);
  }
  expired.tick(100);
  using reopened = expired.open('first');
  assert.equal(reopened.read(expired.actors.auditor, pending.action.obligation).phase, 'expired');
  assert.throws(() => reopened.dispatch(expired.actors.operator, pending), /approval is not current/);

  const { open, actors, action, grant, register, consent } = fixture(t, { feeCeiling: '4' });
  using first = open('first');
  using second = open('second');
  const overCap = consent(second, register(second, grant('over-cap', action('activate', 'second'))));
  assert.throws(() => second.reserve(actors.operator, overCap), /aggregate/);
  assert.equal(second.read(actors.auditor, overCap.action.obligation), null);
  const waiting = consent(first, register(first, grant('affordable', action('activate', 'first', 7, '4'))));
  first.reserve(actors.operator, waiting);
  assert.throws(() => second.stop(actors.reviewer), /wrong principal/);
  second.stop(actors.issuer);
  assert.throws(() => first.dispatch(actors.operator, waiting), /stopped/);
  assert.equal(second.read(actors.auditor, waiting.action.obligation).phase, 'stopped');
});

test('an unchanged independent cut can retain a simulated fee but cannot grant a resend or rollback', t => {
  const { open, actors, action, grant, register, consent } = fixture(t);
  using book = open('first');
  const activation = consent(book, register(book, grant('activate', action())));
  book.reserve(actors.operator, activation);
  const unknown = book.dispatch(actors.operator, activation);
  const unchanged = observation(activation, unknown, { outcome: 'not-applied' });
  assert.throws(() => book.attest(actors.operator, unchanged), /wrong principal/);
  const wrongCut = book.attest(actors.auditor, unchanged); // The supplied cut changed despite the reported outcome.
  assert.throws(() => book.reconcile(actors.operator, wrongCut), /reviewed fleet action/);
  assert.equal(book.read(actors.auditor, unknown.obligation).phase, 'unknown');
  const attested = book.attest(actors.auditor, { ...unchanged, after: unchanged.before });
  const result = book.reconcile(actors.operator, attested);
  assert.equal(result.phase, 'not-applied');
  assert.deepEqual(result.costs, costs('2'));
  assert.throws(() => book.dispatch(actors.operator, activation), /reservation or replay/);
  const retry = consent(book, register(book, grant('retry', action())));
  assert.throws(() => book.reserve(actors.operator, retry), /already claimed/);
  const rollback = consent(book, register(book, grant('rollback', action('rollback'))));
  assert.throws(() => book.reserve(actors.operator, rollback), /confirmed activation/);
});

const capturePath = process.env.BAGLE_FLEET_AUDIT_OUT;
const captureOptions = { skip: !capturePath && 'capture the all-Wasm exercise first; see platform/fleet/audit/README.md' };
const files = {
  factory: process.env.BAGLE_FLEET_TEST_WASM,
  classic: process.env.BAGLE_BADGE_V1_TEST_WASM,
  foil: process.env.BAGLE_BADGE_V2_TEST_WASM,
  verdict: process.env.BAGLE_VERDICT_TEST_WASM,
};

test('all-Wasm evidence corroborates the exact stored activation and separately approved rollback', captureOptions, t => {
  const capture = JSON.parse(readFileSync(capturePath, 'utf8'));
  const report = verifyFleetCapture(capture, files);
  assert.equal(report.mode, 'all-wasm');
  assert.equal(report.testnet, 'not-verified');
  assert.equal(report.operation, 'held');
  assert.deepEqual(['before', 'updated', 'rolledBack'].map(phase => capture.snapshots[phase].epoch), [0, 1, 2]);
  const { open, actors, action, grant, register, consent } = fixture(t, {
    factory: capture.factory, executables: capture.executables, feeCeiling: '6',
  });
  using first = open('first');
  using second = open('second');
  const activation = consent(first, register(first, grant('activate', action())));
  const reserved = first.reserve(actors.operator, activation);
  const activationInput = { request: activation, dispatchId: reserved.dispatchId, actual: costs('2'), observation: capture, files };
  assert.throws(() => attestFleetCapture(second, actors.auditor, activationInput), /unknown dispatch/);
  const activated = first.dispatch(actors.operator, activation);
  const tampered = structuredClone(capture);
  tampered.snapshots.updated.issuers.a.inventory.summer = false;
  assert.throws(() => attestFleetCapture(second, actors.auditor, { ...activationInput, observation: tampered }), /inventory/);
  assert.throws(() => attestFleetCapture(second, actors.auditor, { ...activationInput, dispatchId: hash('ef') }), /reviewed dispatch/);
  assert.throws(() => attestFleetCapture(second, actors.auditor, {
    ...activationInput, request: { ...activation, revision: 'other' },
  }), /reviewed candidate/);

  const foreignFactory = `00000001${hash(capture.factory === fixtureFactory ? 'ac' : 'ab')}`;
  const foreign = fixture(t, { factory: foreignFactory, executables: capture.executables });
  using foreignBook = foreign.open('first');
  assert.throws(() => attestFleetCapture(foreignBook, foreign.actors.auditor, activationInput), /bound policy/);
  const foreignPin = capture.executables.verdict === hash('ef') ? hash('fe') : hash('ef');
  const foreignVerifier = fixture(t, { factory: capture.factory, executables: { ...capture.executables, verdict: foreignPin } });
  using foreignVerifierBook = foreignVerifier.open('first');
  assert.throws(() => attestFleetCapture(foreignVerifierBook, foreignVerifier.actors.auditor, activationInput), /bound policy/);
  assert.deepEqual(second.read(actors.auditor, activated.obligation), activated);
  const confirmation = attestFleetCapture(second, actors.auditor, activationInput);
  const confirmed = second.reconcile(actors.operator, confirmation);
  assert.equal(confirmed.phase, 'confirmed');
  assert.deepEqual(confirmed.costs, costs('2'));

  const wrongRelease = consent(second, register(second, grant('other-release', action('rollback', 'second', 8, '4'))));
  assert.throws(() => second.reserve(actors.operator, wrongRelease), /same release/);
  const tooMuch = consent(second, register(second, grant('too-much', action('rollback', 'second', 7, '5'))));
  assert.throws(() => second.reserve(actors.operator, tooMuch), /aggregate/);
  const rollback = register(second, grant('rollback', action('rollback', 'second', 7, '4')));
  consent(second, rollback, ['signer', 'feePayer']);
  assert.throws(() => second.consent(actors.reviewer, rollback), /wrong consent principal/);
  assert.throws(() => second.reserve(actors.operator, rollback), /separate exact/);
  assert.equal(second.read(actors.auditor, rollback.action.obligation), null);
  consent(second, rollback, ['issuer']);
  second.reserve(actors.operator, rollback);
  const rolledBack = second.dispatch(actors.operator, rollback);
  const rollbackInput = { request: rollback, dispatchId: rolledBack.dispatchId, actual: costs('3'), observation: capture, files };
  const settled = first.reconcile(actors.operator, attestFleetCapture(first, actors.auditor, rollbackInput));
  assert.equal(settled.phase, 'confirmed');
  assert.deepEqual(settled.costs, costs('3'));
  assert.notEqual(settled.evidenceDigest, confirmed.evidenceDigest);
  assert.throws(() => second.dispatch(actors.operator, rollback), /reservation or replay/);
  assert.throws(() => attestFleetCapture(first, actors.auditor, rollbackInput), /unknown dispatch/);
});
