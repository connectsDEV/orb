import { check } from '../room/protocol.mjs';
import { exercise, first, next, second } from '../service-evidence/exercise.mjs';

// One disposable allocation per desk project. The controlled host supplies the
// fixture observations; the browser never submits usage, price or effect data.
export async function openIncident(projectId) {
  let dispose;
  let f;
  try { f = await exercise({ after(cleanup) { dispose = cleanup; } }, null, { fund: false, projectId }); }
  catch (error) { await dispose?.(); throw error; }
  const { operator, sponsor, observer } = f.roles;
  const offers = actor => [first, second].map(request => f.service.offer(actor, request.grantId));
  let phase = 'offered', pending;
  function view(role) {
    const actor = f.roles[role];
    const terms = offers(actor);
    return { phase, terms, ...(role !== 'player' && { report: f.service.read(actor) }) };
  }
  async function dispatch() {
    check(phase === 'offered' && offers(operator).every(o => o.funded && o.consent.player && o.consent.sponsor), 'unavailable');
    // A failed or lost call cannot make the same allocation dispatchable again.
    phase = 'interrupted';
    const start = await f.measure(first);
    f.confirm(start);
    const finish = await f.measure(next(start));
    f.confirm(finish);
    check(await f.service.deliver(operator, finish, 'push') === 'unknown', 'pending_effect');
    const { effect } = f.service.read(operator).attempts[0];
    f.room.report(effect.submissionId);
    check(await f.service.reconcileEffect(operator, finish) === 'accepted', 'pending_effect');
    await f.room.next();
    pending = await f.measure(second);
  }
  async function recover() {
    check(phase === 'stopped', 'pending_effect');
    await f.restart();
    const { approvalDigest, allocationId, charges, attempts } = f.service.read(operator);
    check(charges.heldStroops === '0' && (pending || attempts.length === 0), 'pending_effect');
    if (pending && !attempts.at(-1).effect.late) {
      check(await f.service.deliver(operator, pending, 'push') === 'late', 'pending_effect');
    }
    const scope = { approvalDigest, allocationId };
    if (charges.paidStroops === null) {
      const close = { ...scope, recipientId: 'recipient', finalAuthorizationId: charges.lastAuthorizationId,
        paidStroops: charges.authorizedStroops, evidenceId: 'fixture-close' };
      f.meter.recordClose(observer, close);
      f.meter.reconcileClose(operator, close);
    }
    if (charges.returnedStroops === null) {
      const refund = { ...scope, recipientId: 'funder', closeEvidenceId: 'fixture-close',
        returnedStroops: String(BigInt(charges.fundedStroops) - BigInt(charges.authorizedStroops)), evidenceId: 'fixture-return' };
      f.meter.recordReturn(observer, refund);
      f.meter.reconcileReturn(operator, refund);
    }
    phase = 'recovered';
  }
  return { view, dispose, cut: () => f.service.exportEvidence(operator),
    async act(action, role) {
      const actor = f.roles[role];
      if (action === 'measure') return dispatch();
      if (action === 'resolve') return recover();
      if (action === 'revoke') {
        check(['offered', 'interrupted'].includes(phase), 'closed');
        f.service.stop(actor);
        phase = offers(actor)[0].funded ? 'stopped' : 'cancelled';
        return;
      }
      check(action === 'approve' && phase === 'offered', 'closed');
      if (role === 'sponsor' && !offers(sponsor)[0].funded) f.meter.fund(sponsor);
      for (const offer of offers(actor)) if (!offer.consent[role]) f.service.consent(actor, offer.grantId);
    },
  };
}
