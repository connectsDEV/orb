import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyFleetCapture } from './verify.mjs';

const capturePath = process.env.BAGLE_FLEET_AUDIT_OUT;
const options = { skip: !capturePath && 'capture the #121 exercise first; see platform/fleet/audit/README.md' };
const files = {
  classic: process.env.BAGLE_BADGE_V1_TEST_WASM,
  foil: process.env.BAGLE_BADGE_V2_TEST_WASM,
  verdict: process.env.BAGLE_VERDICT_TEST_WASM,
  factory: process.env.BAGLE_FLEET_TEST_WASM,
};

test('independently compares a captured fleet release and rollback against local Wasms', options, () => {
  const capture = JSON.parse(readFileSync(capturePath, 'utf8'));
  assert.equal(verifyFleetCapture(capture, files).comparison, 'matched');
  assert.throws(() => verifyFleetCapture(capture, { ...files, classic: files.foil, foil: files.classic }), /host executable hashes/);
});

test('refuses changed or missing observations even when the artifact hashes match', options, () => {
  const capture = JSON.parse(readFileSync(capturePath, 'utf8'));
  const denies = (change, message) => {
    const changed = structuredClone(capture);
    change(changed);
    assert.throws(() => verifyFleetCapture(changed, files), message);
  };
  denies(report => { report.source = 'testnet'; }, /only local/);
  denies(report => { delete report.unauthorizedActivation; }, /wrong principal/);
  denies(report => { report.snapshots.unauthorized.issuers.b.resolved = report.executables.foil; }, /unauthorized: b: resolved executable/);
  denies(report => { report.lateAtEnrollment.presentation.version = 1; }, /late at enrollment: presentation/);
  denies(report => { report.snapshots.rolledBack.issuers.a.inventory.spring = false; }, /rolled back: a: inventory/);
  denies(report => { report.snapshots.rolledBack.issuers.a.inventory.equipped = null; }, /rolled back: a: inventory/);
  denies(report => { report.snapshots.updated.issuers.pinned.resolved = report.executables.foil; }, /updated: pinned: resolved executable/);
  denies(report => {
    const additional = { ...report.snapshots.before.issuers.a, id: `00000001${'e'.repeat(64)}` };
    for (const snapshot of Object.values(report.snapshots)) snapshot.issuers.c = additional;
  }, /exact issuer set/);
  denies(report => { delete report.snapshots.before.controls.verifier.changedOutcomeAccepted; }, /changed outcome must be rejected/);
  denies(report => { report.snapshots.rolledBack.controls.activeRules.outcome = 3; }, /rolled back: active rules/);
  denies(report => { delete report.snapshots.updated.controls.payment; }, /updated: active rules, payment and verifier/);
  const { issuers, controls } = capture.snapshots.before;
  for (const asset of [controls.verifier.id, issuers.a.creator, issuers.b.creator]) {
    denies(report => {
      for (const snapshot of Object.values(report.snapshots)) snapshot.controls.payment.asset = asset;
      report.settledBalances.asset = asset;
    }, /distinct .* verifier and payment asset/);
  }
  denies(report => { report.settledBalances.artist.stroops = '0'; }, /settles once to the original recipients/);
});
