const positive = n => Number.isSafeInteger(n) && n > 0;
const exact = (value, fields) => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
const authorityFields = ['memberId', 'generation', 'epoch'];
const bindingFields = [...authorityFields, 'expiresAtMs'];
const ticketFields = [...authorityFields, 'sequence'];

/** Trusted game-side control port, not a second authority or a network protocol.
 * One port per logical seat, kept across controller swaps for this game instance.
 * Only the host may call bind/revoke or supply the identity and epoch on input. */
export function controlPort({ seatId, clock, apply, neutral }) {
  if (typeof seatId !== 'string' || !seatId || typeof clock !== 'function' || typeof apply !== 'function' ||
      (neutral !== undefined && typeof neutral !== 'function')) throw new TypeError('Invalid control port.');
  let current, pending, queued = false, high = 0, sequence = -1, lastTime = 0;

  function clear() {
    current = undefined;
    pending = undefined;
    queued = false;
    neutral?.();
  }

  function tick() {
    const at = clock();
    if (!Number.isSafeInteger(at) || at < lastTime) {
      if (current) clear();
      throw new RangeError('Expected a monotonic millisecond clock.');
    }
    lastTime = at;
    if (current && at >= current.expiresAtMs) clear();
    return at;
  }

  function matches(input) {
    return current && current.generation === input.generation && current.epoch === input.epoch &&
      current.memberId === input.memberId;
  }

  return Object.freeze({
    bind(binding) {
      const at = tick();
      if (!exact(binding, bindingFields)) return false;
      const { memberId, generation, epoch, expiresAtMs } = binding;
      if (typeof memberId !== 'string' || !memberId || !positive(generation) || !positive(epoch) ||
          !positive(expiresAtMs) || expiresAtMs <= at || generation < high) return false;
      // A resume replaces a carrier. It neither revives withdrawn control nor renews its term.
      if (generation === high && (!current || memberId !== current.memberId || epoch <= current.epoch ||
          expiresAtMs > current.expiresAtMs)) return false;
      if (current) clear();
      high = generation;
      current = { memberId, generation, epoch, expiresAtMs };
      sequence = -1;
      return true;
    },
    revoke(authority) {
      tick();
      if (!exact(authority, authorityFields) || !matches(authority)) return false;
      clear();
      return true;
    },
    submit(ticket, payload) {
      tick();
      if (queued || !exact(ticket, ticketFields) || !matches(ticket) ||
          !Number.isSafeInteger(ticket.sequence) || ticket.sequence <= sequence) return false;
      sequence = ticket.sequence;
      pending = payload;
      queued = true;
      return true;
    },
    step(context) {
      tick();
      if (!queued) return;
      // Retire first. Even an uncertain native result never replays the input.
      const input = pending;
      pending = undefined;
      queued = false;
      return apply(input, context);
    },
    expire() {
      tick();
      return !current;
    },
  });
}
