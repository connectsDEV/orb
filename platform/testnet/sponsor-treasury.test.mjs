import assert from 'node:assert/strict';
import test from 'node:test';
import { credentialDigest, credentialFor, obligation, portableConsentScope } from '../achievement/portable/contract.mjs';
import { pin } from './authorization.mjs';
import { audit, observe, prepare } from './sponsor-treasury.mjs';

const projectId = '85504cb3-656b-489c-85d1-539f67dd9051';
function run(job, fields = {}) {
  return { exercise: 'sponsor-treasury', operator: 'Shipyard', projectId,
    issuedAt: '2027-01-01T12:00:00.000Z', expiresAt: '2027-01-01T12:15:00.000Z',
    resetAnchor: { ledger: '1000', ledgerHash: '11'.repeat(32) },
    revision: '21'.repeat(20), actions: [{ obligation: 'need-payment' }],
    sponsorTreasury: { job, need: 'original-need', obligations: ['need-payment'], ...fields } };
}

test('no reviewed envelope yields seven independent holds, not a treasury-wide success', async () => {
  const { sponsorTreasury: _, ...review } = run('cctp');
  assert.match(prepare(review).blockers[0], /one explicitly reviewed job/);
  const observations = await observe(review, []);
  const result = await audit(review, observations, {});
  assert.equal(result.verified, false);
  assert.deepEqual(result.outcomes.map(({ issue, status }) => [issue, status]),
    [131, 146, 147, 148, 149, 150, 151].map(issue => [issue, 'held']));
});

test('a single reviewed rail cannot be switched or enlarged to another rail during preparation', async () => {
  const review = run('contributorShare', { rail: 'cctp' });
  assert.match(prepare(review).blockers.join('\n'), /separately approved compatible rail/);
  const result = await audit(review, await observe(review), {});
  assert.deepEqual(result.outcomes.filter(x => x.status !== 'not-selected').map(x => [x.issue, x.rail]), [[150, 'cctp']]);
  review.sponsorTreasury.rails = { cctp: {}, oft: {} };
  assert.throws(() => prepare(review), { code: 'conflict' });
  assert.throws(() => prepare(run('cctp', { rail: 'oft' })), { code: 'conflict' });
  assert.throws(() => prepare(run('externalWallet', { obligations: ['other-payment'] })), { code: 'conflict' });
});

test('a session link cannot supply scoped wallet permission and legal and fraud are separate from award operation approval', async () => {
  const review = run('externalWallet');
  const result = await audit(review, await observe(review, { sessionLink: { status: 'checked' } }), {});
  assert.equal(result.outcomes.find(x => x.issue === 148).observation, 'no-cut');
  assert.match(prepare(review).blockers.join('\n'), /ScopedAction/);
  const award = prepare(run('skillAward', { rail: 'its' }));
  for (const reason of [/legal review/, /eligibility review/, /fraud review/, /operator review/]) {
    assert(award.blockers.some(gate => reason.test(gate)));
  }
});

test('portable status input is independently compared but does not award a reward, and revocation fails closed', async () => {
  const review = run('portableAchievement');
  const now = Date.parse(review.issuedAt), subject = '52'.repeat(32);
  const policy = { projectId, issuer: 'event-issuer', recipient: 'destination', seasonId: 'season', eventId: 'finals',
    contentVersion: 'v1', buildId: 'build', gameId: 'game', definitionVersion: 'v1',
    stellarReset: review.resetAnchor.ledgerHash, sepoliaEpoch: '43'.repeat(32) };
  const credential = credentialFor(portableConsentScope(policy), '8abe4958-4726-4fcb-a986-ba952d33b4bc', subject, now + 30_000);
  const status = { credentialDigest: credentialDigest(credential), observedAtMs: now - 1000, consentedAtMs: now - 3000,
    issuedAtMs: now - 2000, consent: 'active', issuance: 'active' };
  const input = { policy, credential, subject, status };
  review.sponsorTreasury.portableAchievement = { policyDigest: pin(policy), subject, credentialDigest: pin(credential),
    sepoliaEpoch: policy.sepoliaEpoch };
  review.sponsorTreasury.need = obligation(credential);
  const independentReview = { scopeDigest: pin(review) };
  const independent = { review: independentReview, reviewDigest: pin(independentReview), sponsorTreasury: { portableAchievement: input } };
  const result = await audit(review, await observe(review, { portableAchievement: input }), independent);
  assert.deepEqual(result.claims.map(c => c.status), ['matched', 'held']);
  assert.equal(result.verified, false);
  const revoked = { ...input, status: { ...status, issuance: 'revoked' } };
  const denied = await observe(review, { portableAchievement: revoked });
  assert.equal(denied.artifact.status, 'revoked');
  await assert.rejects(audit(review, denied, independent), { code: 'conflict' });
  await assert.rejects(observe(review, { portableAchievement: { ...input, credential: { ...credential, subject: '12'.repeat(32) } } }),
    { code: 'conflict' });
});
