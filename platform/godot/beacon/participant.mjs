export function admissionRequest(invite, membership) {
  if (!invite?.handle || !invite.scope) return null;
  if (invite.memberId) {
    // A join may have committed even though focus was lost before its reply.
    if (membership && membership.memberId !== invite.memberId) return null;
    return { op: 'resume', data: { memberId: invite.memberId, after: membership?.after ?? null } };
  }
  return !membership && invite.admission ? { op: 'join', data: { admission: invite.admission } } : null;
}

export function seatControls({ result, serverTimeMs }, offer, previous) {
  const { authority, choices } = result;
  const playing = result.public.winner === null;
  const seated = playing && authority !== null;
  return {
    claim: playing && !authority && offer?.expiresAtMs > serverTimeMs,
    revoke: seated,
    push: seated && choices.includes('push'),
    hold: seated && choices.includes('hold'),
    keepReceipt: !!authority && previous?.seatId === authority.seatId && previous.generation === authority.generation,
  };
}
