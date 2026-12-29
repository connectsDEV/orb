export const reference = '@bagle/rival-policy@0.1.0';
export const limitation = 'Trades some chances to reach the endpoint sooner for fewer pushes while ahead. Uses only the current board and cannot adapt to an opponent’s habits or force progress through repeated opposing pushes.';

const center = 4;
const lastTurn = 15;

export function choose({ authority, choices, public: { position, turn } }) {
  const seat = authority?.seatId;
  if (seat !== 'L' && seat !== 'R') return null;
  if (!choices.includes('push')) return choices.includes('hold') ? 'hold' : null;

  const distance = seat === 'L' ? position : 2 * center - position;
  if (distance === 1) return 'push'; // Take an immediate win if the opponent holds.

  const turnsLeft = lastTurn - turn + 1;
  const afterRetreat = distance + 1;
  // Rest on even turns only if conceding a cell preserves the lead and leaves
  // enough time to reach home with uncontested pushes. Otherwise keep pressure.
  const canRest = turn % 2 === 0 && afterRetreat < center && turnsLeft - 1 >= afterRetreat;
  const cutoffWin = distance + turnsLeft < center;
  return (canRest || cutoffWin) && choices.includes('hold') ? 'hold' : 'push';
}
