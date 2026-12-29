import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { practice } from './local.mjs';
import { choose, reference } from './policy/index.mjs';

const accept = grant => grant.id;

test('unknown policy references and reusing the previous handoff decision fail closed', async () => {
  await assert.rejects(practice({ policyRef: '@bagle/practice-policy@latest', consent: accept }), /Unsupported policy/);
  let previous;
  function replay(grant) {
    previous ??= grant.id;
    return previous;
  }
  await assert.rejects(practice({ policyRef: reference, consent: replay }), /Consent refused for human/);
});

test('the pinned strategy protects a locked lead, contests a reachable tie and abstains without authority', () => {
  const projection = { public: { position: 2, turn: 15 }, choices: ['push', 'hold'], authority: { seatId: 'L' } };
  assert.equal(choose(projection), 'hold');
  assert.equal(choose({ ...projection, public: { position: 3, turn: 15 } }), 'push');
  assert.equal(choose({ ...projection, authority: null }), null);
  assert.equal(choose({ ...projection, choices: [] }), null);
});

test('refusing the second inference preserves the first authorization and original recovery inputs', async t => {
  const { practiceDirectory } = await import('./synthetic.mjs');
  const { digest } = await import('../sponsor/index.mjs');
  const { reconcile } = await import('../sponsor/reconcile.mjs');
  let directory, offers = 0;
  t.after(() => { if (directory) rmSync(directory, { recursive: true, force: true }); });
  await assert.rejects(practice({ policyRef: reference, synthetic: true, consent(grant) {
    directory ??= practiceDirectory(grant.roomId);
    if (grant.controller === 'synthetic-inference' && ++offers === 2) return null;
    return grant.id;
  } }), /Consent refused for synthetic-inference/);
  const read = name => JSON.parse(readFileSync(join(directory, name), 'utf8'));
  const { approval, approvedDigest, captures } = read('recovery.json');
  const { report, effects } = read('evidence.json');
  assert.equal(digest(approval), approvedDigest);
  assert.deepEqual(approval.scope, report.scope);
  assert.equal(digest(captures.close), approval.stages.close);
  assert.equal(digest(captures.refund), approval.stages.refund);
  const { charges, game } = reconcile(report, effects);
  assert.equal(charges.authorizedStroops, '37');
  assert.equal(charges.closeObserved, false);
  assert.equal(game.accepted, 1);
});

test('one lobby seat changes controller without moving private history, actions or funding', async t => {
  const grants = [];
  const report = await practice({ policyRef: reference, synthetic: true, selfReportedTokens: 909,
    consent(grant) { grants.push(grant); return accept(grant); } });
  t.diagnostic(JSON.stringify(report));
  assert.equal(new Set(grants.map(grant => grant.id)).size, grants.length);
  assert.deepEqual(report.effects.map(row => [row.turn, row.controller]), [
    [1, 'human'], [2, reference], [3, 'player-mcp'], [4, reference], [5, 'synthetic'], [6, reference],
  ]);
  assert.equal(new Set(report.effects.map(row => row.submissionId)).size, 6);
  assert.deepEqual(report.botEffects.map(row => row.turn), [1, 2, 3, 4, 5, 6]);
  assert.equal(new Set(report.botEffects.map(row => row.submissionId)).size, 6);
  assert.equal(report.effects.every(row => row.status === 'applied'), true);
  assert.equal(report.effects.every((row, i) => !i || row.generation > report.effects[i - 1].generation), true);
  assert.equal(report.handoffs.every(row => row.recipientPrivate && !row.previousPrivate && row.previousIntent === false), true);
  assert.deepEqual(report.player, { stop: 'revoked', timeout: 'expired', selfReportedTokens: 909, measuredTokens: null });
  assert.equal(report.sponsorship.attempts[0].generation, report.effects[4].generation);
  assert.equal(report.sponsorship.attempts[0].submissionId, report.effects[4].submissionId);
  assert.equal(report.sponsorship.attempts[1].late, true);
  assert.equal(report.sponsorship.attempts[1].submissionId, null);
  assert.equal(report.sponsorship.requests, 2);
  assert.equal(report.sponsorship.authorizations, 1);
  assert.equal(report.sponsorship.authorizedStroops, '37');
  assert.equal(report.sponsorship.refundedStroops, '63');
  assert.deepEqual(report.sponsorship.game, { accepted: 1, rejected: 0, unknown: 0, notSubmitted: 1 });
  assert.equal(report.sponsorship.providerInvoicesVerified, false);
  assert.equal(report.sponsorship.pending, 'pending_effect');
  assert.equal(report.sponsorship.replay, 'denied');
  assert.equal(report.sponsorship.replacement, 'denied');
  assert.equal(report.sponsorship.beforeConsent, 'denied');
  assert.equal(report.refused.wrongSeat, 'revoked');
  assert.equal(report.refused.illegal, 'illegal_choice');
  assert.equal(report.refused.formerHolder, 'forbidden');
  assert.equal(report.refused.lateAction, 'revoked');
});
