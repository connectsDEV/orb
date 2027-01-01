import { isDeepStrictEqual as same } from 'node:util';
import { pin, requireMatch } from './authorization.mjs';
import { readCredential, readCut, readPolicy, obligation as achievementObligation } from '../achievement/portable/contract.mjs';
import * as cctp from './treasury/cctp.mjs';
import * as oft from './treasury/oft.mjs';
import * as its from './treasury/its.mjs';

// One exact job per envelope. A rail is not a payout job or a fallback attempt.
const rails = Object.freeze({ cctp, oft, its });
const jobs = Object.freeze({
  cctp: 131, oft: 146, its: 147, externalWallet: 148, portableAchievement: 149, contributorShare: 150, skillAward: 151,
});
const treasury = review => review.sponsorTreasury;
const hash = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value) && !/^0+$/.test(value);
const identity = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value) &&
  !value.startsWith('fixture-');
const uint = value => typeof value === 'string' && /^[1-9][0-9]{0,35}$/.test(value);
const selectedRail = ({ job, rail }) => Object.hasOwn(rails, job) ? job : rail;
const missingState = 'no-cut';

function binding(review) {
  requireMatch(review.exercise === 'sponsor-treasury' && review.operator === 'Shipyard' &&
    Array.isArray(review.actions) && new Set(review.actions.map(a => a.obligation)).size === review.actions.length);
  const terms = treasury(review);
  if (!terms) return null;
  requireMatch(Object.hasOwn(jobs, terms.job) && identity(terms.need) &&
    Array.isArray(terms.obligations) && terms.obligations.length > 0 &&
    same(review.actions.map(action => action.obligation), terms.obligations) && terms.obligations.every(identity));
  const hasRail = Object.hasOwn(rails, terms.job) || ['contributorShare', 'skillAward'].includes(terms.job);
  if (hasRail) {
    const rail = selectedRail(terms);
    requireMatch(Object.hasOwn(rails, rail) && (!Object.hasOwn(rails, terms.job) || terms.rail === undefined) &&
      Object.keys(terms.rails ?? {}).every(key => key === rail));
  } else requireMatch(terms.rail === undefined && Object.keys(terms.rails ?? {}).length === 0);
  return terms;
}

const jobGates = Object.freeze({
  externalWallet: [
    'External-wallet authorization requires a live human-readable ScopedAction and independent EVM signer consent, not SessionLink or the local 31337 checker',
    'Require the exact Stellar smart-account action, separate fee sponsorship, a changed-intent refusal and reconciled spend and fees',
  ],
  portableAchievement: [
    'Portable achievement requires independently authenticated source issuer and current status, subject consent and an actual destination verifier',
    'Require replay, altered and revoked refusals against unchanged destination reward state',
  ],
  contributorShare: [
    'Contributor share requires independently earned obligation and payee, current preview-bound consent and separately approved compatible rail chosen before dispatch (CCTP, OFT, then ITS)',
    'Require a non-fixture contributor attempt and independent reconciliation of one usable payment after interruption',
  ],
  skillAward: [
    'Skill award requires an independent legal review for the exact scope, not a fixture declaration or executable grant',
    'Skill award requires independent eligibility review under fixed free-entry rules and a unique qualifying entrant',
    'Skill award requires independent fraud review and closed dispute window with no unresolved or upheld challenge',
    'Skill award requires independent operator review, current payee consent and a separately qualified compatible rail selected before approval (CCTP, OFT, then ITS)',
  ],
});

export function prepare(review) {
  const terms = binding(review);
  if (!terms) return { intents: review.actions, blockers: ['Treasury requires one explicitly reviewed job and its ordered obligations'] };
  const rail = rails[selectedRail(terms)];
  const blockers = rail ? rail.prepare(review).blockers : [];
  return { intents: review.actions, blockers: [...blockers, ...(jobGates[terms.job] ?? [])] };
}

