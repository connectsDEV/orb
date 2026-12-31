import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { CampaignBook } from '../../tools/stellar/campaign.mjs';
import { orderedCaptureHistory, replayFunding, validateDeposits, validateStage } from '../../tools/stellar/capture.mjs';
import { openFiles } from '../../tools/stellar/operator-files.mjs';
import { openSyntheticChannel } from '../../tools/stellar/session.mjs';
import { decodeTransfers } from '../../tools/stellar/xdr.mjs';
import { charge, openSponsor } from '../../tools/sponsor/index.mjs';
import { describeOtari } from '../../tools/sponsor/otari.mjs';
import { amount, CHANNEL_STAGES, DEPOSIT_STAGES, exact, hexId, insist, itemize, opaque, positive, same, SCHEMA,
  scopeKeys, SOURCE, STAGES, TARIFF, usd, validatePricing } from './accounting.mjs';

const bytes = value => Buffer.from(JSON.stringify(value));
export const digest = value => createHash('sha256').update(bytes(value)).digest('hex');
const isDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const id = () => randomBytes(16).toString('hex');
const alias = (...values) => digest(values).slice(0, 32);
const bindingKeys = ['memberId', 'seatId', 'generation', 'revision'];
const effectBinding = [...scopeKeys, ...bindingKeys];
const principal = value => value !== null && typeof value === 'object';

