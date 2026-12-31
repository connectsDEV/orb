import { controlPort } from '../lease.mjs';

export const guestSeat = 'strada-guest';
const neutral = Object.freeze({ throttle: 0, brake: 0, turn: 0, hand: 0 });
const positive = value => Number.isSafeInteger(value) && value >= 1;
const pedal = value => Number.isFinite(value) && value >= 0 && value <= 1;
const keys = (value, fields) => value && typeof value === 'object' &&
  Reflect.ownKeys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
const axes = ['throttle', 'brake', 'turn', 'hand'];
const grantFields = ['room', 'seatId', 'memberId', 'generation', 'epoch', 'expiresAtMs'];

// Called only with a trusted host's verified authorization result, never a client claim.
export function guestGrant(grant, room, now) {
  if (!keys(grant, grantFields)) return;
  const { room: scope, seatId, memberId, generation, epoch, expiresAtMs } = grant;
  if (scope !== room || typeof room !== 'string' || !/^[a-f0-9]{64}$/.test(room) || seatId !== guestSeat ||
      typeof memberId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(memberId) ||
      !positive(generation) || !positive(epoch) || !positive(expiresAtMs) || expiresAtMs <= now) return;
  return { memberId, generation, epoch, expiresAtMs };
}

export function createGuestDriver({ room, pair, clock }) {
  let playable = false;
  let closed = false;
  const port = controlPort({ seatId: guestSeat, clock, apply: controls => playable ? controls : undefined });
  const controller = Object.freeze({
    bind(grant) {
      const lease = !closed && guestGrant(grant, room, clock());
      return !!lease && port.bind(lease);
    },
    revoke: port.revoke,
    submit(ticket, input) {
      if (!playable || !keys(input, axes)) return false;
      const { throttle, brake, turn, hand } = input;
      if (!pedal(throttle) || !pedal(brake) || !pedal(hand) || !Number.isFinite(turn) || turn < -1 || turn > 1) return false;
      return port.submit(ticket, Object.freeze({ throttle, brake, turn, hand }));
    }
  });
  return {
    controller,
    gate(currentPair, ready) {
      playable = !closed && pair === currentPair && ready === true;
      if (!playable) port.step();
    },
    controls() {
      return port.step() ?? neutral;
    },
    close() {
      closed = true;
      playable = false;
      port.step();
    }
  };
}