function portable(review, data) {
  if (!data) return null;
  const terms = treasury(review);
  const reviewed = terms.portableAchievement;
  requireMatch(reviewed && hash(reviewed.policyDigest) && pin(data.policy) === reviewed.policyDigest &&
    reviewed.subject === data.subject && hash(data.subject));
  const policy = readPolicy(data.policy);
  requireMatch(policy.projectId === review.projectId && policy.stellarReset === review.resetAnchor?.ledgerHash &&
    policy.sepoliaEpoch === reviewed.sepoliaEpoch);
  const credential = readCredential(data.credential, policy);
  requireMatch(credential.subject === reviewed.subject && reviewed.credentialDigest === pin(credential) &&
    terms.need === achievementObligation(credential));
  const at = Date.parse(review.issuedAt);
  const cut = readCut(data.status, credential, at);
  const status = credential.expiresAtMs <= at ? 'expired' : cut.issuance === 'revoked' ? 'revoked' :
    cut.consent === 'withdrawn' ? 'withdrawn' : cut.issuance === 'active' && cut.consent === 'active' ? 'eligible-input' : 'unavailable';
  return { status, credentialDigest: reviewed.credentialDigest, statusDigest: pin(cut) };
}

function contributor(review, preview) {
  if (!preview) return null;
  const terms = treasury(review);
  const approved = terms.contributorShare;
  requireMatch(approved && hash(approved.previewDigest) && pin(preview) === approved.previewDigest &&
    !Object.hasOwn(preview, 'mode') && preview.obligation === terms.need && preview.lane === terms.rail &&
    preview.project === review.projectId && preview.revision === review.revision &&
    preview.workDigest === approved.workDigest && hash(preview.workDigest) &&
    preview.payee === approved.payee && identity(preview.payee) && preview.participant === approved.participant &&
    identity(preview.participant) && hash(preview.entitlementDigest) && hash(preview.payeeObservationDigest) &&
    hash(preview.quoteDigest) && Number.isSafeInteger(preview.expiresAt) && preview.expiresAt >= Date.parse(review.expiresAt) &&
    uint(preview.sourceAmount) && uint(preview.amount));
  const path = terms.rails?.[terms.rail];
  requireMatch(path);
  const expected = terms.rail === 'cctp' ? { asset: path.target.asset, account: path.target.account, amount: path.credit, debit: path.amount } :
    terms.rail === 'oft' ? { asset: path.sepolia.asset, account: path.sepolia.account, amount: path.quote.creditLd, debit: path.quote.amountLd } :
      { asset: path.target.asset, account: path.target.account, amount: path.operation.sepoliaAmount, debit: path.operation.stellarAmount };
  requireMatch(preview.destination?.account === expected.account && preview.destination?.asset === expected.asset &&
    preview.sourceAmount === expected.debit && preview.amount === expected.amount);
  return { previewDigest: approved.previewDigest, obligation: terms.need, amount: expected.amount };
}

async function award(review, evidence) {
  if (!evidence) return null;
  const terms = treasury(review);
  const approved = terms.skillAward;
  const now = Date.parse(review.issuedAt);
  requireMatch(approved && hash(approved.resultDigest) && pin(evidence.report) === approved.resultDigest &&
    hash(approved.enrollmentDigest) && pin(evidence.enrollments) === approved.enrollmentDigest &&
    same(evidence.report?.entries, approved.entries) && same(evidence.challenges, approved.challenges) &&
    Array.isArray(evidence.enrollments) && Array.isArray(evidence.challenges) &&
    Number.isSafeInteger(evidence.at) && Number.isSafeInteger(approved.resultDueAt) &&
    Number.isSafeInteger(approved.disputeEndsAt) && evidence.at <= approved.resultDueAt &&
    approved.resultDueAt < approved.disputeEndsAt);
  const { verifyStandings } = await import('../tournament/verify.mjs');
  const standings = verifyStandings(evidence.report);
  const first = new Set(standings.filter(row => row.rank === 1).map(row => row.author));
  requireMatch(evidence.enrollments.every(item => identity(item.payee) &&
    evidence.report.entries.some(entry => entry.registration === item.registration)) &&
    new Set(evidence.enrollments.map(item => item.registration)).size === evidence.enrollments.length &&
    evidence.challenges.every(item => identity(item.id) && ['open', 'cleared', 'upheld'].includes(item.outcome)) &&
    new Set(evidence.challenges.map(item => item.id)).size === evidence.challenges.length);
  const winners = evidence.enrollments.filter(({ registration }) => evidence.report.entries.some(entry =>
    entry.registration === registration && first.has(entry.pin.author)));
  const path = terms.rails?.[terms.rail];
  const recipient = terms.rail === 'oft' ? path?.sepolia.account : path?.target.account;
  const status = now < approved.disputeEndsAt || evidence.challenges.some(item => item.outcome !== 'cleared') ? 'dispute-held' :
    winners.length !== 1 || winners[0].payee !== recipient ? 'ineligible' : 'matched-result-input';
  return { status, resultDigest: approved.resultDigest };
}

