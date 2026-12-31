import { controlPort } from '../lease.mjs';

export function createCraneLock({ clock, read, space }) {
  let grant = null;
  const port = controlPort({
    seatId: 'crane-twistlocks',
    clock,
    neutral() { grant = null; },
    apply({ phase, action }) {
      const live = read();
      if (!live?.ready || live.phase !== phase || live.action !== action) return;
      if (interrupt() && space() === action) return { phase, action };
    },
  });

  function interrupt() {
    if (grant) return port.revoke(grant.authority);
    return false;
  }

  const host = Object.freeze({
    offer: read,
    bind(authority, phase) {
      const live = read();
      if (!live || live.phase !== phase) return false;
      if (!port.bind(authority)) return false;
      const { memberId, generation, epoch } = authority;
      grant = { authority: { memberId, generation, epoch }, phase, action: live.action };
      return true;
    },
    revoke: port.revoke,
    submit(ticket, payload) {
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
      const { phase, action } = payload;
      if (!grant || phase !== grant.phase || action !== grant.action) return false;
      if (Object.keys(payload).length !== 2 || !Object.hasOwn(payload, 'phase') || !Object.hasOwn(payload, 'action')) return false;
      const live = read();
      if (!live?.ready || live.phase !== phase || live.action !== action) return false;
      return port.submit(ticket, { phase, action });
    },
  });

  return {
    host,
    interrupt,
    step() { return port.step(); },
    localSpace() {
      if (port.expire()) return space();
    },
  };
}
