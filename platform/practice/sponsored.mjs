import { randomUUID } from 'node:crypto';
import { snapshot } from './match.mjs';

export async function sponsoredTurns({ kit, match, local, approve, record, swap, playLocal, confirm, refused }) {
  const { scope, host, clock } = match;
  const paid = await match.join('synthetic');
  let binding, requests = 0;
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const control = await kit.openSynthetic({ scope, roomHost: host, seatClient: () => paid.client,
    verifyPlayer(actor, candidate) {
      return actor === paid && binding !== undefined && Object.entries(binding).every(([key, value]) => candidate[key] === value);
    },
    async completeSynthetic(_, signal) {
      const index = ++requests;
      if (index === 2) {
        entered.resolve(signal);
        await release.promise;
      }
      // A synthetic 32 + 5 * 1 tariff matches the fixture's 37-stroop payout.
      return { status: 'measured', text: 'hold', requestId: `practice-${index}`, generationId: `answer-${index}`,
        usage: { promptTokens: '32', outputTokens: '1', cacheReadTokens: '0', cacheWriteTokens: '0' } };
    },
  });
  const { adapter, operator, offerSponsoredHandback } = control;
  const attempt = (actor, offer) => adapter.attempt(operator, actor, offer.offerId);
  const results = {};
  async function sponsor() {
    await match.nextTurn();
    const view = await swap(local, paid);
    binding = { memberId: paid.client.memberId, ...view.authority, revision: view.revision };
    const offer = adapter.offer(paid, binding);
    if (!offer) throw new Error('Synthetic funding unavailable.');
    results.beforeConsent = (await attempt(paid, offer)).status;
    if (results.beforeConsent !== 'denied') throw new Error('Dispatched before consent.');
    await approve('synthetic-inference', binding, offer);
    if (!adapter.consent(paid, { offerId: offer.offerId, consent: true })) throw new Error('Synthetic consent rejected.');
    return offer;
  }
  async function handback(submissionId) {
    const { memberId, seatId, generation } = binding;
    await approve(local.controller, { seatId, generation });
    const start = performance.now();
    const request = { scope, roomHost: host, from: { principal: paid.principal, memberId, seatId, generation },
      toMemberId: local.client.memberId, handoffId: randomUUID(), expiresAtMs: clock() + 5000 };
    binding = undefined;
    if (submissionId) {
      results.pending = await refused(offerSponsoredHandback(request), 'pending_effect');
      if (await host.seatAuthority(scope, seatId) || (await snapshot(local.client)).private !== null) {
        throw new Error('Pending effect changed hands.');
      }
      match.report(submissionId);
      await confirm(paid.controller, generation, submissionId);
    }
    const { offerId } = await offerSponsoredHandback(request);
    await local.client.request('claim', { offerId });
    return record(paid, local, (await snapshot(paid.client)).private !== null, start, submissionId ? 'drain' : 'stop-fallback');
  }
  try {
    const first = await sponsor();
    match.delayReport();
    const outcome = await attempt(paid, first);
    const [row] = adapter.read(operator).attempts;
    if (outcome.status !== 'unknown' || !row?.submissionId ||
        (await host.reconcile(scope, row.submissionId)).status !== 'proposed') throw new Error('Expected one pending intent.');
    results.replay = (await attempt(paid, first)).status;
    const after = await handback(row.submissionId);
    if (after.choices.length) throw new Error('Resolved decision offered again.');
    results.replacement = (await attempt(local, first)).status;
    const second = await sponsor();
    const running = attempt(paid, second);
    try {
      const signal = await Promise.race([entered.promise, running.then(() => { throw new Error('Missing synthetic request.'); })]);
      adapter.stop(paid);
      if (!signal.aborted) throw new Error('Stop did not cancel inference.');
      await playLocal(await handback());
    } finally { release.resolve(); }
    if ((await running).status !== 'stopped') throw new Error('Late answer escaped Stop.');
    return { ...results, requests, ...control.settle() };
  } finally { await control.close(); }
}
