import { randomUUID } from 'node:crypto';
import { openGameMatch, refused, snapshot, transfer } from './match.mjs';
import { openPairing } from './player.mjs';

const agent = 'player-mcp';
const leaseTtlMs = 500;
const exactPin = /^(?:@[\w-]+\/)?[\w.-]+(?:\/[\w.-]+)?@\d+\.\d+\.\d+$/;
const lobbySeat = ({ room, you }) => ({ roomId: room.id, memberId: you.id, seatId: you.seatId });

function consentRequired(controller) {
  return Object.assign(new Error(`Consent required for ${controller}.`), { code: 'consent_required' });
}

// Trusted host bindings and statically imported policies only. A reference is
// compared to the installed policy; it never selects or loads a module.
export async function runGamePractice(kit, binding, { policyRef, consent, illegalChoice, humanChoice, handback = 'stop' }) {
  const { policy, seats } = binding;
  if (typeof policyRef !== 'string' || !exactPin.test(policyRef) || policyRef !== policy.reference) {
    throw new Error('Unsupported policy reference.');
  }
  if (typeof consent !== 'function') throw consentRequired(policyRef);
  if (typeof policy.choose !== 'function' || typeof humanChoice !== 'function' || illegalChoice === undefined ||
      seats.length < 2 || !['stop', 'timeout'].includes(handback)) throw new TypeError('Explicit game rehearsal controls required.');

  const start = performance.now();
  const match = await openGameMatch(kit, binding);
  const { host, scope, human, seatId } = match;
  const entryMs = performance.now() - start;
  const effects = [], handoffs = [], denials = {};

  async function approve(controller, authority, terms) {
    if (authority?.seatId !== seatId) throw new Error('Practice seat unavailable.');
    const id = randomUUID();
    const grant = Object.freeze({ ...scope, ...authority, id, controller, ...(terms && { terms: Object.freeze(terms) }) });
    if (await consent(grant) !== id) throw consentRequired(controller);
  }

  function record(from, to, previousAuthority, current, previousCovered, since, reason) {
    if (previousCovered || current.authority?.seatId !== seatId ||
        current.authority.generation <= previousAuthority.generation) throw new Error('Unsafe handoff.');
    handoffs.push({ from, to, seatId, generation: current.authority.generation, elapsedMs: performance.now() - since, reason });
  }

  async function switchSeat(from, to, oldView) {
    const since = performance.now();
    await transfer(match, from, to, oldView.authority);
    const previous = await snapshot(from.client);
    const next = await snapshot(to.client);
    record(from.controller, to.controller, oldView.authority, next,
      previous.authority !== null || previous.private !== null || previous.choices.length !== 0, since, 'transfer');
    return next;
  }

  async function confirm(controller, authority, revision, submissionId, client) {
    const { status } = await host.reconcile(scope, submissionId);
    const evidence = host.evidence(scope, submissionId);
    if (status !== 'applied' || evidence?.memberId !== client.memberId || evidence.seatId !== seatId ||
        evidence.revision !== revision || evidence.generation !== authority.generation ||
        effects.some(row => row.revision === revision || row.submissionId === submissionId)) {
      throw new Error('Unconfirmed or repeated effect.');
    }
    const { public: board } = await snapshot(client);
    effects.push({ controller, revision, generation: authority.generation, submissionId, status, board });
  }

  try {
    const lobbyStart = lobbySeat(await match.state());
    const opening = await snapshot(human.client);
    await approve(policyRef, opening.authority);
    denials.illegal = await refused(match.command('action', { revision: opening.revision, choice: illegalChoice }), 'illegal_choice');
    const local = await match.join(policyRef);
    const localView = await switchSeat(human, local, opening);
    const choice = await policy.choose(localView);
    const action = { ...localView.authority, revision: localView.revision, key: randomUUID(), choice };
    denials.formerHolder = await refused(match.command('action', { revision: localView.revision, choice }), 'forbidden');
    denials.wrongSeat = await refused(local.client.request('action', { ...action, seatId: seats[1].id }), 'revoked');
    const { result } = await local.client.request('action', action);
    await confirm(policyRef, localView.authority, action.revision, result.submissionId, local.client);
    const retry = (await local.client.request('action', action)).result;
    if (retry.submissionId !== result.submissionId || retry.status !== 'applied') throw new Error('Replay mismatch.');
    await switchSeat(local, human, localView);
    denials.latePolicy = await refused(local.client.request('action', action), 'revoked');
    await local.client.request('leave', {});

    // Explicit lobby samples let its bot take a turn without wall-time races.
    match.elapse(1);
    const beforePair = (await match.state()).room.game;
    const humanView = await snapshot(human.client);
    await approve(agent, humanView.authority, { leaseTtlMs });
    const since = performance.now();
    const pairing = await openPairing(kit, match, leaseTtlMs);
    try {
      const { pairCode, agentId } = await pairing.ui('pair');
      const { policy: player, close } = await kit.launchPolicy(pairing.origin, pairCode);
      try {
        const observed = await player.observe();
        const paired = pairing.agent.client;
        const view = await snapshot(paired);
        const { projection } = await pairing.ui('state');
        if (observed.status !== 'observed' || observed.agentId !== agentId || observed.generation !== view.authority.generation ||
            observed.revision !== view.revision || observed.choiceCount !== view.choices.length || !view.choices.length) {
          throw new Error('Wrong player lease or no open decision.');
        }
        record('human', agent, humanView.authority, view,
          projection.authority !== null || projection.private !== null || projection.choices.length !== 0, since, 'pair');
        denials.delegatedHuman = await refused(match.command('action', {
          revision: beforePair.revision, choice: beforePair.choices[0],
        }), 'forbidden');
        if (handback === 'stop') {
          const { submissionId } = await player.act();
          await confirm(agent, view.authority, view.revision, submissionId, paired);
          const { outcome } = await player.wait();
          if (outcome?.submissionId !== submissionId || outcome.status !== 'applied') throw new Error('Missing player outcome.');
        }
        const returning = performance.now();
        if (handback === 'timeout') match.elapse(leaseTtlMs);
        const stop = () => pairing.ui('revoke');
        if (handback === 'stop' && (await stop()).status !== 'left') throw new Error('Player handback is draining.');
        const late = await player.act();
        const code = handback === 'stop' ? 'revoked' : 'expired';
        if (late.status !== 'stopped' || late.code !== code) throw new Error('Stale player still active.');
        denials.lateAgent = late.code;
        if (handback === 'timeout' && (await stop()).status !== 'left') throw new Error('Player handback is draining.');
        record(agent, 'human', view.authority, await snapshot(human.client),
          (await player.observe()).status !== 'stopped', returning, handback);
      } finally { await close(); }
    } finally { await pairing.close(); }

    match.elapse(1);
    const returned = await match.state();
    const lobbyEnd = lobbySeat(returned);
    if (!returned.you.canAct || lobbyStart.roomId !== lobbyEnd.roomId || lobbyStart.memberId !== lobbyEnd.memberId ||
        lobbyStart.seatId !== lobbyEnd.seatId || returned.you.receipt !== null) throw new Error('Same lobby handback failed.');
    const resumed = await snapshot(human.client);
    const selected = await humanChoice(returned.room.game);
    denials.staleRevision = await refused(match.command('action', { revision: opening.revision, choice: selected }), 'stale');
    const { action: accepted } = await match.command('action', { revision: returned.room.game.revision, choice: selected });
    await confirm('human', resumed.authority, resumed.revision, accepted.submissionId, human.client);
    const { room } = await match.state();
    return { ...match.selection, ...scope, policyRef, limitation: policy.limitation, entryMs, elapsedMs: performance.now() - start,
      handoffs, effects, refused: denials, lobbyStart, lobbyEnd, initial: opening.public, final: room.game.public,
      cost: { paidRequests: 0, authorizedStroops: '0', chargedStroops: '0' } };
  } finally { await match.close(); }
}
