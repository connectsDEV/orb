import { randomUUID } from 'node:crypto';
import { openMatch, snapshot } from './match.mjs';
import { playerTurns } from './player.mjs';
import { sponsoredTurns } from './sponsored.mjs';

const pin = '@bagle/practice-policy@0.1.0';

async function refused(work, code) {
  try { await work; }
  catch (error) { if (error.code === code) return code; throw error; }
  throw new Error(`Expected refusal: ${code}`);
}

/** Trusted local host only. The installed policy is fixed; a reference never loads code. */
export async function runPractice(kit, { policyRef, consent, synthetic = false, selfReportedTokens = null }) {
  if (policyRef !== pin || kit.policy.reference !== pin) throw new Error('Unsupported policy reference.');
  if (typeof consent !== 'function' || typeof synthetic !== 'boolean') throw new Error('Explicit practice controls required.');
  if (selfReportedTokens !== null && (!Number.isSafeInteger(selfReportedTokens) || selfReportedTokens < 0)) {
    throw new Error('Invalid player token self-report.');
  }
  const started = performance.now();
  const match = await openMatch(kit);
  const { host, human, scope, clock } = match;
  const report = { policyRef, limitation: kit.policy.limitation, buildId: scope.buildId, roomId: scope.roomId,
    entryMs: performance.now() - started, handoffs: [], effects: [], refused: {}, sponsorship: null };

  async function approve(controller, binding, terms) {
    const id = randomUUID();
    const grant = { id, roomId: scope.roomId, ...binding, controller, ...(terms && { terms: structuredClone(terms) }) };
    if (await consent(Object.freeze(grant)) !== id) throw new Error(`Consent refused for ${controller}.`);
  }
  async function record(from, to, previousPrivate, start, reason) {
    const view = await snapshot(to.client);
    if (previousPrivate || view.authority?.seatId !== 'L' || !view.private || view.private.intent !== null) {
      throw new Error('Unsafe handoff projection.');
    }
    report.handoffs.push({ from: from.controller, to: to.controller, reason, generation: view.authority.generation,
      previousPrivate, recipientPrivate: view.private !== null, previousIntent: view.private.intent !== null,
      elapsedMs: performance.now() - start });
    return view;
  }
  async function swap(from, to, reason = 'switch') {
    const { authority } = await snapshot(from.client);
    await approve(to.controller, authority);
    const start = performance.now();
    const locator = { ...authority, surrenderId: randomUUID() };
    const recipient = { memberId: to.client.memberId, expiresAtMs: clock() + 5000 };
    await host.surrenderSeat(scope, { ...locator, principal: from.principal, memberId: from.client.memberId, recipient });
    const { offerId } = await host.offerAfterSurrender(scope, { ...locator, ...recipient });
    await to.client.request('claim', { offerId });
    return record(from, to, (await snapshot(from.client)).private !== null, start, reason);
  }
  async function confirm(controller, generation, submissionId) {
    const { status } = await host.reconcile(scope, submissionId);
    const evidence = host.evidence(scope, submissionId);
    if (status !== 'applied' || evidence.seatId !== 'L' || evidence.generation !== generation ||
        report.effects.some(row => row.turn === evidence.revision)) throw new Error('Unconfirmed or repeated effect.');
    report.effects.push({ controller, generation, turn: evidence.revision, submissionId, status });
  }
  try {
    const initial = await snapshot(human.client);
    report.refused.illegal = await refused(match.command('action', { turn: 1, choice: 'grant-budget' }), 'illegal_choice');
    const { action } = await match.command('action', { turn: 1, choice: 'hold' });
    await confirm('human', initial.authority.generation, action.submissionId);
    await match.nextTurn();
    const local = await match.join(pin);
    async function playLocal(view) {
      const choice = kit.policy.choose(view);
      if (!view.choices.includes(choice)) throw new Error('No legal fallback.');
      const command = { ...view.authority, revision: view.revision, key: randomUUID(), choice };
      const { result } = await local.client.request('action', command);
      await confirm(pin, command.generation, result.submissionId);
      const retry = await local.client.request('action', command);
      if (retry.result.submissionId !== result.submissionId || retry.result.status !== 'applied') throw new Error('Replay mismatch.');
      return command;
    }
    const view = await swap(human, local);
    report.refused.formerHolder = await refused(match.command('action', { turn: 2, choice: 'push' }), 'forbidden');
    report.refused.wrongSeat = await refused(local.client.request('action', { ...view.authority,
      seatId: 'R', revision: view.revision, key: randomUUID(), choice: 'push' }), 'revoked');
    const old = await playLocal(view);
    await swap(local, human);
    report.refused.lateAction = await refused(local.client.request('action', old), 'revoked');
    await match.nextTurn();
    const session = { kit, match, local, approve, record, swap, playLocal, confirm, refused };
    report.player = { ...await playerTurns(session), selfReportedTokens, measuredTokens: null };
    if (synthetic) report.sponsorship = await sponsoredTurns(session);
    const applied = [], botEffects = [];
    for (const [submissionId, label] of match.effects()) {
      const { seatId, revision, generation, status } = host.evidence(scope, submissionId);
      if (seatId === 'L') applied.push([submissionId, label]);
      else {
        if (label !== `Bot R:${generation}` || status !== 'applied') throw new Error('Unconfirmed lobby bot effect.');
        botEffects.push({ turn: revision, submissionId });
      }
    }
    if (botEffects.length !== report.effects.length || botEffects.some((row, i) => row.turn !== i + 1)) {
      throw new Error('Missing or repeated lobby bot move.');
    }
    if (applied.length !== report.effects.length || applied.some(([id, label], i) => {
      const row = report.effects[i];
      return id !== row.submissionId || label !== `${row.controller}:${row.generation}`;
    })) throw new Error('Beacon and room attribution disagree.');
    return { ...report, botEffects, elapsedMs: performance.now() - started };
  } finally { await match.close(); }
}
