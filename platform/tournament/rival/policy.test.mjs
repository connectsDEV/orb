export function checkRival(choose) {
  const cases = [
    ['neutral opening seeks a lead', 'L', 4, 1, 'push'],
    ['a one-cell lead cannot absorb a retreat', 'L', 3, 8, 'push'],
    ['an early cushion allows a hold on a rest turn', 'L', 2, 8, 'hold'],
    ['a pressure turn advances from the same cushion', 'L', 2, 9, 'push'],
    ['the opposite seat gets the same cushion', 'R', 6, 12, 'hold'],
    ['a rest turn becomes a push without time to recover', 'R', 6, 14, 'push'],
    ['a final-turn hold still wins from the cushion', 'R', 6, 15, 'hold'],
    ['an immediate endpoint takes priority over a hold', 'R', 7, 12, 'push'],
    ['a trailing seat presses rather than resting', 'R', 2, 8, 'push'],
    ['hold cannot be chosen when only push is legal', 'L', 2, 8, 'push', ['push']],
    ['push cannot be chosen when only hold is legal', 'L', 4, 1, 'hold', ['hold']],
    ['a consumed turn has no legal action', 'L', 2, 8, null, []],
    ['a spectator has no legal action', null, 2, 8, null, []],
  ];
  for (const [label, seatId, position, turn, expected, choices = ['hold', 'push']] of cases) {
    const projection = Object.freeze({
      authority: seatId === null ? null : Object.freeze({ seatId, generation: 1 }),
      choices: Object.freeze(choices),
      public: Object.freeze({ position, turn }),
    });
    const actual = choose(projection);
    if (actual !== expected || choose(projection) !== expected) {
      throw new Error(`${label}: expected ${expected} on both calls; first call returned ${actual}`);
    }
  }
}
