import { controlPort } from '../lease.mjs';

/** The trusted host delegates one sweep, never cart motion, equipment or map access. */
export function createRadarCrew({ clock }) {
  let handoff;
  const port = controlPort({
    seatId: 'radar',
    clock,
    neutral() { handoff = undefined; },
    apply(sequence, { state, tool, scanAtCart }) {
      const cart = state?.cart;
      if (tool !== 3 || !state?.started || state.done || !state.spec.tools.includes(3) || !cart || cart.trigger) return;

      const recipient = handoff;
      // Close the one-sweep grant before entering native code, even if its outcome becomes unknown.
      if (!handBack()) return;
      const minutesDebited = scanAtCart();
      if (minutesDebited === undefined) return;
      const { x, points } = cart.last;
      return {
        ...recipient,
        sequence,
        stationFt: x,
        minutesDebited,
        echoes: points.map(({ x, depth }) => ({ stationFt: x, depthFt: depth })),
      };
    },
  });

  function handBack() {
    return handoff !== undefined && port.revoke(handoff);
  }

  return Object.freeze({
    bind(grant) {
      if (!port.bind(grant)) return false;
      const { memberId, generation, epoch } = grant;
      handoff = { memberId, generation, epoch };
      return true;
    },
    revoke: port.revoke,
    expire: port.expire,
    handBack,
    submit(ticket, action) {
      return action === 'scan' && port.submit(ticket, ticket?.sequence);
    },
    step(state, tool, scanAtCart) {
      if (handoff) return port.step({ state, tool, scanAtCart });
    },
  });
}
