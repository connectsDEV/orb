import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import { createRoomClient } from '@bagle/room';
import { createRoomHost, listenLoopback } from '@bagle/room/node';
import { beacon, beaconBuild, beaconDefinition, createBeaconGame, openBeaconGameStore } from '@bagle/room/beacon';
import { choose, rules } from './rules.mjs';

const snapshot = async client => (await client.request('snapshot', {})).result;
const command = (view, choice) => ({ ...view.authority, revision: view.revision, key: randomUUID(), choice });

async function refusal(request, expected) {
  try { await request; }
  catch (error) { if (error.code === expected) return expected; throw error; }
  throw new Error(`Expected ${expected}.`);
}

const expired = Symbol();
async function timedConsent(slot, grant, interrupted) {
  let timer;
  try {
    const cutoff = new Promise(resolve => { timer = setTimeout(resolve, rules.decisionMs, expired); });
    const pending = [slot.consent(grant), cutoff];
    if (interrupted) pending.push(interrupted);
    return await Promise.race(pending);
  } finally { clearTimeout(timer); }
}

// The controller gets exactly its projection. The entrant approves a scope, not a choice.
async function decide(player, view) {
  const { slot, seatId, client } = player;
  if (player.fallback || slot.stopped) return null;
  const grant = Object.freeze({ kind: 'decision', id: randomUUID(), entry: slot.entry,
    roomId: client.scope.roomId, seatId, generation: view.authority.generation, turn: view.revision, rules });
  const start = performance.now();
  const answer = await timedConsent(slot, grant);
  if (slot.stopped) return null;
  const choice = answer === grant.id && performance.now() - start < rules.decisionMs ? choose(slot.pin, view) : null;
  const elapsedMs = performance.now() - start;
  if (elapsedMs >= rules.decisionMs || answer === expired) slot.stopped = 'timeout';
  else if (answer !== grant.id) slot.stopped = 'revoked';
  else if (!view.choices.includes(choice)) slot.stopped = 'illegal_choice';
  else return { choice, consent: grant.id, elapsedMs };
  return null;
}

