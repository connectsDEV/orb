import { createRequire } from 'node:module';
import { isDeepStrictEqual as same } from 'node:util';
import { pin, requireMatch } from './authorization.mjs';
import { readCredential, readCut, readPolicy, obligation as achievementObligation } from '../achievement/portable/contract.mjs';
import * as cctp from './treasury/cctp.mjs';
import * as oft from './treasury/oft.mjs';
import * as its from './treasury/its.mjs';

// One exact job per envelope. A rail is not a payout job or a fallback attempt.
const rails = Object.freeze({ cctp, oft, its });
const railGate = ['No independently verified end-to-end settlement or unchanged-state adverse cases'];
const jobs = Object.freeze({
  cctp: { issue: 131, claim: 'arc-to-stellar-replenishment', gates: railGate },
  oft: { issue: 146, claim: 'oft-replenishment', gates: railGate },
  its: { issue: 147, claim: 'its-replenishment', gates: railGate },
  externalWallet: { issue: 148, claim: 'external-wallet-scoped-authorization', inspect: externalWallet, preflight: externalWalletPayload,
    inputClaim: 'external-wallet-typed-action', gates: [
      'Require a human-approved ScopedAction and independently attributed EVM signer consent; a link or the local 31337 checker grants neither',
      'Require the exact Stellar smart-account action, separate fee sponsor consent, a changed-intent refusal and reconciled spend and fees',
    ] },
  portableAchievement: { issue: 149, claim: 'portable-achievement-and-replay', inspect: portable,
    inputClaim: 'portable-scope-and-status-cut', gates: [
      'Portable achievement requires independently authenticated source issuer and current status, subject consent and an actual destination verifier',
      'Require replay, altered and revoked refusals against unchanged destination reward state',
    ] },
  contributorShare: { issue: 150, claim: 'contributor-share-payment-after-interruption', inspect: contributor, payout: true,
    inputClaim: 'contributor-exact-preview', gates: [
      'Contributor share requires independently earned obligation and payee, current preview-bound consent and separately approved compatible rail chosen before dispatch (CCTP, OFT, then ITS)',
      'Require a non-fixture contributor attempt and independent reconciliation of one usable payment after interruption',
    ] },
  skillAward: { issue: 151, claim: 'skill-award-eligibility-and-settlement', inspect: award, payout: true,
    inputClaim: 'award-free-tournament-result', gates: [
      'Skill award requires an independent legal review for the exact scope, not a fixture declaration or executable grant',
      'Skill award requires independent eligibility review under fixed free-entry rules and a unique qualifying entrant',
      'Skill award requires independent fraud review and closed dispute window with no unresolved or upheld challenge',
      'Skill award requires independent operator review, current payee consent and a separately qualified compatible rail selected before approval (CCTP, OFT, then ITS)',
    ] },
});
const treasury = review => review.sponsorTreasury;
const hash = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value) && !/^0+$/.test(value);
const identity = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value) &&
  !value.startsWith('fixture-');
const uint = value => typeof value === 'string' && /^[1-9][0-9]{0,35}$/.test(value);
const selectedRail = ({ job, rail }) => Object.hasOwn(rails, job) ? job : rail;
const { Networks, StrKey } = createRequire(new URL('../../tools/stellar/package.json', import.meta.url))('@stellar/stellar-sdk');
const { hashTypedData, recoverAddress } = createRequire(new URL('../../kit/package.json', import.meta.url))('viem');
const evm = value => typeof value === 'string' && /^0x[0-9a-f]{40}$/.test(value) && !/^0x0+$/.test(value);
const stellarAccount = value => typeof value === 'string' && StrKey.isValidEd25519PublicKey(value);
const stellarContract = value => typeof value === 'string' && StrKey.isValidContract(value);
const units = value => value === '0' || uint(value);
const displayText = text => typeof text === 'string' && text.length <= 2048 && /^[\x20-\x7e]+$/.test(text);

