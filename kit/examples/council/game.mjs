export const gameId = 'council';
export const rules = 'plurality-7-v1';
export const guestSeat = 1;

const finalSeat = 4;
const seats = [1, 2, 3, 4, 5, 6, 7];
const choicesBySeat = new Map([guestSeat, finalSeat].map(seat => [seat,
  Object.freeze([...seats.filter(target => target !== seat).map(target => `seat-${target}`), 'skip']),
]));
const observations = Object.freeze([
  'The council is choosing one delegate for the next term.',
  'Only a seat with more ballots than every other option is appointed. A tie or a leading Skip leaves the seat vacant.',
  'You may vote for another seat or Skip, never for yourself.',
]);
const target = choiceId => choiceId === 'skip' ? 0 : Number(choiceId.slice(5));

/**
  * Trusted, synchronous game harness for one room's meeting. For a guest turn, copy
 * readSeat(1) into room.decide({ lease, meetingId, revision, choices, observations, ttlMs }).
 * Pass its complete proposal into tryApply(), then acknowledge that boolean by
 * submissionId. The room owns lease validation; this game independently rechecks
 * the seat, meeting, revision, deadline, phase and choice before changing state.
 * If the lease ends with no proposal, usePolicy() closes the same decision instead.
 * During sealing, lockedPoints() is for the trusted host/prover only. Call
 * openFinalVote() only after sealing succeeds, or after explicitly choosing free
 * play. The final player's readSeat(4) view is available only then; lockBallot()
 * resolves the whole meeting and result() exposes only the final choice and outcome.
 * A rematch requires a fresh room and game instance.
 */
export function createGame({ meetingId = '1' } = {}) {
   if (typeof meetingId !== 'string' || !/^[1-9]\d{0,31}$/.test(meetingId)) {
    throw new TypeError('Council meeting ID must be a positive decimal string');
  }
  let phase = 'guest';
  let revision = 1;
  let points;
  let verdict;

  function lockSix(guestChoice) {
    // The demo policies are intentionally deterministic. Only seat 1 is replaceable.
    points = Object.freeze({ 1: guestChoice, 2: 5, 3: 2, 5: 2, 6: 7, 7: 0 });
    phase = 'sealing';
    revision++;
  }

  return {
    readSeat(seat) {
      if (seat === guestSeat ? phase !== 'guest' : seat !== finalSeat || phase !== 'final') return null;
      return { seat, meetingId, revision, choices: choicesBySeat.get(seat), observations };
    },
    tryApply(proposal) {
      if (phase !== 'guest' || !proposal || proposal.seat !== guestSeat || proposal.meetingId !== meetingId ||
          proposal.revision !== revision || !Number.isSafeInteger(proposal.generation) || proposal.generation < 1 ||
          !Number.isSafeInteger(proposal.deadline) || proposal.deadline <= Date.now() ||
          typeof proposal.submissionId !== 'string' || !proposal.submissionId ||
          !choicesBySeat.get(guestSeat).includes(proposal.choiceId)) return false;
      lockSix(target(proposal.choiceId));
      return true;
    },
    usePolicy() {
      if (phase !== 'guest') return false;
      lockSix(5);
      return true;
    },
    lockedPoints() {
      return phase === 'sealing' ? points : null;
    },
    openFinalVote() {
      if (phase !== 'sealing') return false;
      phase = 'final';
      revision++;
      return true;
    },
    lockBallot(choiceId) {
      if (phase !== 'final' || !choicesBySeat.get(finalSeat).includes(choiceId)) return false;
      const counts = Array(8).fill(0);
      counts[target(choiceId)]++;
      for (const ballot of Object.values(points)) counts[ballot]++;
      const outcome = seats.find(seat => counts.every((count, candidate) => candidate === seat || counts[seat] > count)) ?? 0;
      verdict = Object.freeze({ finalChoice: choiceId, outcome });
      points = null;
      phase = 'complete';
      return true;
    },
    result() {
      return verdict ?? null;
    },
  };
}
