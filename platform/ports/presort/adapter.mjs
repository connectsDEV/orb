import { controlPort } from '../lease.mjs';

const choices = Object.freeze(['can', 'plastic', 'paper', 'trash', 'battery', 'pass']);

function matches(pick, itemId, windowId) {
  return pick != null && pick.itemId === itemId && pick.windowId === windowId;
}

export function createPresortPort({ seatId, clock, readPick, decide }) {
  const port = controlPort({
    seatId,
    clock,
    apply({ itemId, windowId, choice }) {
      if (!matches(readPick(), itemId, windowId)) return undefined;
      const outcome = decide(itemId, windowId, choice);
      if (outcome !== undefined) return { itemId, windowId, outcome };
    },
  });
  let holder;
  let offered;

  function expire() {
    if (!port.expire()) return false;
    holder = offered = undefined;
    return true;
  }

  function owns(ticket) {
    return !expire() && ticket?.memberId === holder.memberId &&
      ticket?.generation === holder.generation && ticket?.epoch === holder.epoch;
  }

  return Object.freeze({
    bind(lease) {
      if (!port.bind(lease)) return false;
      const { memberId, generation, epoch } = lease;
      holder = { memberId, generation, epoch };
      offered = undefined;
      return true;
    },
    revoke(lease) {
      if (!port.revoke(lease)) return false;
      holder = offered = undefined;
      return true;
    },
    expire,
    offer(ticket) {
      if (!owns(ticket)) return undefined;
      const pick = readPick();
      if (!pick) {
        offered = undefined;
        return undefined;
      }
      if (!matches(offered, pick.itemId, pick.windowId)) {
        const { itemId, windowId, itemName } = pick;
        offered = Object.freeze({ itemId, windowId, itemName, choices });
      }
      return offered;
    },
    submit(ticket, payload) {
      if (!payload || !owns(ticket)) return false;
      const { itemId, windowId, choice } = payload;
      if (!choices.includes(choice) || !matches(offered, itemId, windowId) ||
          !matches(readPick(), itemId, windowId)) return false;
      return port.submit(ticket, { itemId, windowId, choice });
    },
    step() {
      return port.step();
    },
  });
}