function binding(review) {
  requireMatch(review.exercise === 'sponsor-treasury' && review.operator === 'Shipyard' &&
    Array.isArray(review.actions) && new Set(review.actions.map(a => a.obligation)).size === review.actions.length);
  const terms = treasury(review);
  if (!terms) return null;
  requireMatch(Object.hasOwn(jobs, terms.job) && identity(terms.need) &&
    Array.isArray(terms.obligations) && terms.obligations.length > 0 &&
    same(review.actions.map(action => action.obligation), terms.obligations) && terms.obligations.every(identity));
  const hasRail = Object.hasOwn(rails, terms.job) || jobs[terms.job].payout;
  if (hasRail) {
    const rail = selectedRail(terms);
    requireMatch(Object.hasOwn(rails, rail) && (!Object.hasOwn(rails, terms.job) || terms.rail === undefined) &&
      Object.keys(terms.rails ?? {}).every(key => key === rail));
  } else requireMatch(terms.rail === undefined && Object.keys(terms.rails ?? {}).length === 0);
  return terms;
}

export function prepare(review) {
  const terms = binding(review);
  if (!terms) return { intents: review.actions, blockers: ['Treasury requires one explicitly reviewed job and its ordered obligations'] };
  const rail = rails[selectedRail(terms)];
  const blockers = rail ? rail.prepare(review).blockers : [];
  const { preflight, gates } = jobs[terms.job];
  if (terms[terms.job]) preflight?.(review);
  return { intents: review.actions, blockers: [...blockers, ...gates] };
}

/** Render the exact EIP-712 display for verification, never for signing or dispatch. */
export function externalWalletPayload(review) {
  const terms = treasury(review), approved = terms?.externalWallet;
  requireMatch(terms?.job === 'externalWallet' && approved?.chainId === '11155111' && evm(approved.signer) &&
    hash(approved.sepoliaEpoch) && hash(approved.actionNonce) && hash(review.resetAnchor?.ledgerHash) && uint(review.resetAnchor?.ledger) &&
    review.network === Networks.TESTNET && identity(review.projectId) && identity(terms.need) &&
    /^[0-9a-f]{40}$/.test(review.revision) && hash(review.executableHash) && review.actions.length === 1);
  const [action] = review.actions;
  const intent = action.intent;
  requireMatch(action.kind === 'invoke' && identity(action.obligation) && stellarAccount(action.signer) &&
    stellarAccount(action.feePayer) && action.signer !== action.feePayer && stellarContract(approved.account) &&
    intent?.authorizer === approved.account && stellarContract(intent.contract) &&
    typeof intent.method === 'string' && /^[a-zA-Z_][a-zA-Z0-9_]{0,31}$/.test(intent.method) &&
    Array.isArray(intent.args) && intent.args.every(arg => displayText(arg)) &&
    (stellarAccount(action.recipient) || stellarContract(action.recipient)) &&
    (action.asset === 'XLM' || stellarContract(action.asset)) && uint(action.amount) &&
    units(action.maxInclusionFee) && units(action.maxResourceFee) &&
    review.limits?.usdMicros === '0' && review.limits.runs === 1);
  const args = JSON.stringify(intent.args);
  const issued = new Date(review.issuedAt), expires = new Date(review.expiresAt);
  requireMatch(displayText(args) && Number.isFinite(+issued) && Number.isFinite(+expires) &&
    issued.toISOString() === review.issuedAt && expires.toISOString() === review.expiresAt &&
    +expires > +issued && +expires - +issued <= 3_600_000);
  const display = [
    'Bagle Stellar Testnet action consent v1',
    'Purpose: Approve one specific smart-account action, not login or fee-payer consent.',
    `Signing chain: eip155:11155111 (${approved.sepoliaEpoch})`,
    `Execution network: ${review.network}`,
    `Execution epoch: ${review.resetAnchor.ledger}/${review.resetAnchor.ledgerHash}`,
    `Project: ${review.projectId}`,
    `Revision: ${review.revision}`,
    `Build: ${review.executableHash}`,
    `Need: ${terms.need}`,
    `Obligation: ${action.obligation}`,
    `Action nonce: ${approved.actionNonce}`,
    `Smart account: ${approved.account}`,
    `Invocation: ${intent.contract} ${intent.method} ${args}`,
    `Transaction signer: ${action.signer}`,
    `Recipient: ${action.recipient}`,
    `Asset: ${action.asset}`,
    `Amount (smallest units): ${action.amount}`,
    `Independent fee payer: ${action.feePayer}`,
    `Maximum fees (stroops): ${BigInt(action.maxInclusionFee) + BigInt(action.maxResourceFee)}`,
    'Run limit: 1; maximum spend: 0 USD',
    `Issued (UTC): ${review.issuedAt}`,
    `Expires (UTC, exclusive): ${review.expiresAt}`,
    `Exact action SHA-256: ${pin(action)}`,
  ].join('\n') + '\n';
  return { domain: { name: 'Bagle Stellar Testnet Consent', version: '1', chainId: 11155111 },
    types: { ScopedAction: [{ name: 'display', type: 'string' }] }, primaryType: 'ScopedAction', message: { display } };
}