/** Open one operator-owned allocation. This API is Node-only and authorizes no external operations. */
export function openSponsorship({ directory, approval, approvedDigest }, {
  operator, sponsor, roomHost, verifyPlayer, seatClient, makeMessages, choose, completeSynthetic, authorizeFixture,
  admitAttempt, recoveryOnly = false,
}) {
  insist(isDigest(approvedDigest) && timingSafeEqual(Buffer.from(digest(approval)), Buffer.from(approvedDigest)) &&
    exact(approval, ['source', 'scope', 'funding', 'stages', 'expiresAt', 'activity', 'otari', 'catalog', 'services']) &&
    approval.source === SOURCE, 'Expected an exact offline approval.');
  const { scope, funding, stages: pinsOfStages, expiresAt, activity, otari, catalog, services } = structuredClone(approval);
  const { pins, routes, allowedSources } = funding;
  insist(exact(scope, scopeKeys) && scopeKeys.every(key => opaque(scope[key])) && positive(expiresAt) && opaque(activity) &&
    exact(funding, ['pins', 'routes', 'allowedSources', 'depositStroops']) && Array.isArray(routes) && routes.length === 2 &&
    routes.every(route => hexId(route.campaignId) && amount(route.routeId)) && routes[0].campaignId === pins.campaignId &&
    amount(pins.capStroops) && pins.capStroops !== '0' && hexId(pins.releaseId) &&
    exact(otari, ['port', 'provider', 'model', 'servedModel', 'maximumPromptTokens', 'maximumOutputTokens', 'framingTokens', 'timeoutMs']) &&
    Object.keys(pinsOfStages).every(kind => STAGES.includes(kind) && isDigest(pinsOfStages[kind])) &&
    [...DEPOSIT_STAGES, 'release', 'open'].every(kind => Object.hasOwn(pinsOfStages, kind)) &&
    Number(Object.hasOwn(pinsOfStages, 'close')) + Number(Object.hasOwn(pinsOfStages, 'close_start')) <= 1 &&
    (!pinsOfStages.refund || pinsOfStages.close || pinsOfStages.close_start) &&
    principal(operator) && principal(sponsor) && operator !== sponsor &&
    [roomHost?.evidenceByKey, verifyPlayer, seatClient, makeMessages, choose, completeSynthetic, authorizeFixture].every(fn => typeof fn === 'function'),
  'Invalid offline sponsorship configuration.');
  validatePricing(catalog, services);
  const { provider, servedModel, maximumPromptTokens, maximumOutputTokens } = describeOtari(otari);
  const maximumTokens = { promptTokens: String(maximumPromptTokens), outputTokens: String(maximumOutputTokens) };
  const maximumLiabilityStroops = String(charge(maximumPromptTokens, maximumOutputTokens));
  insist(BigInt(maximumLiabilityStroops) <= BigInt(pins.capStroops), 'Reservation exceeds the funded allocation.');
  const files = openFiles(directory, pins.releaseId, approvedDigest, { mode: SOURCE });
  let book, channel, meter, closed = false, stopped = false;
  const lifetime = new AbortController();
  const grants = new WeakMap();
  const consentedPlayers = new WeakSet();
  const pending = new Set();
  let authorizing = Promise.resolve();

  function openMeter(recovery) {
    meter = openSponsor({ path: files.path('meter.sqlite'), sessionId: pins.releaseId, capStroops: pins.capStroops,
      expiresAt, otari, platformPin: approvedDigest, settlementOnly: recovery, requireExisting: recovery }, { completeSynthetic });
    if (!recovery) files.write('started', Buffer.from(approvedDigest));
  }

  function dispose() {
    try { meter?.close(); } finally {
      try { channel?.close(); } finally { try { book?.close(); } finally { files.close(); } }
    }
  }
  try {
    book = new CampaignBook(files.campaignPath, { ...pins, routes, allowedSources });
    channel = openSyntheticChannel(files.path('channel.sqlite'), pins, book, routes);
    if (channel.status().phase !== 'initial') files.bindChannel(pins.instance);
    if (recoveryOnly || files.read('started') || existsSync(files.path('meter.sqlite'))) {
      openMeter(true);
      stopped = true; // A stopped or interrupted allocation is settlement-only, even before funding.
    }
  } catch (error) { dispose(); throw error; }

  function usable() { insist(!closed, 'Sponsorship is closed.'); }
  function operating(actor) { usable(); insist(actor === operator, 'Sponsorship authority required.'); }
  function readAccess(actor) {
    usable(); insist(actor === operator || actor === sponsor, 'Evidence authority required.');
  }
  function active() {
    if (closed || stopped || Date.now() >= expiresAt || channel.status().phase !== 'active' || !meter) return false;
    const state = meter.snapshot(), channelState = channel.status();
    return !state.stopReason && state.authorizedStroops === channelState.authorizedStroops &&
      !book.balance(pins.campaignId).stopped;
  }
  function approvedCapture(kind, capture) {
    insist(Object.hasOwn(pinsOfStages, kind) && digest(capture) === pinsOfStages[kind], 'Capture is not the approved fixture.');
    return capture;
  }
  function saved(kind) {
    const record = files.read(`${kind}.json`);
    if (!record) return null;
    return approvedCapture(kind, JSON.parse(record));
  }
  function archive(kind, capture) {
    const prior = saved(kind);
    if (!prior) files.write(`${kind}.json`, bytes(capture));
  }
  function captured(observations) {
    const history = Object.fromEntries([...DEPOSIT_STAGES, ...Object.keys(observations)].map(kind => [kind, saved(kind)]));
    insist(Object.entries(observations).every(([kind, hash]) => history[kind]?.transaction.hash === hash),
      'Missing approved journal capture.');
    return history;
  }
  function credited(actor, first, second) {
    operating(actor);
    const captures = { 'deposit-a': approvedCapture('deposit-a', first), 'deposit-b': approvedCapture('deposit-b', second) };
    const deposits = validateDeposits(funding, captures);
    orderedCaptureHistory(captures);
    files.bindPair(...deposits.map(deposit => deposit.transactionHash));
    for (const [kind, capture] of Object.entries(captures)) archive(kind, capture);
    return deposits.map(deposit => ({ campaignId: routes.find(route => route.routeId === deposit.routeId).campaignId,
      applied: book.credit(deposit).applied }));
  }
  function prepare(actor, kind) {
    operating(actor);
    if (kind === 'release') {
      insist(!stopped && Date.now() < expiresAt, 'Sponsorship is stopped.');
      const first = saved('deposit-a'), second = saved('deposit-b');
      insist(first && second, 'Approved credits required.');
      credited(actor, first, second); // Cover interruption between archiving the pair and crediting both routes.
      files.bindChannel(pins.instance);
      return channel.prepareRelease();
    }
    if (kind === 'open') {
      insist(!stopped && Date.now() < expiresAt, 'Sponsorship is stopped.');
      return channel.prepareOpen();
    }
    if (kind === 'close') {
      insist(stopped || meter?.snapshot().stopReason, 'Stop before preparing close.');
      return channel.prepareClose(meter);
    }
    insist(kind === 'refund', 'Unknown fixture operation.');
    // No caller-supplied ledger clock. The independently checked fixture refund phase/ledger is used.
    const capture = saved('refund');
    insist(capture, 'Archive the approved refund capture before preparing a refund.');
    return channel.prepareRefund(validateStage(funding, 'refund', capture).ledger);
  }
  function observe(actor, kind, capture) {
    operating(actor);
    insist(CHANNEL_STAGES.includes(kind), 'Unknown fixture observation.');
    approvedCapture(kind, capture);
    const previous = channel.status();
    const history = { ...captured(previous.observations), [kind]: capture };
    if (kind === 'release') replayFunding(funding, history);
    else orderedCaptureHistory(history);
    if (kind === 'refund' && previous.phase === 'refund-pending') {
      validateStage(funding, kind, capture);
      archive(kind, capture);
      prepare(actor, 'refund');
    }
    if (previous.observations[kind] === capture.transaction.hash && saved(kind)) {
      if (kind === 'open' && previous.phase === 'active' && !meter) openMeter(false);
      return previous.phase;
    }
    const state = channel.observe(kind, capture, () => archive(kind, capture));
    if (kind === 'open' && !meter) openMeter(false);
    return state.phase;
  }

  function player(actor, binding) {
    return principal(actor) && actor !== operator && actor !== sponsor && exact(binding, bindingKeys) &&
      opaque(binding.memberId) && opaque(binding.seatId) && positive(binding.generation) && positive(binding.revision) &&
      verifyPlayer(actor, { ...scope, ...binding }) === true;
  }
  function offer(actor, binding) {
    usable();
    if (!player(actor, binding) || !active() || BigInt(meter.snapshot().availableStroops) < BigInt(maximumLiabilityStroops)) return null;
    const terms = { offerId: id(), source: SOURCE, scope: { ...scope }, seatId: binding.seatId,
      generation: binding.generation, revision: binding.revision, activity, provider, servedModel, routeId: pins.routeId,
      tariff: TARIFF, maximumLiabilityStroops, capStroops: pins.capStroops, currency: 'XLM:stroop', expiresAt,
      consentRequired: true, stopAvailable: true, freeFallback: true };
    grants.set(actor, { terms, binding: { ...binding }, consent: false });
    return structuredClone(terms);
  }
  function consent(actor, value) {
    usable();
    const grant = grants.get(actor);
    if (!grant || grant.consent || !exact(value, ['offerId', 'consent']) || value.offerId !== grant.terms.offerId ||
        value.consent !== true || !player(actor, grant.binding) || !active()) return false;
    grant.consent = true;
    consentedPlayers.add(actor);
    return true;
  }
  function fence() {
    if (stopped) return;
    stopped = true;
    try {
      if (!meter) openMeter(false);
      meter.stop();
    } finally { lifetime.abort(); }
  }
  function stop(actor) {
    usable();
    insist(actor === operator || actor === sponsor || consentedPlayers.has(actor), 'Sponsorship authority required.');
    fence();
  }

  async function projected(client, binding) {
    try {
      if (client?.memberId !== binding.memberId || !same(client.scope, scope, scopeKeys)) return null;
      const requestedAt = Date.now();
      const { result, serverTimeMs } = await client.request('snapshot', {}, { ...scope });
      if (client.memberId !== binding.memberId || !same(client.scope, scope, scopeKeys) ||
          !same(result?.authority, binding, ['seatId', 'generation']) || result.revision !== binding.revision ||
          !positive(result.deadlineMs) || !Number.isSafeInteger(serverTimeMs) || serverTimeMs >= result.deadlineMs ||
          !result.choices?.length) return null;
      // The sampled server time occurred after the call started, not at receipt.
      // Use the lower bound so transport time never extends the decision window.
      return { publicState: result.public, deadline: requestedAt + (result.deadlineMs - serverTimeMs) };
    } catch { return null; }
  }
  function attempt(actor, playerActor, offerId) {
    operating(actor);
    const grant = grants.get(playerActor);
    if (!grant || grant.terms.offerId !== offerId || !grant.consent || !player(playerActor, grant.binding) || !active()) {
      return Promise.resolve({ status: 'denied' });
    }
    grants.delete(playerActor);
    const work = run(playerActor, grant.binding);
    pending.add(work);
    return work.finally(() => pending.delete(work));
  }
  async function run(actor, binding) {
    const bound = { ...scope, ...binding };
    const client = seatClient(bound);
    const first = await projected(client, binding);
    if (!first || !player(actor, binding) || !active()) return { status: 'denied' };
    // A new controller generation does not create a new obligation for the same
    // room seat and decision. The generation is still part of the effect join.
    const attemptId = id(), decisionId = alias(pins.releaseId, ...scopeKeys.map(key => scope[key]), binding.seatId, binding.revision);
    const messages = makeMessages({ activity, publicState: first.publicState });
    const deadline = Math.min(expiresAt, first.deadline);
    if (admitAttempt && admitAttempt(deadline, attemptId) !== true) return { status: 'denied' };
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { status: 'late' };
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(Math.min(remaining, 2_147_483_647))]);
    const measured = await meter.run({ seatId: alias(pins.releaseId, binding.seatId), decisionId, attemptId, messages, signal, room: bound });
    const result = status => ({ attemptId, status });
    if (measured.status !== 'measured') return result(measured.status);
    if (measured.chargeStroops === '0') return result('no-charge');
    const noDelivery = status => { meter.noteRoomDelivery(attemptId, status); return result(status); };
    const authorization = authorizing.then(async () => {
      if (!active()) return 'unreconciled';
      if (signal.aborted || Date.now() >= Math.min(first.deadline, expiresAt)) {
        fence();
        return 'late';
      }
      // A lost response leaves the exact intent unresolved; Stop prevents new work, not reconciliation.
      try {
        const intent = channel.request(meter, attemptId);
        if (!intent) return 'unreconciled';
        channel.acceptFixture(meter, await authorizeFixture(Object.freeze({ ...intent }), lifetime.signal));
        return 'acknowledged';
      } catch { fence(); return 'unreconciled'; }
    });
    authorizing = authorization.catch(() => {});
    const status = await authorization;
    if (status !== 'acknowledged') return status === 'late' ? noDelivery(status) : result(status);
    const current = await projected(client, binding);
    if (stopped || signal.aborted || !current || !player(actor, binding) || Date.now() >= Math.min(first.deadline, current.deadline, expiresAt)) {
      return noDelivery(stopped ? 'stopped' : 'late');
    }
    let choice;
    try { choice = choose(measured.text, activity); } catch { return noDelivery('invalid-choice'); }
    if (choice === null || choice === undefined) return noDelivery('invalid-choice');
    if (!meter.claimRoomDispatch(attemptId)) return noDelivery('stopped');
    try {
      await client.request('action', { seatId: binding.seatId, generation: binding.generation,
        revision: binding.revision, key: attemptId, choice }, { ...scope });
    } catch { /* The trusted journal, not the transport reply, decides the effect. */ }
    return result(effectFor({ attemptId, binding: bound, dispatchClaimed: true }).status);
  }
  function effectFor(row) {
    if (!row.dispatchClaimed) return { submissionId: null, status: 'not-submitted' };
    const { memberId, seatId, generation } = row.binding;
    const effect = roomHost.evidenceByKey({ ...scope }, { memberId, seatId, generation, key: row.attemptId });
    if (!effect) return { submissionId: null, status: 'unknown' };
    insist(same(effect, row.binding, effectBinding) && opaque(effect.submissionId) &&
      ['applied', 'rejected', 'proposed'].includes(effect.status), 'Room evidence does not match the original submission.');
    return { submissionId: effect.submissionId, status: effect.status === 'applied' ? 'accepted' :
      effect.status === 'proposed' ? 'unknown' : 'rejected' };
  }

  function reconcileAuthorization(actor, assertion) {
    operating(actor);
    insist(meter?.pendingAuthorization(), 'No stopped fixture authorization to reconcile.');
    if (assertion?.unsigned === true) {
      insist(exact(assertion, ['unsigned', 'authorizationId', 'cumulativeStroops']) &&
        channel.status().authorizedStroops === meter.snapshot().authorizedStroops &&
        meter.abandonUnsignedAuthorization(assertion) === 'released', 'No matching unissued authorization.');
    } else channel.acceptFixture(meter, assertion);
  }

  // Export the independently observed room side without amounts, model output,
  // private observations or member identities. The attempt key is server-issued.
  function readEffects(actor) {
    readAccess(actor);
    const effects = (meter?.platformEvidence().rooms ?? []).filter(row => row.dispatchClaimed).map(row => {
      const { seatId, generation, revision } = row.binding;
      return { ...scope, attemptId: row.attemptId, seatId, generation, revision, ...effectFor(row) };
    });
    return { schema: SCHEMA, source: SOURCE, scope: { ...scope }, allocationId: pins.releaseId, effects };
  }

  function money(includeOtherCampaign) {
    const state = channel.status();
    const admitted = meter?.platformEvidence();
    const history = captured(state.observations);
    orderedCaptureHistory(history);
    const fundingReplay = history.release ? replayFunding(funding, history) : null;
    const close = history.close ?? history.close_start;
    const payout = history.close ? decodeTransfers(history.close.chain, history.close.transaction, history.close.coordinates)
      .find(transfer => transfer.from === pins.instance && transfer.to === pins.recipient)?.amountStroops : close ? '0' : null;
    const refundStage = history.refund ? 'refund' : history.close ? 'close' : null;
    const refund = refundStage ? validateStage(funding, refundStage, history[refundStage]).transfer : null;
    const recovered = refund?.amountStroops ?? (state.phase === 'reconciled' ? '0' : null);
    const fees = Object.entries(history).filter(([kind, capture]) => capture && (includeOtherCampaign || kind !== 'deposit-b')).map(([kind, capture]) =>
      ({ kind, transactionId: alias(pins.releaseId, capture.transaction.hash), feeStroops: capture.transaction.feeStroops }));
    const settlement = { phase: state.phase, currency: 'XLM:stroop', provenance: SOURCE, closeObserved: Boolean(close),
      effectiveAt: state.effectiveAt, authorizedStroops: admitted?.authorizedStroops ?? '0',
      channelAuthorizedStroops: state.authorizedStroops, pendingHoldStroops: admitted?.heldStroops ?? '0',
      payoutStroops: payout, refundStroops: recovered, refundSource: refund ? refundStage : null,
      unrecoveredStroops: state.observations.open ? String(BigInt(pins.capStroops) - BigInt(payout ?? 0) - BigInt(recovered ?? 0)) : null,
      fees, totalFeesStroops: String(fees.reduce((sum, fee) => sum + BigInt(fee.feeStroops), 0n)) };
    return { admitted, fundingReplay, settlement };
  }
  function read(actor) {
    readAccess(actor);
    const { admitted, fundingReplay, settlement } = money(actor === operator);
    const evidence = meter?.evidence().operator;
    const diagnostics = new Map(meter?.diagnostics().map(row => [row.attemptId, row]));
    const receipts = new Map(evidence?.receipts.map(row => [row.attemptId, row]));
    const attempts = new Map(evidence?.attempts.map(row => [row.attemptId, row]));
    const intentIds = new Map(admitted?.authorizations.map(row => [row.attemptId, row.authorizationId]));
    const rows = (admitted?.rooms ?? []).map(binding => {
      const { attemptId, dispatchClaimed, deliveryNote, lateResult } = binding;
      const { seatId, generation, revision } = binding.binding;
      const { decisionId, reservationStroops } = attempts.get(attemptId);
      const diagnostic = diagnostics.get(attemptId), receipt = receipts.get(attemptId);
      const { submissionId, status: effectStatus } = effectFor(binding);
      if (effectStatus === 'accepted' && actor === operator && !evidence.actions.some(action => action.actionId === alias(scope.roomId, submissionId))) {
        meter.recordAction({ actionId: alias(scope.roomId, submissionId), decisionId, receiptId: receipt?.receiptId });
      }
      const providerReportedUsd = usd(diagnostic.providerCost);
      const raw = { attemptId, decisionId, seatId, generation, revision, reservationStroops, maximumTokens: { ...maximumTokens },
        status: diagnostic.status, reason: diagnostic.reason,
        requestGroupId: diagnostic.requestId && alias(pins.releaseId, 'request', diagnostic.requestId),
        requestGenerationId: diagnostic.generationId && alias(pins.releaseId, 'generation', diagnostic.generationId),
        usage: diagnostic.usage, providerReportedUsd, gatewayEstimateUsd: providerReportedUsd === usd(diagnostic.gatewayCost)
          ? null : usd(diagnostic.gatewayCost), tariffStroops: receipt?.chargeStroops ?? null,
        receiptId: receipt?.receiptId ?? null, authorizationId: receipt ? receipt.authorizationId : intentIds.get(attemptId) ?? null,
        dispatchClaimed, deliveryNote, lateResult, submissionId, effectStatus };
      return { ...raw, costs: itemize(raw, catalog, services) };
    });
    const campaigns = routes.filter(route => actor === operator || route.campaignId === pins.campaignId).map(route => {
      const { treasuryHeldStroops, spentStroops, creditedStroops, reservedStroops, releasedStroops, releasableStroops, stopped } =
        book.balance(route.campaignId);
      return { campaignId: route.campaignId, routeId: route.routeId, treasuryHeldStroops, spentStroops, creditedStroops,
        reservedStroops, releasedStroops, releasableStroops, stopped };
    });
    const bookAllocation = book.allocation(pins.releaseId);
    const allocation = bookAllocation && { campaignId: bookAllocation.campaignId, amountStroops: bookAllocation.amountStroops,
      state: bookAllocation.state };
    const base = { schema: SCHEMA, source: SOURCE, scope: { ...scope }, allocationId: pins.releaseId, allocation,
      campaignId: pins.campaignId, routeId: pins.routeId,
      capStroops: pins.capStroops, provider, servedModel, activity, tariff: TARIFF, expiresAt, stopReason: admitted?.stopReason ?? null,
      catalog: { ...catalog }, services: structuredClone(services), attempts: rows, increments: admitted?.authorizations ?? [],
      settlement, campaigns, funding: fundingReplay?.campaigns.filter(row => actor === operator || row.campaignId === pins.campaignId) ?? [] };
    return base;
  }

  async function close(actor) {
    operating(actor);
    try { if (meter) fence(); } finally {
      closed = true;
      await Promise.allSettled(pending);
      dispose();
    }
  }
  return Object.freeze({ credit: credited, prepare, observe, offer, consent, attempt, stop, reconcileAuthorization, read, readEffects, close });
}
