import { controlPort } from '../lease.mjs';

const items = new Set(['turbo', 'shield', 'oil', 'tennis', 'bomb', 'homing', 'treat', 'magnet', 'gust']);
const fields = ['raceId', 'playerId', 'item', 'collections', 'decision'];

function matchesPickup(input, race, driver) {
  return race.raceId === input.raceId && !race.ended && race.powerUpVersion === 1 &&
    driver?.playerId === input.playerId && driver.cpu === true && driver.status === 'RACING' &&
    driver.power?.item === input.item && driver.power.collections === input.collections;
}

/** Install on a single local or Durable Object-owned RaceSession, never on a client socket. */
export function connectKartParty(session, { playerId, clock }) {
  const { raceId } = session.race;
  const driver = () => session.race.drivers.find(candidate => candidate.playerId === playerId);
  const initial = driver();
  if (session.cpuItemPolicy !== undefined || session.race.ended || session.race.powerUpVersion !== 1 ||
      initial?.cpu !== true || initial.status !== 'RACING') {
    throw new TypeError('Expected an unbound item-enabled race session with a racing CPU.');
  }

  let held;
  const port = controlPort({
    seatId: JSON.stringify([raceId, playerId]),
    clock,
    apply(input, { race, driver: current, use }) {
      if (!matchesPickup(input, race, current)) return false;
      if (input.decision === 'hold') {
        held = input;
      } else {
        held = undefined;
        // A refused native attempt still handles this decision; don't try again via CPU fallback.
        use();
      }
      return true;
    },
    neutral() { held = undefined; },
  });

  session.cpuItemPolicy = (race, current, use) => {
    if (race.raceId !== raceId || current.playerId !== playerId) return false;
    if (port.step({ race, driver: current, use })) return true;
    if (held && !matchesPickup(held, race, current)) held = undefined;
    return held !== undefined;
  };

  return Object.freeze({
    observe() {
      const current = driver();
      const item = current?.power?.item;
      if (!items.has(item)) return undefined;
      const pickup = { raceId, playerId, item, collections: current.power.collections };
      if (matchesPickup(pickup, session.race, current)) return Object.freeze(pickup);
    },
    bind: port.bind,
    revoke: port.revoke,
    expire: port.expire,
    submit(ticket, payload) {
      if (!payload || typeof payload !== 'object' || Array.isArray(payload) ||
          Object.keys(payload).length !== fields.length ||
          !fields.every(key => Object.hasOwn(payload, key))) return false;
      const input = { ...payload };
      if (input.raceId !== raceId || input.playerId !== playerId || !items.has(input.item) ||
          !Number.isSafeInteger(input.collections) || input.collections < 0 ||
          (input.decision !== 'use' && input.decision !== 'hold') ||
          !matchesPickup(input, session.race, driver())) return false;
      return port.submit(ticket, input);
    },
  });
}
