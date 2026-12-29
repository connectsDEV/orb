import { isDeepStrictEqual as same } from 'node:util';
import { checkInstall, choose, digest, pins, rules } from './rules.mjs';

const duration = ms => Number.isFinite(ms) && ms >= 0;

function requireMatch(condition) {
  if (!condition) throw new Error('Invalid tournament evidence.');
}

// Recompute from attributed moves, not the host's declared winner or score.
// This is a consistency check on trusted-host receipts, not a proof of origin.
export function verifyStandings(report) {
  checkInstall();
  const { tournamentId, entries, legs } = report;
  const seen = new Set();
  function once(id) {
    requireMatch(typeof id === 'string' && id.length > 0 && !seen.has(id));
    seen.add(id);
  }
  once(tournamentId);
  requireMatch(same(report.rules, rules) && entries.length === 2 && legs.length === rules.legs);
  for (const [i, pin] of pins.entries()) {
    const { registration } = entries[i];
    once(registration);
    requireMatch(same(entries[i], { tournamentId, pin, registration }));
  }
  const totals = [0, 0];
  for (const [legIndex, leg] of legs.entries()) {
    const { roomId, seats, effects, applied } = leg;
    once(roomId);
    requireMatch(duration(leg.elapsedMs) && leg.handoffs.length === 0 && seats.length === 2 && effects.length === applied.length);
    const order = [legIndex, 1 - legIndex];
    const labels = { L: `${pins[order[0]].author}:1`, R: `${pins[order[1]].author}:1` };
    requireMatch(same(leg.start, { ...labels, position: 4, turn: 1, resolvedTurn: 0, winner: null }));
    for (const [i, seatId] of ['L', 'R'].entries()) {
      const seat = seats[i];
      once(seat.memberId);
      once(seat.consent);
      requireMatch(seat.seatId === seatId && seat.generation === 1 && seat.registration === entries[order[i]].registration &&
        duration(seat.elapsedMs) && seat.beforePrivate === false && seat.afterPrivate === true &&
        same(seat.refused, { illegal: 'illegal_choice', wrongSeat: 'revoked', offer: 'forbidden' }));
    }
    let position = 4, offset = 0;
    for (let turn = 1; turn <= rules.turnsPerLeg; turn++) {
      const before = { ...labels, position, turn, resolvedTurn: turn - 1, winner: null };
      for (const [i, seat] of seats.entries()) {
        const row = effects[offset];
        requireMatch(row !== undefined);
        once(row.submissionId);
        once(row.consent);
        const { seatId, memberId, generation } = seat;
        const choice = choose(pins[order[i]], { authority: { seatId, generation }, revision: turn,
          choices: ['push', 'hold'], deadlineMs: turn * rules.turnMs, public: before,
          private: { intent: null, distanceToHome: i ? 8 - before.position : before.position } });
        requireMatch(duration(row.elapsedMs) && row.elapsedMs < rules.decisionMs && same(row, {
          projectId: rules.projectId, buildId: rules.buildId, roomId, memberId, seatId, generation,
          revision: turn, submissionId: row.submissionId, status: 'applied', consent: row.consent,
          elapsedMs: row.elapsedMs, choice,
        }) && same(applied[offset], [row.submissionId, labels[seatId]]));
        if (choice === 'push') position += i ? 1 : -1;
        offset++;
      }
      if (position !== 0 && position !== 8 && turn !== rules.turnsPerLeg) continue;
      const winner = position === 4 ? 'tie' : position < 4 ? 'L' : 'R';
      requireMatch(offset === effects.length && same(leg.finish, { ...labels, position, turn, resolvedTurn: turn, winner }));
      for (const [i, index] of order.entries()) {
        totals[index] += winner === 'tie' ? rules.draw : seats[i].seatId === winner ? rules.win : rules.loss;
      }
      break;
    }
  }
  const standings = pins.map(({ author }, i) => ({ author, points: totals[i], rank: totals[i] < totals[1 - i] ? 2 : 1 }))
    .sort((a, b) => a.rank - b.rank);
  if ('standings' in report) requireMatch(same(report.standings, standings));
  if ('qualifications' in report) {
    const resultsDigest = digest(JSON.stringify({ tournamentId, rules, entries, legs }));
    requireMatch(same(report.qualifications, standings.filter(s => s.rank === 1).map(({ author, points, rank }) => ({
      entry: entries.find(e => e.pin.author === author), rules, resultsDigest, points, rank,
    }))));
  }
  return standings;
}