export async function playLeg(pair, interrupted) {
  const started = performance.now();
  const labels = new Map();
  let time = 0, game, carrier;
  const clock = () => time;
  const binding = beaconDefinition(({ scope }) => {
    game = createBeaconGame({ scope, startMs: time, clock, store: openBeaconGameStore(':memory:'),
      label: memberId => labels.get(memberId) });
    return request => {
      const reply = game.exchange(request);
      if (request.op === 'submit' && reply.result?.status === 'proposed') game.report(request.data.submissionId);
      return reply;
    };
  });
  const host = createRoomHost({ clock, games: [binding] });
  function connect(role, principal) {
    const token = carrier.credential({ role, principal, ...beaconBuild });
    return createRoomClient({ url: carrier.url, token });
  }
  try {
    carrier = await listenLoopback(host);
    const operator = connect('host', randomUUID());
    const { scope } = await operator.request('create', beacon);
    const { roomId } = scope;
    const seats = [], players = [], handoffs = [], effects = [];

    async function claim(seatId, label, slot) {
      const begin = performance.now();
      const principal = randomUUID();
      const client = connect('participant', principal);
      const expiresAtMs = time + rules.turnMs;
      const admission = host.admit(scope, principal, expiresAtMs);
      const { result: { memberId, projection } } = await client.request('join', { ...beacon, admission }, scope);
      if (projection.private !== null || projection.authority || projection.choices.length) throw new Error('Unseated access.');
      labels.set(memberId, label);
      const { result: { offerId } } = await operator.request('offer', { seatId, memberId, expiresAtMs });
      const consent = randomUUID();
      if (slot) {
        const grant = Object.freeze({ kind: 'pair', id: consent, roomId, seatId, memberId, entry: slot.entry, rules });
        if (pair.some(s => s.stopped)) throw new Error('Pair interrupted.');
        const requested = performance.now();
        const answer = await timedConsent(slot, grant, interrupted);
        if (pair.some(s => s.stopped)) throw new Error('Pair interrupted.');
        if (answer === expired || performance.now() - requested >= rules.decisionMs) throw new Error('Pair timeout.');
        if (answer !== consent) throw new Error('Pair consent refused.');
      }
      const { result: authority } = await client.request('claim', { offerId });
      const view = await snapshot(client);
      if (!same(view.authority, authority) || authority.seatId !== seatId || view.private?.intent !== null ||
          !view.choices.includes('hold')) throw new Error('Unsafe claim.');
      return { client, view, receipt: { seatId, memberId, generation: authority.generation,
        beforePrivate: projection.private !== null, afterPrivate: view.private !== null,
        elapsedMs: performance.now() - begin, ...(slot && { registration: slot.entry.registration, consent }) } };
    }

    for (const [i, seatId] of ['L', 'R'].entries()) {
      const slot = pair[i];
      const { client, view, receipt } = await claim(seatId, slot.pin.author, slot);
      const other = i ? 'L' : 'R';
      receipt.refused = {
        illegal: await refusal(client.request('action', command(view, 'grant-budget')), 'illegal_choice'),
        wrongSeat: await refusal(client.request('action', { ...command(view, 'push'), seatId: other }), 'revoked'),
        offer: await refusal(client.request('offer', { seatId: other, memberId: client.memberId, expiresAtMs: rules.turnMs }), 'forbidden'),
      };
      seats.push(receipt);
      players.push({ slot, seatId, client });
    }

    async function fallback(player, view) {
      const begin = performance.now();
      const { client, slot, seatId } = player;
      const { result } = await operator.request('revoke', view.authority);
      if (result.status !== 'vacant') throw new Error('Unresolved effect.');
      const former = await snapshot(client);
      if (former.private !== null || former.authority || former.choices.length) throw new Error('Revocation failed.');
      const next = await claim(seatId, 'Fallback', null);
      const late = await refusal(client.request('action', command(view, 'push')), 'revoked');
      handoffs.push({ ...next.receipt, turn: view.revision, reason: slot.stopped, late,
        formerPrivate: former.private !== null, elapsedMs: performance.now() - begin });
      player.client = next.client;
      player.fallback = true;
      return next.view;
    }

    const start = (await snapshot(players[0].client)).public;
    let finish = start;
    while (finish.winner === null) {
      if (effects.length >= rules.turnsPerLeg * 2) throw new Error('Decision budget exceeded.');
      // Both observe before either acts. No opponent intent, operator, token or callback enters choose().
      const views = await Promise.all(players.map(p => snapshot(p.client)));
      for (const [i, view] of views.entries()) {
        if (!same(view.public, finish) || view.authority?.seatId !== players[i].seatId || view.private?.intent !== null ||
            view.revision !== finish.turn || view.deadlineMs !== time + rules.turnMs) throw new Error('Incomparable projection.');
      }
      // A synchronous callback must not consume the other seat's wall-clock allowance.
      const decisions = [];
      for (const [i, player] of players.entries()) decisions.push(await decide(player, views[i]));
      for (const [i, player] of players.entries()) {
        if (player.slot.stopped && !player.fallback) views[i] = await fallback(player, views[i]);
        const { client } = player;
        const decision = player.fallback ? { choice: 'hold', consent: null } : decisions[i];
        const view = views[i];
        const { result: { submissionId } } = await client.request('action', command(view, decision.choice));
        const outcome = await host.reconcile(scope, submissionId);
        const evidence = host.evidence(scope, submissionId);
        const intent = (await snapshot(client)).private?.intent;
        if (outcome.status !== 'applied' || !same(intent, { submissionId, choice: decision.choice, status: 'applied' }) ||
            !same(evidence, { ...scope, memberId: client.memberId, ...view.authority, revision: view.revision,
              submissionId, status: 'applied' })) throw new Error('Unconfirmed room effect.');
        effects.push({ ...evidence, ...decision });
      }
      time += rules.turnMs;
      await host.advance(scope);
      finish = (await snapshot(players[0].client)).public;
    }
    const applied = game.effects();
    if (!same(applied, effects.map(row => [row.submissionId, `${labels.get(row.memberId)}:${row.generation}`]))) {
      throw new Error('Game effect mismatch.');
    }
    await operator.request('close', {});
    return { roomId, seats, start, finish, effects, applied, handoffs, elapsedMs: performance.now() - started };
  } finally {
    try { await carrier?.close(); }
    finally { try { await host.shutdown(); } finally { game?.stop(); } }
  }
}