async function externalWallet(review, data) {
  if (!data || !treasury(review).externalWallet) return null;
  const payload = externalWalletPayload(review);
  requireMatch(data.kind === 'ScopedAction' && data.display === payload.message.display &&
    typeof data.signature === 'string' && /^0x[0-9a-f]{128}1[bc]$/.test(data.signature));
  const digest = hashTypedData(payload);
  const signer = (await recoverAddress({ hash: digest, signature: data.signature })).toLowerCase();
  requireMatch(signer === treasury(review).externalWallet.signer);
  return { status: 'matched-signature-input', signer, digest, feePayer: review.actions[0].feePayer };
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
  const { inspect } = jobs[job];
  const artifact = inspect ? await inspect(review, records?.[job]) : null;
  const missing = [...(path?.missing ?? []), ...(!artifact && inspect ? [job] : [])];
  return { job, ...(path && { path }), ...(artifact && { artifact }), missing };
}

export async function audit(review, observations, independent) {
  const terms = binding(review);
  const bundle = independent?.sponsorTreasury;
  if (bundle) requireMatch(independent.review?.scopeDigest === pin(review) && pin(independent.review) === independent.reviewDigest);
  requireMatch(!observations?.job || observations.job === terms?.job);
  const claims = [];
  const outcomes = [];
  for (const [job, { issue, claim, gates, inputClaim, inspect }] of Object.entries(jobs)) {
    if (terms?.job !== job) {
      outcomes.push({ job, issue, status: terms ? 'not-selected' : 'held' });
      continue;
    }
    const rail = selectedRail(terms);
    if (rails[rail]) claims.push(...rails[rail].audit(review, observations?.path, independent).claims);
    if (inspect) {
      if (observations?.artifact && bundle?.[job]) {
        const copy = await inspect(review, bundle[job]);
        requireMatch(same(copy, observations.artifact));
        claims.push({ claim: inputClaim, status: ['dispute-held', 'ineligible', 'revoked', 'withdrawn', 'unavailable', 'expired'].includes(copy.status) ?
          'held' : 'matched', actual: copy });
      } else claims.push({ claim: inputClaim, status: 'missing' });
    }
    claims.push({ claim, status: 'held', reasons: gates });
    outcomes.push({ job, issue, status: 'held', ...(rail && { rail }), observation: observations?.missing?.length === 0 ? 'partial' : 'no-cut' });
  }
  if (!terms) claims.push({ claim: 'treasury-scope', status: 'missing' });
  return { verified: false, claims, outcomes };
}