export async function observe(review, records) {
  const terms = binding(review);
  if (!terms) return { job: null, missing: ['treasury-scope'] };
  const { job } = terms;
  const rail = selectedRail(terms);
  const path = rails[rail]?.observe(review, records?.rails?.[rail]);
  let artifact;
  if (job === 'portableAchievement') artifact = portable(review, records?.portableAchievement);
  if (job === 'contributorShare') artifact = contributor(review, records?.contributorShare);
  if (job === 'skillAward') artifact = await award(review, records?.skillAward);
  const missing = [...(path?.missing ?? []), ...(!artifact && !Object.hasOwn(rails, job) ? [job] : [])];
  return { job, ...(path && { path }), ...(artifact && { artifact }), missing };
}

const primaryClaim = Object.freeze({ cctp: 'arc-to-stellar-replenishment', oft: 'oft-replenishment', its: 'its-replenishment',
  externalWallet: 'external-wallet-scoped-authorization', portableAchievement: 'portable-achievement-and-replay',
  contributorShare: 'contributor-share-payment-after-interruption', skillAward: 'skill-award-eligibility-and-settlement' });

export async function audit(review, observations, independent) {
  const terms = binding(review);
  const bundle = independent?.sponsorTreasury;
  if (bundle) requireMatch(independent.review?.scopeDigest === pin(review) && pin(independent.review) === independent.reviewDigest);
  requireMatch(!observations?.job || observations.job === terms?.job);
  const claims = [];
  const outcomes = [];
  for (const [job, issue] of Object.entries(jobs)) {
    if (terms?.job !== job) {
      outcomes.push({ job, issue, status: terms ? 'not-selected' : 'held' });
      continue;
    }
    const rail = selectedRail(terms);
    if (rails[rail]) claims.push(...rails[rail].audit(review, observations?.path, independent).claims);
    const compare = { portableAchievement: ['portable-scope-and-status-cut', portable],
      contributorShare: ['contributor-exact-preview', contributor], skillAward: ['award-free-tournament-result', award] };
    if (Object.hasOwn(compare, job)) {
      const [claim, inspect] = compare[job];
      if (observations?.artifact && bundle?.[job]) {
        const copy = await inspect(review, bundle[job]);
        requireMatch(same(copy, observations.artifact));
        claims.push({ claim, status: ['dispute-held', 'ineligible', 'revoked', 'withdrawn', 'unavailable', 'expired'].includes(copy.status) ?
          'held' : 'matched', actual: copy });
      } else claims.push({ claim, status: 'missing' });
    }
    claims.push({ claim: primaryClaim[job], status: 'held',
      reasons: jobGates[job] ?? ['No independently verified end-to-end settlement or unchanged-state adverse cases'] });
    outcomes.push({ job, issue, status: 'held', ...(rail && { rail }), observation: observations?.missing?.length === 0 ? 'partial' : missingState });
  }
  if (!terms) claims.push({ claim: 'treasury-scope', status: 'missing' });
  return { verified: false, claims, outcomes };
}
