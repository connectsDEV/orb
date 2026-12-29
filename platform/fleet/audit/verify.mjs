import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const source = 'offline-soroban-host';
const contract = /^00000001[\da-f]{64}$/;
const account = /^0000000000000000[\da-f]{64}$/;
const digest = /^[\da-f]{64}$/;
const tag = 'seasonal-badges';

function match(value, pattern, label) {
  assert.equal(typeof value, 'string', label);
  assert.match(value, pattern, label);
}

function wasm(path) {
  const bytes = readFileSync(path);
  assert.ok(bytes.length > 8 && bytes.subarray(0, 8).equals(Buffer.from('0061736d01000000', 'hex')), `${path}: expected Wasm`);
  return createHash('sha256').update(bytes).digest('hex');
}

function issuer(observation, identity, expected, label) {
  const { id, project, creator, executable, resolved, presentation, inventory } = observation;
  assert.deepEqual({ id, project, creator }, identity, `${label}: issuer identity`);
  assert.deepEqual(executable, expected.executable, `${label}: raw executable`);
  assert.equal(resolved, expected.hash, `${label}: resolved executable`);
  assert.deepEqual(presentation, { schema: 1, version: expected.version, finish: expected.finish }, `${label}: presentation`);
  assert.deepEqual(inventory, expected.inventory, `${label}: inventory`);
}

function payment(baseline) {
  match(baseline.asset, contract, 'payment asset');
  const parties = ['payer', 'author', 'artist'];
  for (const role of parties) {
    match(baseline[role]?.id, account, `${role}: account`);
    match(baseline[role].stroops, /^(0|[1-9]\d*)$/, `${role}: nonnegative integer stroops`);
  }
  assert.equal(new Set(parties.map(role => baseline[role].id)).size, parties.length, 'distinct payment accounts');
}

function settlement(before, after) {
  const settled = { asset: before.asset };
  for (const [role, delta] of [['payer', -100_000n], ['author', 80_000n], ['artist', 20_000n]]) {
    const balance = BigInt(before[role].stroops) + delta;
    assert.ok(balance >= 0n, `${role}: sufficient control balance`);
    settled[role] = { id: before[role].id, stroops: balance.toString() };
  }
  assert.deepEqual(after, settled, 'existing match settles once to the original recipients after rollback');
}

const inventory = (spring, summer, other, equipped) => ({ spring, summer, other, equipped });

