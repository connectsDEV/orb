export const reference = '@bagle/practice-policy@0.1.0';
export const limitation = 'The policy does not model the opponent; repeated opposing pushes can keep the beacon centered through a tie.';

export function choose({ choices, authority, public: board }) {
  const seat = authority?.seatId;
  if (seat !== 'L' && seat !== 'R') return null;

  const lead = seat === 'L' ? 4 - board.position : board.position - 4;
  // The opponent can take back at most one cell per turn, including this turn.
  const canHold = choices.includes('hold');
  if (canHold && lead > 16 - board.turn) return 'hold';
  if (choices.includes('push')) return 'push';
  return canHold ? 'hold' : null;
}
