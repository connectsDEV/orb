// Browser room contract v1. The server holds the whole engine. It never sends that
// object, a controller handle or an unfiltered event stream across a player boundary.
export const roomVersion = 1;

export function openRoom({ game, roster, controllers, clock = Date.now, onConfirmed, sponsor = null }) {
  const humans = roster.filter((p) => !p.ai);
  if (humans.length !== 1) throw new Error('A solo room requires one human.');
  const human = humans[0].id;
  const workers = new Map(
    roster
      .filter((p) => p.ai)
      .map((p, i) => [
        p.id,
        {
          busy: false,
          next: 0,
          interval: 410 + i * 57,
          controller: 'local',
          generation: null,
          effects: 0,
          afterSwap: 0,
          swaps: 0,
          rejected: 0,
        },
      ]),
  );
  const lifetime = new AbortController();
  const pending = new Set();
  function stopPaidWork() {
    if (!sponsor || lifetime.signal.aborted) return;
    lifetime.abort();
    sponsor.stop();
  }
  let closed = false,
    failed = false,
    finished = false;
  let humanActions = 0;
  let closing;
  function drain() {
    return Promise.allSettled(pending);
  }
  function close() {
    if (closing) return closing;
    closed = true;
    try {
      stopPaidWork();
    } catch {
      // Room authority is already revoked even if the meter could not persist Stop.
      failed = true;
    }
    // Do not revoke the native submission while an already-applied effect is
    // still awaiting its acknowledgement.
    closing = drain().finally(() => controllers.close());
    return closing;
  }
  function finishIfOver() {
    if (sponsor && !finished && game.view(human).phase === 'over') {
      stopPaidWork();
      sponsor.finish();
      finished = true;
    }
  }
  function fail() {
    if (!closed) failed = true;
    close();
  }
  function inspect() {
    return [...workers].map(([seatId, seat]) => ({
      seatId,
      controller: seat.controller,
      generation: seat.generation,
      effects: seat.effects,
      rejected: seat.rejected,
      swaps: seat.swaps,
      afterSwap: seat.afterSwap,
    }));
  }
  async function decide(worker, intent, sponsored) {
    const expires = clock() + intent.ttlMs;
    let paid;
    if (sponsored) {
      const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(intent.ttlMs)]);
      paid = await sponsor.decide(sponsored, { signal });
      if (closed || signal.aborted || !paid || !sponsor.active() || clock() >= expires) {
        stopPaidWork();
        return;
      }
    }
    const request = paid
      ? { ...intent, chat: [], op: 'external', choiceId: paid.choiceId, ttlMs: Math.ceil(expires - clock()) }
      : { ...intent, op: 'decide' };
    const answer = await controllers.send(request);
    if (closed) return;
    if (!answer.ok && (answer.reason === 'no-choice' || answer.reason === 'not-submitted')) {
      if (paid) stopPaidWork();
      return;
    }
    if (!answer.ok || !answer.submissionId || (!paid && answer.seatId !== intent.seatId))
      throw new Error('Invalid controller claim.');
    const { seatId, submissionId, controller, generation, choiceId } = answer;
    const matchesPaid =
      !paid || (seatId === intent.seatId && controller === 'external' && choiceId === paid.choiceId);
    let confirmed = false;
    if (matchesPaid && clock() < expires && (!paid || (!lifetime.signal.aborted && sponsor.active()))) {
      const live = game.view(seatId);
      confirmed =
        live.phase === intent.phase &&
        live.dead === intent.dead &&
        live.round === worker.round &&
        intent.choices.some((c) => c.id === choiceId) &&
        game.act(seatId, choiceId);
    }
    let ack;
    try {
      if (confirmed) finishIfOver();
      else if (paid) stopPaidWork();
    } finally {
      ack = await controllers.send({ op: 'ack', submissionId, confirmed });
    }
    if (!ack.ok) throw new Error('Unconfirmed seat acknowledgment.');
    // Live model activity is not part of the public per-seat status.
    if (!paid) worker.controller = controller;
    worker.generation = generation;
    if (confirmed) {
      if (paid) paid.confirm(submissionId);
      worker.effects++;
      if (!paid && worker.swaps) worker.afterSwap++;
      onConfirmed?.({ seatId, submissionId, generation, controller, kind: choiceId.split(':', 1)[0] });
    } else {
      worker.rejected++;
    }
  }
  function tick() {
    if (closed) return;
    game.tick();
    finishIfOver();
    const decisions = [];
    const now = clock();
    let publicBallot;
    let accusedVote;
    for (const [seatId, worker] of workers) {
      if (worker.busy || worker.next > now) continue;
      const intent = game.intent(seatId);
      if (!intent) continue;
      if (intent.seatId !== seatId) throw new Error('Game returned the wrong seat.');
      const { round } = game.view(seatId);
      worker.round = round;
      let sponsored;
      if (sponsor && intent.phase === 'vote') {
        // The game owns the deadline. Reserve a short window for native confirmation.
        if (publicBallot === undefined) {
          publicBallot = game.publicBallot(round);
          accusedVote = publicBallot?.accusedId ? `vote:${publicBallot.accusedId}` : null;
        }
        const ballot = {
          seatId,
          round,
          phase: intent.phase,
          revision: intent.revision,
          dead: intent.dead,
          ttlMs: Math.max(1, intent.ttlMs - 200),
          why: publicBallot?.why,
          choices: intent.choices.map(({ id }) => ({ id, accused: id === accusedVote })),
        };
        const selected = sponsor.select(ballot);
        if (selected && !lifetime.signal.aborted) sponsored = ballot;
        if (sponsor.idle(seatId, round)) {
          worker.next = now + worker.interval;
          continue;
        }
      }
      worker.next = now + worker.interval;
      worker.busy = true;
      const task = decide(worker, intent, sponsored)
        .catch(fail)
        .finally(() => {
          worker.busy = false;
          pending.delete(task);
        });
      pending.add(task);
      decisions.push(task);
    }
    if (decisions.length) return Promise.all(decisions);
  }
  async function swap(seatId) {
    const phase = game.view(human).phase;
    if (phase === 'over' || (sponsor && phase === 'vote')) return false;
    const worker = workers.get(seatId);
    if (!worker || worker.busy || closed || !worker.effects) return false;
    worker.busy = true;
    try {
      const result = await controllers.send({ op: 'swap', seatId });
      if (!result.ok) return false;
      worker.controller = result.controller;
      worker.generation = result.generation;
      worker.afterSwap = 0;
      worker.swaps++;
      return true;
    } catch {
      fail();
      return false;
    } finally {
      worker.busy = false;
    }
  }
  function view() {
    if (failed) throw new Error('The room lost its seat controller.');
    const snapshot = game.view(human);
    const runtime = [...workers].map(([id, w]) => ({ id, controller: w.controller }));
    if (sponsor && snapshot.phase !== 'over') {
      // Never associate an aggregate charge with a named AI's live vote.
      for (const seat of snapshot.roster) if (seat.ai) delete seat.voted;
    }
    return {
      ...snapshot,
      runtime,
      ...(sponsor && { sponsor: sponsor.snapshot(snapshot.phase === 'over') }),
      ...(snapshot.phase === 'over' && { summary: { humanActions, agents: inspect() } }),
    };
  }
  async function dispatch(message) {
    if (closed || !message || typeof message !== 'object') return false;
    if (message.type === 'stop' && sponsor) {
      stopPaidWork();
      return true;
    }
    if (message.type === 'swap') return swap(message.seatId);
    const snapshot = game.view(human);
    if (snapshot.phase !== message.phase || snapshot.round !== message.round || snapshot.phase === 'over')
      return false;
    let ok = false;
    switch (message.type) {
      case 'move':
        ok = Number.isFinite(message.x) && Number.isFinite(message.y) && game.move(human, message.x, message.y);
        break;
      case 'action':
        ok =
          typeof message.id === 'string' &&
          snapshot.choices.some((c) => c.id === message.id) &&
          game.act(human, message.id);
        break;
      case 'say':
        ok = typeof message.text === 'string' && game.say(human, message.text);
        break;
    }
    if (ok && message.type === 'action') {
      humanActions++;
      finishIfOver();
    }
    return ok;
  }
  return { tick, view, dispatch, close, drain, inspect };
}
