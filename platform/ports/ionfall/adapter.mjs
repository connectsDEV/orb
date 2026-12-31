import { controlPort } from '../lease.mjs';

const windowFields = ['matchId', 'tick', 'lifeGen', 'discontinuityGen'];
const commandFields = ['moveX', 'moveY', 'viewYaw', 'viewPitch', 'held', 'pressMask', 'weaponSlot'];
const frameFields = [...windowFields, ...commandFields];
const authorityFields = ['memberId', 'generation', 'epoch'];
const bindingFields = [...authorityFields, 'expiresAtMs'];
const between = (n, min, max) => Number.isSafeInteger(n) && n >= min && n <= max;
const exact = (value, fields) => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key));

function capture(frame) {
  if (!exact(frame, frameFields)) return;
  const input = { ...frame };
  const { matchId, tick, lifeGen, discontinuityGen, moveX, moveY, viewYaw, viewPitch, held, pressMask, weaponSlot } = input;
  if (!between(matchId, 0, 0xffffffff) || !between(tick, 0, Number.MAX_SAFE_INTEGER) ||
      !between(lifeGen, 0, Number.MAX_SAFE_INTEGER) || !between(discontinuityGen, 0, Number.MAX_SAFE_INTEGER) ||
      !between(moveX, -127, 127) || !between(moveY, -127, 127) || !between(viewYaw, 0, 65535) ||
      !between(viewPitch, -32767, 32767) || !between(held, 0, 31) || !between(pressMask, 0, 127) ||
      !between(weaponSlot, -1, 7)) return;
  return Object.freeze(input);
}

/** Trusted host-side adapter for one already-selected native bot. No transport or game state. */
export function createIonfallControl({ seatId, clock, native }) {
  if (typeof native?.bind !== 'function' || typeof native?.revoke !== 'function' ||
      typeof native?.submit !== 'function') throw new TypeError('Expected trusted IONFALL host callbacks.');
  const port = controlPort({ seatId, clock, apply({ ticket, frame }, window) {
    if (!exact(window, windowFields) || !windowFields.every(key => frame[key] === window[key])) return false;
    return native.submit(ticket, frame) === true;
  } });
  return Object.freeze({
    bind(binding) {
      if (!exact(binding, bindingFields)) return false;
      const lease = Object.freeze({ ...binding });
      // Native admission can refuse an ineligible bot without discarding the current host queue.
      if (native.bind(lease) !== true) return false;
      if (port.bind(lease)) return true;
      const { memberId, generation, epoch } = lease;
      native.revoke({ memberId, generation, epoch });
      return false;
    },
    revoke(authority) {
      if (!exact(authority, authorityFields)) return false;
      const identity = Object.freeze({ ...authority });
      const retired = port.revoke(identity);
      const revoked = native.revoke(identity) === true;
      return retired && revoked;
    },
    submit(ticket, frame) {
      if (!ticket || typeof ticket !== 'object' || Array.isArray(ticket)) return false;
      const input = capture(frame);
      if (!input) return false;
      const identity = Object.freeze({ ...ticket });
      return port.submit(identity, { ticket: identity, frame: input });
    },
    step: port.step,
    expire: port.expire,
  });
}
