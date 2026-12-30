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

/** Replay a separate service leg; it never contributes to standings. */
export function verifyServicePlay(permit, play) {
  checkInstall();
  const { service, leg } = play;
  const { qualification, offer } = permit;
  const { entry } = qualification;
  const pin = pins.find(pin => same(pin, entry.pin));
  requireMatch(same(permit.rules, rules) && same(qualification.rules, rules) && qualification.rank === 1 &&
    pin && offer?.role === 'L' && offer.opponent === 'free-hold' &&
    offer.responseMs === rules.decisionMs && offer.decisionCap === rules.turnsPerLeg &&
    service.permit === permit.id && service.marketId === offer.marketId && service.inventory === offer.inventory &&
    [service.order, service.at, service.expires, service.price].every(n => Number.isSafeInteger(n) && n > 0) &&
    offer.from <= service.at && service.at < service.expires && service.expires <= offer.expires);
  const { roomId, seats, effects, applied, handoffs, handback, responses } = leg;
  requireMatch(duration(leg.elapsedMs) && seats.length === 2 && handoffs.length <= 1 &&
    effects.length === applied.length && effects.length <= rules.turnsPerLeg * 2);
  const seen = new Set();
  function once(id) {
    requireMatch(typeof id === 'string' && id.length > 0 && !seen.has(id));
    seen.add(id);
  }
  once(roomId);
  once(service.permit);
  once(entry.registration);
  const seatShape = (seat, seatId, generation) => {
    once(seat.memberId);
    requireMatch(seat.seatId === seatId && seat.generation === generation && duration(seat.elapsedMs) &&
      seat.beforePrivate === false && seat.afterPrivate === true);
  };
  for (const [i, seatId] of ['L', 'R'].entries()) {
    seatShape(seats[i], seatId, 1);
    requireMatch(same(seats[i].refused, { illegal: 'illegal_choice', wrongSeat: 'revoked', offer: 'forbidden' }));
  }
  once(seats[0].consent);
  requireMatch(seats[0].registration === entry.registration && !('consent' in seats[1]) && !('registration' in seats[1]));

  const failure = ['timeout', 'revoked', 'disputed', 'illegal_choice'];
  const [handoff] = handoffs;
  if (handoff) {
    seatShape(handoff, 'L', 2);
    requireMatch(handoff.formerPrivate === false && handoff.late === 'revoked' && failure.includes(handoff.reason) &&
      Number.isSafeInteger(handoff.turn) && handoff.turn > 0 && handback === null);
  } else {
    requireMatch(handback && duration(handback.elapsedMs) && handback.formerPrivate === false && handback.late === 'revoked' &&
      (handback.reason === 'completed' || failure.includes(handback.reason)));
  }
  const labels = { L: `${entry.pin.author}:1`, R: 'FreeHold:1' };
  requireMatch(same(leg.start, { ...labels, position: 4, turn: 1, resolvedTurn: 0, winner: null }));
  let position = 4, offset = 0, finish;
  for (let turn = 1; turn <= rules.turnsPerLeg; turn++) {
    if (handoff?.turn === turn) labels.L = 'Fallback:2';
    const displaced = handoff && turn >= handoff.turn;
    const before = { ...labels, position, turn, resolvedTurn: turn - 1, winner: null };
    for (const [i, seat] of [displaced ? handoff : seats[0], seats[1]].entries()) {
      const { seatId, memberId, generation } = seat;
      const effect = effects[offset];
      requireMatch(effect !== undefined);
      once(effect.submissionId);
      let decision = { choice: 'hold', consent: null };
      if (i === 0 && !displaced) {
        const response = responses[turn - 1];
        requireMatch(response?.status === 'accepted' && response.turn === turn && duration(response.elapsedMs) &&
          response.elapsedMs < rules.decisionMs);
        once(effect.consent);
        decision = { consent: effect.consent, elapsedMs: response.elapsedMs, choice: choose(pin, {
          authority: { seatId, generation }, revision: turn, choices: ['push', 'hold'], deadlineMs: turn * rules.turnMs,
          public: before, private: { intent: null, distanceToHome: before.position },
        }) };
      }
      requireMatch(same(effect, { projectId: rules.projectId, buildId: rules.buildId, roomId, memberId, seatId, generation,
        revision: turn, submissionId: effect.submissionId, status: 'applied', ...decision }) &&
        same(applied[offset], [effect.submissionId, labels[seatId]]));
      if (decision.choice === 'push') position += i ? 1 : -1;
      offset++;
    }
    if (position !== 0 && position !== 8 && turn !== rules.turnsPerLeg) continue;
    finish = { ...labels, position, turn, resolvedTurn: turn, winner: position === 4 ? 'tie' : position < 4 ? 'L' : 'R' };
    break;
  }
  requireMatch(finish && offset === effects.length && same(leg.finish, finish));
  if (handoff) {
    requireMatch(handoff.turn <= finish.turn);
    const lastAttempt = responses[handoff.turn - 1];
    requireMatch(responses.length === handoff.turn - (lastAttempt ? 0 : 1));
    if (lastAttempt) {
      requireMatch(lastAttempt.turn === handoff.turn && duration(lastAttempt.elapsedMs) &&
        (lastAttempt.status === handoff.reason || (lastAttempt.status === 'accepted' &&
          handoff.reason !== 'timeout' && lastAttempt.elapsedMs < rules.decisionMs)));
    }
    if (handoff.reason === 'timeout') requireMatch(lastAttempt?.elapsedMs >= rules.decisionMs);
  } else {
    requireMatch(responses.length === finish.turn);
  }
  const status = handoff?.reason ?? handback.reason;
  return { status, measured: status === 'completed' ? 1 : 0,
    attempts: responses.length, onTime: responses.filter(row => row.status === 'accepted').length,
    responseMs: responses.map(row => row.elapsedMs), handbackMs: (handoff ?? handback).elapsedMs };
}
