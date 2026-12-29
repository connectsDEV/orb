import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import { checkInstall, digest, pins, rules } from './rules.mjs';
import { playLeg } from './play.mjs';
import { verifyStandings } from './verify.mjs';

export { pins, rules, verifyStandings };
export { practicePolicy } from './rules.mjs';

// Score the two public final boards. The checker independently replays every move.
function score(legs) {
  const rows = pins.map(({ author }) => ({ author, points: 0, rank: 1 }));
  for (const { finish } of legs) {
    for (const row of rows) {
      if (finish.winner === 'tie') row.points += rules.draw;
      else row.points += finish[finish.winner] === `${row.author}:1` ? rules.win : rules.loss;
    }
  }
  rows.sort((a, b) => b.points - a.points);
  if (rows[1].points < rows[0].points) rows[1].rank = 2;
  return rows;
}

// One trusted host, one competition. Only the corresponding invitation goes to each author.
export function createTournament() {
  const tournamentId = randomUUID();
  const slots = pins.map(pin => ({ pin, entry: null, stopped: null, permit: null }));
  let started = false, qualifications = [];
  const interrupted = Promise.withResolvers();

  function invite(author) {
    const slot = slots.find(s => s.pin.author === author);
    if (!slot) throw new Error('Unknown author.');
    return Object.freeze({
      async register(pin, consent) {
        if (!same(pin, slot.pin)) throw new Error('Invalid policy pin.');
        if (slot.entry || started) throw new Error('Already registered.');
        checkInstall();
        const entry = Object.freeze({ tournamentId, pin: slot.pin, registration: randomUUID() });
        const grant = Object.freeze({ kind: 'register', id: entry.registration, entry, rules });
        if (typeof consent !== 'function' || await consent(grant) !== grant.id) throw new Error('Registration consent refused.');
        if (slot.entry || started) throw new Error('Already registered.');
        slot.consent = grant => consent(grant);
        return slot.entry = entry;
      },
      revoke() {
        if (!slot.entry) throw new Error('No entry.');
        slot.stopped = 'revoked';
        interrupted.resolve();
      },
      async permitService(record) {
        const qualification = qualifications.find(q => q.entry === slot.entry);
        if (!qualification || !same(record, qualification) || slot.permit || !current()) throw new Error('Not eligible.');
        const grant = Object.freeze({ kind: 'service', id: randomUUID(), qualification, rules,
          scope: 'one local Beacon seat for one leg; no spend' });
        if (await slot.consent(grant) !== grant.id) throw new Error('Service consent refused.');
        if (slot.permit || !current()) throw new Error('Not eligible.');
        return slot.permit = grant;
      },
    });
  }

  function current() {
    checkInstall();
    return slots.every(slot => !slot.stopped);
  }

  return Object.freeze({
    invite,
    dispute(entry) {
      const slot = slots.find(s => s.entry && same(entry, s.entry));
      if (!slot) throw new Error('Unknown entry.');
      slot.stopped = 'disputed';
      interrupted.resolve();
    },
    async play(entries) {
      if (started || !current() || !slots.every(s => s.entry) || !same(entries, slots.map(s => s.entry))) {
        throw new Error('Stale or invalid entry.');
      }
      started = true;
      const legs = [];
      for (const pair of [slots, [slots[1], slots[0]]]) {
        const leg = await playLeg(pair, interrupted.promise);
        legs.push(leg);
        if (!current()) return { legs, standings: null, qualifications: [] };
      }
      const results = { tournamentId, rules, entries: slots.map(s => s.entry), legs };
      const standings = score(legs);
      verifyStandings({ ...results, standings });
      const resultsDigest = digest(JSON.stringify(results));
      qualifications = standings.filter(row => row.rank === 1).map(row => Object.freeze({
        entry: slots.find(s => s.pin.author === row.author).entry,
        rules, resultsDigest, points: row.points, rank: row.rank,
      }));
      return { ...results, standings, qualifications: [...qualifications] };
    },
    checkService(permit) {
      if (!current() || !slots.some(s => s.permit && same(permit, s.permit))) throw new Error('Not eligible.');
      return true;
    },
  });
}
