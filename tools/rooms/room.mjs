// Browser room contract v1. The server holds the whole engine. It never sends that
// object, a controller handle or an unfiltered event stream across a player boundary.
export const roomVersion = 1;

export function openRoom({ game, roster, controllers, clock = Date.now, onConfirmed }) {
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
  let closed = false,
    failed = false;
  let humanActions = 0;
  function close() {
    if (closed) return;
    closed = true;
    controllers.close();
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
  async function decide(worker, intent) {
    const expires = clock() + intent.ttlMs;
    const answer = await controllers.send({ ...intent, op: 'decide' });
    if (closed) return;
    if (!answer.ok && (answer.reason === 'no-choice' || answer.reason === 'not-submitted')) return;
    if (!answer.ok || answer.seatId !== intent.seatId || !answer.submissionId)
      throw new Error('Invalid controller claim.');
    const { seatId, submissionId, controller, generation, choiceId } = answer;
    const live = game.view(seatId);
    const confirmed =
      clock() < expires &&
      live.phase === intent.phase &&
      live.dead === intent.dead &&
      live.round === worker.round &&
      intent.choices.some((c) => c.id === choiceId) &&
      game.act(seatId, choiceId);
    const ack = await controllers.send({ op: 'ack', submissionId, confirmed });
    if (!ack.ok) throw new Error('Unconfirmed seat acknowledgment.');
    worker.controller = controller;
    worker.generation = generation;
    if (confirmed) {
      worker.effects++;
      if (worker.swaps) worker.afterSwap++;
      onConfirmed?.({ seatId, submissionId, generation, controller, kind: choiceId.split(':', 1)[0] });
    } else worker.rejected++;
  }
  function tick() {
    if (closed) return;
    game.tick();
    const decisions = [];
    const now = clock();
    for (const [seatId, worker] of workers) {
      if (worker.busy || worker.next > now) continue;
      const intent = game.intent(seatId);
      if (!intent) continue;
      if (intent.seatId !== seatId) throw new Error('Game returned the wrong seat.');
      worker.busy = true;
      worker.round = game.view(seatId).round;
      worker.next = now + worker.interval;
      decisions.push(
        decide(worker, intent)
          .catch(fail)
          .finally(() => {
            worker.busy = false;
          }),
      );
    }
    if (decisions.length) return Promise.all(decisions);
  }
  async function swap(seatId) {
    const worker = workers.get(seatId);
    if (!worker || worker.busy || closed || !worker.effects || game.view(human).phase === 'over') return false;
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
    return {
      ...snapshot,
      runtime,
      ...(snapshot.phase === 'over' && { summary: { humanActions, agents: inspect() } }),
    };
  }
  async function dispatch(message) {
    if (closed || !message || typeof message !== 'object') return false;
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
    if (ok && message.type === 'action') humanActions++;
    return ok;
  }
  return { tick, view, dispatch, close, inspect };
}
