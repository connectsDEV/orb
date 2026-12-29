import { check, fields, id, int, scopeValid } from '../room/protocol.mjs';
import { digest } from './index.mjs';

/** Trusted host-only. The recipient must claim; a pending effect must be reconciled before retrying. */
export async function offerSponsoredHandback(request) {
  check(fields(request, ['roomHost', 'scope', 'from', 'toMemberId', 'expiresAtMs', 'handoffId']));
  const { roomHost, scope, from, toMemberId, expiresAtMs, handoffId } = request;
  check(scopeValid(scope) && fields(from, ['principal', 'memberId', 'seatId', 'generation']));
  const { principal, memberId, seatId, generation } = from;
  check([principal, memberId, seatId, toMemberId, handoffId].every(id) && int(generation, 1) && int(expiresAtMs));
  check(toMemberId !== memberId, 'forbidden');
  const { projectId, buildId, roomId } = scope;
  const target = { projectId, buildId, roomId };
  const surrenderId = digest(['bagle/sponsored-handback/v1', projectId, buildId, roomId, seatId, generation,
    memberId, principal, toMemberId, expiresAtMs, handoffId]);
  const locator = { seatId, generation, surrenderId };
  if (!await roomHost.surrenderedSeat(target, locator)) {
    try {
      await roomHost.surrenderSeat(target, { ...locator, memberId, principal, recipient: { memberId: toMemberId, expiresAtMs } });
    } catch (error) {
      // A failed reply is not proof that the original controller still holds the seat.
      if (!await roomHost.surrenderedSeat(target, locator)) throw error;
    }
  }
  return roomHost.offerAfterSurrender(target, { ...locator, memberId: toMemberId, expiresAtMs });
}
