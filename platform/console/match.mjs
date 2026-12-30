import { randomUUID } from 'node:crypto';
import { createBeaconGame, openBeaconGameStore } from '../room/beacon/index.mjs';
import { check } from '../room/protocol.mjs';
import { snapshot } from '../practice/match.mjs';
import { openSynthetic } from '../practice/synthetic.mjs';
import { reconcile } from '../sponsor/reconcile.mjs';

// No game source or callback comes from a browser. The local clock moves only
// on explicit turns, recovery and event close, never while waiting for consent.
export function gameFactory(games, clock, pin) {
  return ({ scope }) => {
    const content = pin(scope);
    check(content.buildId === scope.buildId, 'forbidden');
    const game = createBeaconGame({ scope, startMs: clock(), clock, label: () => 'Guest', store: openBeaconGameStore(':memory:') });
    games.set(scope.roomId, game);
    return request => game.exchange(request);
  };
}

export function createMatch({ match, seatId, roomHost, games, season, clock, advance, player }) {
  const { scope } = match;
  const game = games.get(scope.roomId);
  let human, agent, binding, offer, sponsor, sample, investigation, handback;
  let closed = false, stage = 'local', requests = 0;

  function cut() {
    check(sponsor, 'unavailable');
    const { adapter, operator } = sponsor;
    return { charges: adapter.read(operator), effects: adapter.readEffects(operator) };
  }
  function observe() {
    const { charges, effects } = cut();
    const { charges: ledger } = reconcile(charges, effects);
    const [row] = charges.attempts;
    return { at: Date.now(), attempts: charges.attempts.length, activity: charges.activity, cap: charges.capStroops,
      phase: ledger.phase, authorized: ledger.authorizedStroops, reserved: ledger.pendingHoldStroops,
      fees: ledger.totalFeesStroops, refunded: ledger.refundStroops, expiresAt: charges.expiresAt,
      status: row?.status, effect: row?.effectStatus, submission: row?.submissionId, attempt: row?.attemptId,
      gameEffects: row ? game.effects().filter(([id]) => id === row.submissionId).length : 0,
      ...(stage === 'recovered' || stage === 'returned' ? {
        extraAttempts: requests - investigation.requests,
        recoveryFees: String(BigInt(ledger.totalFeesStroops) - BigInt(investigation.fees)),
        recoveryTariff: String(BigInt(ledger.authorizedStroops) - BigInt(investigation.authorized)),
      } : {}) };
  }
  async function join() {
    check(!human, 'conflict');
    const { client } = await season.matches.join(scope, player().sessionToken);
    const { result } = await match.client.request('offer', { memberId: client.memberId, seatId, expiresAtMs: clock() + 5000 });
    await client.request('claim', { offerId: result.offerId });
    human = client;
  }
  async function nextTurn() {
    advance(game.nextWake());
    await roomHost.advance(scope);
  }
  async function play(turn, choice) {
    check(human && ['local', 'free', 'returned'].includes(stage), 'unavailable');
    const view = await snapshot(human);
    check(view.public.turn === turn && view.choices.includes(choice), 'stale');
    const { result } = await human.request('action', { ...view.authority, revision: view.revision, key: randomUUID(), choice });
    const { submissionId } = result;
    game.report(submissionId);
    check((await roomHost.reconcile(scope, submissionId)).status === 'applied', 'unavailable');
    season.matches.recordScore(scope, submissionId, 1);
    await nextTurn();
  }

  async function delegate() {
    check(human && stage === 'local' && !sponsor && game.nextWake() !== null, 'unavailable');
    const { authority } = await snapshot(human);
    agent = (await season.matches.join(scope, player().sessionToken)).client;
    sponsor = await openSynthetic({ scope, roomHost, seatClient: () => agent,
      verifyPlayer: (actor, candidate) => actor === agent && !!binding &&
        Object.entries({ ...scope, ...binding }).every(([key, value]) => candidate[key] === value),
      async completeSynthetic() {
        requests++;
        return { status: 'measured', text: 'hold', requestId: randomUUID(), generationId: randomUUID(),
          usage: { promptTokens: '32', outputTokens: '1', cacheReadTokens: '0', cacheWriteTokens: '0' } };
      },
    });
    const locator = { ...authority, surrenderId: randomUUID() };
    const recipient = { memberId: agent.memberId, expiresAtMs: clock() + 5000 };
    await roomHost.surrenderSeat(scope, { ...locator, memberId: human.memberId, principal: player().participantId, recipient });
    const { offerId } = await roomHost.offerAfterSurrender(scope, { ...locator, ...recipient });
    await agent.request('claim', { offerId });
    const view = await snapshot(agent);
    binding = { memberId: agent.memberId, ...view.authority, revision: view.revision };
    offer = sponsor.adapter.offer(agent, binding);
    check(offer, 'unavailable');
    stage = 'offered';
    sample = observe();
  }

  async function control(action, data, role) {
    if (action === 'delegate') return delegate();
    check(sponsor, 'unavailable');
    const { adapter, operator } = sponsor;
    switch (action) {
      case 'consent':
        check(stage === 'offered' && data.generation === binding.generation && data.revision === binding.revision, 'stale');
        check(adapter.consent(agent, { offerId: offer.offerId, consent: true }), 'unavailable');
        stage = 'approved';
        break;
      case 'dispatch': {
        check(stage === 'approved', 'unavailable');
        // Freeze the actual last observation. Interrupt after submit, before the
        // game commits the intent. Neither a lost reply nor Stop proves an effect.
        sample = observe();
        stage = 'interrupted';
        const result = await adapter.attempt(operator, agent, offer.offerId);
        if (result.status === 'unknown') break;
        // A denial before reservation has no row. Late answers can carry a
        // charge, but only the meter can prove delivery was never claimed.
        const { charges, effects } = cut();
        reconcile(charges, effects);
        const [row] = charges.attempts;
        const notSubmitted = row ? row.attemptId === result.attemptId && !row.dispatchClaimed &&
          row.effectStatus === 'not-submitted' : ['denied', 'late', 'stopped'].includes(result.status);
        if (!notSubmitted) break;
        adapter.stop(operator);
        stage = 'cancelled';
        if (row?.status === 'measured' && row.tariffStroops !== '0') sponsor.settle();
        return { status: result.status };
      }
      case 'stop':
        check(['offered', 'approved', 'interrupted'].includes(stage), 'unavailable');
        check(role === 'operator' || stage !== 'offered', 'forbidden');
        adapter.stop(role === 'operator' ? operator : agent);
        stage = stage === 'interrupted' ? 'stopped' : 'cancelled';
        break;
      case 'investigate': {
        check(stage === 'stopped', 'unavailable');
        const observation = observe();
        check(observation.status === 'measured' && observation.effect === 'unknown' && observation.submission &&
          observation.gameEffects === 0 && (await roomHost.reconcile(scope, observation.submission)).status === 'proposed', 'pending_effect');
        investigation = { ...observation, requests, turn: game.board().turn };
        stage = 'investigated';
        break;
      }
      case 'recover': {
        check(stage === 'investigated', 'unavailable');
        const { submission } = investigation;
        // Advance past the original deadline and finish only that proposal. The
        // game decides its disposition; reconciliation never calls action again.
        if (game.board().turn === investigation.turn) await nextTurn();
        check(game.report(submission) === 'rejected', 'pending_effect');
        check((await roomHost.reconcile(scope, submission)).status === 'rejected', 'pending_effect');
        check(sponsor.settle().game.rejected === 1, 'unavailable');
        stage = 'recovered';
        const { extraAttempts, recoveryFees, recoveryTariff } = observe();
        return { extraAttempts, recoveryFees, recoveryTariff };
      }
      case 'handback': {
        check(['recovered', 'cancelled'].includes(stage), 'pending_effect');
        handback ??= { scope, roomHost, from: { principal: player().participantId, memberId: agent.memberId,
          seatId, generation: binding.generation }, toMemberId: human.memberId, handoffId: randomUUID(), expiresAtMs: clock() + 5000 };
        const { offerId } = await sponsor.offerSponsoredHandback(handback);
        await human.request('claim', { offerId });
        binding = null;
        stage = stage === 'cancelled' ? 'free' : 'returned';
        break;
      }
    }
  }

  async function view(role) {
    const authority = !closed && human && await roomHost.seatAuthority(scope, seatId);
    const controller = authority ? (binding ? 'Agent' : 'Player') : 'Vacant';
    const stale = ['interrupted', 'stopped'].includes(stage);
    const telemetry = !sponsor ? 'unavailable' : stale ? 'stale' : 'current';
    const { turn, winner } = game.board();
    const state = { roomId: scope.roomId, buildId: scope.buildId, seatId, closed, joined: !!human && !closed, controller,
      generation: authority?.generation, stage, turn, finished: winner !== null, telemetry };
    if (role === 'player') {
      if (stage === 'offered') {
        const { generation, revision, activity, provider, servedModel, tariff, maximumLiabilityStroops, capStroops, expiresAt } = offer;
        state.offer = { generation, revision, activity, provider, servedModel, tariff, maximumLiabilityStroops, capStroops, expiresAt };
      }
      state.position = game.board().position;
      state.goal = seatId === 'L' ? 0 : 8;
    } else if (sponsor) state.agent = stale ? sample : observe();
    return state;
  }
  return { join, play, control, view, cut,
    get closed() { return closed; }, get joined() { return !!human; },
    async closeRoom() {
      check(['local', 'returned', 'free', 'recovered'].includes(stage), 'pending_effect');
      await match.client.request('close', {});
      closed = true;
    },
    async dispose() { await sponsor?.close(); },
  };
}