// Checks consistency with the local artifacts, not origin, operator authority or ledger inclusion.
export function verifyFleetCapture(observation, files) {
  assert.equal(observation.format, 'bagle/fleet-host-observations/v1', 'capture format');
  assert.equal(observation.source, source, 'only local Soroban host observations are supported');
  assert.equal(observation.protocol, 30, 'host protocol');
  const factory = files.factory === undefined ? null : wasm(files.factory);
  const classic = wasm(files.classic);
  const foil = wasm(files.foil);
  const verdict = wasm(files.verdict);
  assert.equal(new Set([classic, foil, verdict, ...(factory ? [factory] : [])]).size, factory ? 4 : 3, 'distinct executable artifacts');
  assert.deepEqual(observation.executables, { factory, classic, foil, verdict }, 'host executable hashes must match the local Wasms');
  match(observation.factory, contract, 'factory identity');
  match(observation.player, contract, 'inventory subject');
  const { before, unauthorized, updated, rolledBack } = observation.snapshots;
  const identity = ({ id, project, creator }) => ({ id, project, creator });
  const a = identity(before.issuers.a);
  const b = identity(before.issuers.b);
  const pinned = identity(before.issuers.pinned);
  const late = identity(updated.issuers.late);
  for (const [role, value] of Object.entries({ a, b, pinned, late })) {
    match(value.id, contract, `${role}: instance identity`);
    match(value.project, digest, `${role}: project`);
    match(value.creator, contract, `${role}: creator identity`);
  }
  assert.notEqual(a.project, b.project, 'two different enrolled projects');
  assert.notEqual(a.creator, b.creator, 'two different creators');
  assert.deepEqual([pinned.project, pinned.creator], [a.project, a.creator], 'pinned control matches project A');
  assert.deepEqual([late.project, late.creator], [b.project, b.creator], 'late enrollment belongs to project B');

  const controls = before.controls;
  match(controls.verifier.id, contract, 'verifier identity');
  payment(controls.payment);
  const ids = [a.id, b.id, pinned.id, late.id, observation.factory, observation.player, controls.verifier.id, controls.payment.asset];
  assert.equal(new Set(ids).size, ids.length, 'distinct instances, factory, inventory subject, verifier and payment asset');
  match(controls.verifier.configuration, digest, 'pinned verifier configuration');
  assert.equal(controls.verifier.executable, verdict, 'control verifier has its own immutable Wasm');
  assert.equal(controls.verifier.accepted, true, 'existing sealed verdict is accepted');
  assert.equal(controls.verifier.changedOutcomeAccepted, false, 'changed outcome must be rejected');
  match(controls.activeRules.sealedMatch, digest, 'sealed game rules and match data');
  assert.equal(controls.activeRules.outcome, 2, 'known public outcome of the #121 sealed verdict fixture');

  const external = { owner: observation.factory, tag };
  const oldRelease = { hash: classic, version: 1, finish: 'classic', executable: external };
  const newRelease = { hash: foil, version: 2, finish: 'foil', executable: external };
  const pinnedState = { ...oldRelease, executable: { hash: classic }, inventory: inventory(true, false, false, 'spring') };
  const check = (snapshot, phase, epoch, release, written) => {
    assert.deepEqual(Object.keys(snapshot.issuers).sort(), ['a', 'b', 'late', 'pinned'], `${phase}: exact issuer set`);
    assert.equal(snapshot.epoch, epoch, `${phase}: epoch`);
    assert.equal(snapshot.tagHash, release.hash, `${phase}: tag hash`);
    assert.deepEqual(snapshot.release, { hash: release.hash, version: release.version }, `${phase}: active release`);
    assert.deepEqual(snapshot.controls, controls, `${phase}: active rules, payment and verifier controls must be present and unchanged`);
    const equipped = written ? 'summer' : 'spring';
    for (const [role, original, other] of [['a', a, false], ['b', b, true]]) {
      issuer(snapshot.issuers[role], original, { ...release, inventory: inventory(true, written, other, equipped) }, `${phase}: ${role}`);
    }
    issuer(snapshot.issuers.pinned, pinned, pinnedState, `${phase}: pinned`);
    if (written) {
      issuer(snapshot.issuers.late, late, { ...release, inventory: inventory(false, true, false, 'summer') }, `${phase}: late`);
    } else {
      assert.equal(snapshot.issuers.late, null, `${phase}: no late enrollment yet`);
    }
  };
  check(before, 'before', 0, oldRelease, false);
  check(unauthorized, 'unauthorized', 0, oldRelease, false);
  assert.deepEqual(observation.unauthorizedActivation, { principal: a.creator, candidate: foil, result: 'denied' },
    'otherwise eligible release denied for the wrong principal');
  issuer(observation.lateAtEnrollment, late, { ...newRelease, inventory: inventory(false, false, false, null) }, 'late at enrollment');
  check(updated, 'updated', 1, newRelease, true);
  check(rolledBack, 'rolled back', 2, oldRelease, true);
  assert.deepEqual(observation.priorEquipsAfterRollback, { a: 'spring', b: 'spring' }, 'both enrolled issuers can equip old inventory after rollback');
  settlement(controls.payment, observation.settledBalances);

  return { source, mode: factory === null ? 'native-factory' : 'all-wasm', comparison: 'matched', testnet: 'not-verified', operation: 'held' };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  if (args.length < 4 || args.length > 5 || args.some(arg => arg.startsWith('--'))) {
    console.error('Usage: node platform/fleet/audit/verify.mjs <capture.json> <classic.wasm> <foil.wasm> <verdict.wasm> [factory.wasm]');
    process.exitCode = 2;
  } else {
    const [path, classic, foil, verdict, factory] = args;
    try {
      console.log(JSON.stringify(verifyFleetCapture(JSON.parse(readFileSync(path, 'utf8')), { classic, foil, verdict, factory })));
    } catch (error) {
      console.error(`Fleet observation denied: ${error.message}`);
      process.exitCode = 1;
    }
  }
}
