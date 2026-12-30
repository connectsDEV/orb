import { post, snapshot } from './match.mjs';

export async function openPairing(kit, match, leaseTtlMs) {
  const { host, human, clock, scope, selection, operator, authorizeHuman, seatId } = match;
  let agent;
  const pairing = await kit.listenPlayerPairing({ scope, selection, operator, human: human.client, seatId,
    participantId: human.principal, authorizeHuman, clock, leaseTtlMs, admit: host.admit,
    seatAuthority: host.seatAuthority, surrenderSeat: host.surrenderSeat, surrenderedSeat: host.surrenderedSeat,
    connectAgent(principal) {
      agent = match.connect(principal, 'player-mcp');
      return agent.client;
    },
    async reconnectHuman({ participantId, memberId, cursor }) {
      if (await authorizeHuman() !== participantId) throw new Error('Lobby session lost.');
      const { client } = match.connect(participantId, human.controller);
      await client.request('resume', { ...selection, memberId, after: cursor }, scope);
      human.client = client;
      return client;
    },
  });
  const { origin, hash } = new URL(pairing.uiUrl);
  return { origin, ui: route => post(`${origin}/ui/${route}`, hash.slice(1), {}), close: pairing.close,
    get agent() { return agent; } };
}

// Two separately paired leases: Stop after a confirmed action, then let a new
// lease expire without acting. Only an unplayed decision may use the fallback.
export async function playerTurns({ kit, match, local, approve, record, swap, playLocal, confirm }) {
  const { human } = match;
  const controller = 'player-mcp';
  const leaseTtlMs = 500;
  const pairing = await openPairing(kit, match, leaseTtlMs);
  const { origin, ui } = pairing;
  async function paired(timeout) {
    await approve(controller, (await snapshot(human.client)).authority, { leaseTtlMs });
    const start = performance.now();
    const { pairCode, agentId } = await ui('pair');
    const { policy, close } = await kit.launchPolicy(origin, pairCode);
    try {
      const observed = await policy.observe();
      const view = await record(human, pairing.agent, (await ui('state')).projection.private !== null, start, 'pair');
      if (observed.status !== 'observed' || observed.agentId !== agentId || observed.generation !== view.authority.generation ||
          observed.choiceCount !== view.choices.length) throw new Error('Wrong player lease.');
      if (!timeout) {
        const action = await policy.act();
        await confirm(controller, observed.generation, action.submissionId);
        const { outcome } = await policy.wait();
        if (outcome?.submissionId !== action.submissionId || outcome.status !== 'applied') throw new Error('Missing player outcome.');
      }
      const returning = performance.now();
      if (timeout) match.elapse(leaseTtlMs);
      else await ui('revoke');
      const stale = await policy.act();
      if (stale.status !== 'stopped' || stale.code !== (timeout ? 'expired' : 'revoked')) throw new Error('Stale player still active.');
      if (timeout) await ui('revoke');
      const after = await policy.observe();
      await record(pairing.agent, human, after.status !== 'stopped', returning, timeout ? 'timeout' : 'stop');
      return stale.code;
    } finally { await close(); }
  }
  try {
    const stop = await paired(false);
    await match.nextTurn();
    const timeout = await paired(true);
    await playLocal(await swap(human, local, 'timeout-fallback'));
    return { stop, timeout };
  } finally { await pairing.close(); }
}
