import { controlPort } from '../lease.mjs';

const IDs = Object.freeze([1, 2, 3, 4, 5, 6, 7]);
const stations = ['palette', 'flask', 'sprouts', 'shelf', 'chimes', 'bell'];
const systems = ['lights', 'alarm'];
const integer = n => Number.isSafeInteger(n) && n >= 0;
const id = n => integer(n) && n > 0;
const token = s => typeof s === 'string' && /^\d+(?::(?:\d+|reset))+$/u.test(s) && s.length <= 64;
const choice = values => value => values.includes(value);
const station = choice(stations);
const system = choice(systems);
const coord = max => n => Number.isFinite(n) && n >= 0 && n <= max;
const axis = n => Number.isFinite(n) && Math.abs(n) <= 1;
const target = choice([0, ...IDs]);
const fields = (...names) => Object.freeze(Object.fromEntries(names));
const actions = Object.freeze({
  move: fields(['x', axis], ['y', axis]),
  go: fields(['x', coord(1776)], ['y', coord(1296)], ['floor', v => typeof v === 'boolean']),
  work: fields(['station', station]),
  counter: fields(['station', station], ['incident', token], ['stage', choice(['tell', 'active'])]),
  restore: fields(['station', station], ['token', token], ['system', system]),
  report: fields(['station', station], ['incident', token]),
  ring: fields(['station', choice(['bell'])]),
  plane: fields(['station', station], ['target', choice(IDs)], ['job', token]),
  clear: fields(['id', token]),
  sabotage: fields(['system', system], ['token', token]),
  press: fields(['job', token], ['control', s => typeof s === 'string' && /^[a-z0-9-]{1,48}$/u.test(s)]),
  cancel: fields(['job', token]),
  commit: fields(['job', token], ['choice', choice(['help', 'prank'])]),
  question: fields(['hearing', id], ['claim', integer]),
  speak: fields(['hearing', id], ['kind', choice(['accuse', 'defend', 'ask', 'pass'])], ['target', target]),
  point: fields(['hearing', id], ['target', target]),
  continue: fields(['hearing', id], ['phase', choice(['tally', 'return'])]),
});

function capture(pupil, input) {
  if (!input || !Object.hasOwn(input, 'type')) return null;
  const { type } = input;
  if (typeof type !== 'string' || !Object.hasOwn(actions, type)) return null;
  const schema = actions[type];
  if (Object.keys(input).length !== Object.keys(schema).length + 1) return null;
  const command = { type };
  for (const key in schema) {
    if (!Object.hasOwn(input, key)) return null;
    const value = input[key];
    if (!schema[key](value)) return null;
    command[key] = value;
  }
  if (command.target === pupil || (type === 'speak' && (command.kind === 'pass') !== (command.target === 0)) ||
      (type === 'continue' && pupil !== 4)) return null;
  return command;
}

function settings({ seed, seconds, side, guestSeat = null }) {
  if (guestSeat !== null || !id(seed) || seed > 0xffffffff ||
      !integer(seconds) || !['class', 'prank', 'surprise'].includes(side))
    throw new TypeError('Invalid Detention deal.');
  return { seed, seconds, side, network: true };
}

const matches = (binding, authority) => binding && authority && binding.memberId === authority.memberId &&
  binding.generation === authority.generation && binding.epoch === authority.epoch;

/** Game authority only. The host authenticates the member and never exposes this object to clients. */
export function openDetention({ openRound, clock, ...deal }) {
  let game = openRound(settings(deal));
  let round = 1;
  let seal;
  const seats = IDs.map(pupil => {
    const seat = { pupil, binding: null };
    seat.port = controlPort({
      seatId: `detention:${pupil}`,
      clock,
      apply: command => game.act(pupil, command),
      neutral() {
        seat.binding = null;
        game.control(pupil, false);
      },
    });
    return seat;
  });
  const seatAt = pupil => IDs.includes(pupil) ? seats[pupil - 1] : null;
  const expire = () => { for (const { port } of seats) port.expire(); };

  return Object.freeze({
    bind(roundId, pupil, binding) {
      const seat = seatAt(pupil);
      if (roundId !== round || !seat) return false;
      expire();
      if (seats.some(other => other !== seat && other.binding && other.binding.memberId === binding?.memberId))
        return false;
      if (!seat.port.bind(binding)) return false;
      const { memberId, generation, epoch } = binding;
      seat.binding = { memberId, generation, epoch };
      game.control(pupil, true);
      return true;
    },
    revoke(roundId, pupil, authority) {
      return roundId === round && (seatAt(pupil)?.port.revoke(authority) ?? false);
    },
    submit(roundId, pupil, ticket, input) {
      if (roundId !== round) return false;
      const seat = seatAt(pupil);
      if (!seat) return false;
      const command = capture(pupil, input);
      return command !== null && seat.port.submit(ticket, command);
    },
    observe(roundId, pupil, authority) {
      const seat = seatAt(pupil);
      if (roundId !== round || !seat || seat.port.expire() || !matches(seat.binding, authority)) return null;
      return { round, pupil, ...game.view(pupil) };
    },
    step(dt) {
      if (!Number.isFinite(dt) || dt <= 0 || dt > 0.05) throw new RangeError('Expected at most 50 ms per school step.');
      expire();
      game.progress();
      const results = [];
      for (const { pupil, port, binding } of seats) {
        const refusal = port.step();
        if (refusal !== undefined) results.push({ round, pupil, ...binding, refusal });
      }
      game.tick(dt);
      return results;
    },
    lockedPoints(roundId, hearing) {
      if (roundId !== round || !id(hearing)) return null;
      const points = game.lockedPoints(hearing);
      if (points === null) return null;
      seal ??= Object.freeze({ round, hearing, points });
      return seal;
    },
    openFinalVote(acknowledged) {
      if (!seal || acknowledged !== seal || !game.openFinalVote(seal.hearing)) return false;
      seal = undefined;
      return true;
    },
    rematch(roundId, deal) {
      if (roundId !== round || game.phase() !== 'end') return false;
      const next = openRound(settings(deal));
      expire();
      for (const seat of seats) if (seat.binding) seat.port.revoke(seat.binding);
      game = next;
      seal = undefined;
      return ++round;
    },
  });
}
