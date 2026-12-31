import { controlPort } from '../lease.mjs';

const windowFields = ['matchId', 'tick', 'lifeGen', 'discontinuityGen'];
const commandFields = ['moveX', 'moveY', 'viewYaw', 'viewPitch', 'held', 'pressMask', 'weaponSlot'];
const frameFields = [...windowFields, ...commandFields];
const authorityFields = ['memberId', 'generation', 'epoch'];
const bindingFields = [...authorityFields, 'expiresAtMs'];
const ticketFields = [...authorityFields, 'sequence'];
const sampleTimeFields = ['sampledAtMs', 'sampleExpiresAtMs'];
const MAX_SAMPLE_AGE_MS = 100;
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

function fresh({ sampledAtMs, sampleExpiresAtMs }, now) {
  return between(sampledAtMs, 0, now) && Number.isSafeInteger(sampleExpiresAtMs) &&
    sampleExpiresAtMs > now && sampleExpiresAtMs - sampledAtMs <= MAX_SAMPLE_AGE_MS;
}

/** Trusted host-side adapter for one already-selected native bot. No transport or game state. */
export function createIonfallControl({ seatId, clock, native }) {
  if (typeof native?.bind !== 'function' || typeof native?.revoke !== 'function' ||
      typeof native?.sample !== 'function' || typeof native?.submit !== 'function') {
    throw new TypeError('Expected trusted IONFALL host callbacks.');
  }
  const issued = new WeakSet();
  const port = controlPort({ seatId, clock, apply(sample, window) {
    if (!exact(window, windowFields) || !windowFields.every(key => sample.frame[key] === window[key]) ||
        !fresh(sample, clock())) return false;
    return native.submit(sample) === true;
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
    sample(ticket, frame) {
      if (!exact(ticket, ticketFields)) return;
      const input = capture(frame);
      if (!input) return;
      const identity = Object.freeze({ ...ticket });
      const stamp = native.sample(identity, input);
      if (!exact(stamp, sampleTimeFields)) return;
      const { sampledAtMs, sampleExpiresAtMs } = stamp;
      const sample = Object.freeze({ ticket: identity, frame: input, sampledAtMs, sampleExpiresAtMs });
      if (!fresh(sample, clock())) return;
      issued.add(sample);
      return sample;
    },
    submit(sample) {
      if (!issued.delete(sample) || !fresh(sample, clock())) return false;
      return port.submit(sample.ticket, sample);
    },
    step: port.step,
    expire: port.expire,
  });
}
