import { createHash } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import { pins, rules, verifyStandings } from '@bagle/tournament';
import { ARTIFACT, EXERCISE, PROJECT, routes } from '@bagle/treasury';

const SCOPE = 'bagle/skill-award/offline-v1';
const id = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,127}$/.test(value);
const time = value => Number.isSafeInteger(value) && value >= 0;
const digest = (...values) => createHash('sha256').update(JSON.stringify(values)).digest('hex');

function requireThat(condition, message) {
  if (!condition) throw new Error(message);
}

// The trusted host seals the policy after registration and before playing the event.
// Only the treasury journal holds reservations, dispatches and exposure.
export function openSkillAwardPreflight({ treasury, tournament, observer, clock, policy }) {
  const { awardId, lane, entries, enrollments, resultDueAt, disputeEndsAt, fixtureEndsAt } = structuredClone(policy);
  const route = typeof lane === 'string' && Object.hasOwn(routes, lane) && routes[lane];
  requireThat(observer !== null && typeof observer === 'object', 'Independent award observer required.');
  let lastTime = clock();
  requireThat(id(awardId) && route && time(lastTime) && time(resultDueAt) && time(disputeEndsAt) && time(fixtureEndsAt) &&
    lastTime < resultDueAt && resultDueAt < disputeEndsAt && disputeEndsAt < fixtureEndsAt,
    'Declare the fixed fixture award, result cutoff and dispute window in advance.');
  const tournamentId = entries?.[0]?.tournamentId;
  requireThat(id(tournamentId) && Array.isArray(entries) && entries.length === pins.length && entries.every((entry, i) =>
    id(entry?.registration) && same(entry, { tournamentId, registration: entry.registration, pin: pins[i] })) &&
    new Set(entries.map(entry => entry.registration)).size === entries.length, 'Exact registered tournament entries required.');
  requireThat(Array.isArray(enrollments) && enrollments.length > 0 && enrollments.every(enrollment =>
    entries.some(entry => entry.registration === enrollment?.registration) && id(enrollment.payee)) &&
    new Set(enrollments.map(row => row.registration)).size === enrollments.length, 'Declare distinct award enrollments and payees.');

  // A different award label or lane cannot give the same competition a second obligation.
  const obligation = `skill-award:${digest(tournamentId)}`;
  const scope = digest(SCOPE, ARTIFACT, EXERCISE, PROJECT, awardId, entries,
    entries.map(({ registration }) => enrollments.find(row => row.registration === registration)?.payee ?? null),
    lane, route, resultDueAt, disputeEndsAt, fixtureEndsAt);
  const challenges = new Map();
  let permit, currentPlan, reviewedOperation;

  function now() {
    const at = clock();
    requireThat(time(at) && at >= lastTime, 'Award clock cannot go backwards.');
    return lastTime = at;
  }

  function independent(actor) {
    requireThat(actor === observer, 'Independent award observer required.');
  }

  function publishResult(actor, report, eligibility) {
    independent(actor);
    requireThat(!permit && now() <= resultDueAt, 'Duplicate result or closed result window.');
    requireThat(report?.tournamentId === tournamentId && same(report.entries, entries) && same(report.rules, rules) &&
      Array.isArray(report.qualifications) && Array.isArray(report.standings), 'The declared tournament result is required.');
    const standings = verifyStandings(report);
    const winners = report.qualifications.filter(({ entry }) =>
      standings.some(row => row.rank === 1 && row.author === entry.pin.author) &&
      enrollments.some(row => row.registration === entry.registration));
    requireThat(winners.length === 1, 'Award held: no unique eligible first-place entrant.');
    const [winner] = winners;
    requireThat(enrollments.find(row => row.registration === winner.entry.registration).payee === route.target.account &&
      same(eligibility?.qualification, winner), 'Award result, eligibility or payee does not match the declared award.');
    requireThat(tournament.checkService(eligibility) === true, 'Current tournament eligibility required.');
    permit = structuredClone(eligibility);
  }

  function openChallenge(actor, challengeId) {
    independent(actor);
    requireThat(id(challengeId) && !challenges.has(challengeId), 'New award challenge identity required.');
    challenges.set(challengeId, 'open');
  }

  function resolveChallenge(actor, challengeId, outcome) {
    independent(actor);
    requireThat(challenges.get(challengeId) === 'open' && (outcome === 'cleared' || outcome === 'upheld'),
      'An open challenge and a final disposition are required.');
    challenges.set(challengeId, outcome);
  }

  function revalidate() {
    const at = now();
    requireThat(at >= disputeEndsAt, 'Award held: dispute window remains open.');
    requireThat(at < fixtureEndsAt && permit, 'Award held: fixture expired or no authoritative result.');
    for (const outcome of challenges.values()) {
      requireThat(outcome === 'cleared', 'Award held: unresolved or upheld challenge.');
    }
    requireThat(tournament.checkService(permit) === true, 'Current tournament eligibility required.');
  }

  function observe(actor, snapshot) {
    independent(actor);
    // A refused new review must not leave an earlier positive review dispatchable through this preflight.
    reviewedOperation = undefined;
    revalidate();
    requireThat(snapshot?.project === PROJECT && snapshot.obligation === obligation && snapshot.lane === lane &&
      snapshot.direction === 'forward' && snapshot.purpose === 'verified-obligation' &&
      same(snapshot.target, route.target) && snapshot.uncovered === route.target.unit && snapshot.dueAt <= fixtureEndsAt,
      'Award snapshot must match the fixed obligation, payee, test amount and fixture window.');
    const operation = treasury.observe(actor, snapshot);
    if (snapshot.ready) reviewedOperation = operation;
    return operation;
  }

  function propose(actor) {
    revalidate();
    requireThat(reviewedOperation, 'Award held: no current compatible fixture observation.');
    const plan = treasury.propose(actor, { obligation, lane, direction: 'forward' });
    if (plan.status === 'proposed') {
      requireThat(plan.operation === reviewedOperation && plan.purpose === 'verified-obligation' &&
        plan.credit === route.target.unit && same(plan.target, route.target), 'Treasury plan does not match the award.');
      currentPlan = plan.planId;
    }
    return plan;
  }

  function grantKey(planId, grantId) {
    requireThat(id(planId) && id(grantId) && permit, 'Exact award proposal and grant required.');
    return digest(scope, permit.qualification.resultsDigest, permit.id, planId, grantId);
  }

  function requirePlan(planId) {
    revalidate();
    requireThat(reviewedOperation && currentPlan && planId === currentPlan, 'Award held: no current approved award proposal.');
  }

  return Object.freeze({ obligation, publishResult, openChallenge, resolveChallenge, observe, propose,
    grant(actor, { id: grantId, planId, issuedAt, expiresAt }) {
      requirePlan(planId);
      treasury.grant(actor, { id: grantKey(planId, grantId), project: PROJECT, artifact: ARTIFACT, exercise: EXERCISE,
        planId, issuedAt, expiresAt, fixtureEndsAt });
    },
    consent(actor, grantId, planId) {
      requirePlan(planId);
      treasury.consent(actor, grantKey(planId, grantId), planId);
    },
    withdraw(actor, grantId, planId) {
      treasury.withdraw(actor, grantKey(planId, grantId), planId);
    },
    reserve(actor, planId, grantId) {
      requirePlan(planId);
      return treasury.reserve(actor, planId, grantKey(planId, grantId));
    },
    dispatch(actor, planId, grantId) {
      requirePlan(planId);
      return treasury.dispatch(actor, planId, grantKey(planId, grantId));
    },
  });
}
