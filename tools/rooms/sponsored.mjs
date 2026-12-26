import { randomBytes } from 'node:crypto';

const opaqueId = /^[0-9a-f]{32}$/;
const seatKey = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const voteKey = /^vote:[a-z0-9][a-z0-9_-]{0,63}$/;
const guid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const amount = /^(0|[1-9][0-9]{0,38})$/;
const newId = () => randomBytes(16).toString('hex');

function ballot(choices) {
  if (!Array.isArray(choices) || choices.length < 2 || choices.length > 9) return null;
  const votes = new Set();
  for (const choice of choices) {
    if (typeof choice?.id !== 'string' || !voteKey.test(choice.id) || votes.has(choice.id)) return null;
    votes.add(choice.id);
  }
  if (!votes.delete('vote:skip')) return null;
  // The game may order choices by private relevance. Do not forward that order, labels or targets.
  return [...votes].sort().concat('vote:skip');
}

function providerUsd(attempts) {
  const cost = attempts[0]?.providerCost;
  if (!cost) return null;
  const digits = cost.units.padStart(cost.decimalPlaces + 1, '0');
  return `${digits.slice(0, -cost.decimalPlaces)}.${digits.slice(-cost.decimalPlaces)}`;
}

export function acceptsOffer({ consent, fallback }) {
  return consent === true && (fallback === 'local' || fallback === 'idle');
}

/** Operator only: pass an openSponsor meter, a funded openChannel, and an external signer. */
export function createSponsorship({ name, meter, channel, authorize, seatId, runId, expiresAt }) {
  if (
    typeof name !== 'string' ||
    !name.trim() ||
    name.length > 80 ||
    /[\p{Cc}\p{Cf}]/u.test(name) ||
    typeof seatId !== 'string' ||
    !seatKey.test(seatId) ||
    seatId === 'skip' ||
    typeof runId !== 'string' ||
    !opaqueId.test(runId) ||
    meter?.sessionId !== runId ||
    typeof authorize !== 'function' ||
    !Number.isSafeInteger(expiresAt) ||
    expiresAt <= 0
  ) {
    throw new TypeError('Invalid operator sponsorship configuration.');
  }

  let match;
  function offer() {
    if (match || Date.now() >= expiresAt) return null;
    const balance = meter.snapshot();
    if (
      balance.stopReason ||
      balance.heldStroops !== '0' ||
      balance.authorizedStroops !== '0' ||
      balance.pendingAuthorization ||
      !amount.test(balance.capStroops) ||
      balance.capStroops === '0'
    )
      return null;
    const state = channel.status();
    if (
      state.releaseId !== runId ||
      state.capStroops !== balance.capStroops ||
      state.phase !== 'active' ||
      state.authorizedStroops !== '0'
    )
      return null;
    return { name, capStroops: balance.capStroops, expiresAt };
  }

  function claim({ fallback, consent } = {}) {
    if (!acceptsOffer({ consent, fallback }) || !offer()) return null;
    match = openMatch({ name, meter, channel, authorize, seatId, expiresAt, fallback });
    return match;
  }
  return { offer, claim, evidence: () => match?.evidence() ?? null };
}

function openMatch({ name, meter, channel, authorize, seatId, expiresAt, fallback }) {
  let selected, cancel, interrupted, timer, action;
  let reason = null;
  let phase = 'ready';

  function fence(why) {
    if (reason) return;
    reason = why;
    clearTimeout(timer);
    try {
      meter.stop();
    } finally {
      cancel?.abort();
    }
  }

  function checkTime() {
    if (reason) return false;
    if (Date.now() >= expiresAt) fence('expired');
    else if (phase !== 'confirmed') {
      if (selected && Date.now() >= selected.deadline) fence('late');
      else if (interrupted?.aborted) fence('interrupted');
    }
    return reason === null;
  }

  function active() {
    if (!checkTime() || phase === 'confirmed') return false;
    const balance = meter.snapshot();
    // The verified last increment can exhaust the allocation. Its own action can still
    // take effect before the vote deadline; no other hosted attempt can be selected.
    if (balance.stopReason && !(phase === 'authorized' && balance.stopReason === 'exhausted')) {
      fence(balance.stopReason === 'expired' ? 'expired' : 'meter-stopped');
    } else if (channel.status().phase !== 'active') fence('channel-inactive');
    return reason === null;
  }

  function select(intent) {
    if (selected || intent?.seatId !== seatId || intent.phase !== 'vote' || intent.dead !== false) return false;
    const live = active();
    if (!live && fallback !== 'idle') return false;
    const choices = live ? ballot(intent.choices) : null;
    const { round, ttlMs } = intent;
    if (
      (live && !choices) ||
      !Number.isSafeInteger(intent.revision) ||
      intent.revision <= 0 ||
      (round !== undefined && (!Number.isSafeInteger(round) || round < 0)) ||
      !Number.isSafeInteger(ttlMs) ||
      ttlMs <= 0 ||
      ttlMs > 2_147_483_647
    ) {
      fence('invalid-ballot');
      return false;
    }
    selected = { intent: live ? intent : null, choices, round, deadline: Date.now() + ttlMs };
    if (!live) return false;
    if (ttlMs <= 500) {
      fence('late');
      return false;
    }
    phase = 'selected';
    return true;
  }

  async function decide(intent, { signal } = {}) {
    if (reason) return null;
    if (phase !== 'selected' || intent !== selected.intent) {
      fence(phase === 'selected' || !selected ? 'wrong-scope' : 'duplicate-decision');
      return null;
    }
    // Only the shape inspected at selection is used; drop the full intent before any async work.
    selected.intent = null;
    if (signal !== undefined && !(signal instanceof AbortSignal)) {
      fence('invalid-signal');
      return null;
    }
    interrupted = signal;
    if (!active()) return null;
    cancel = new AbortController();
    const stopForSignal = () => fence('interrupted');
    signal?.addEventListener('abort', stopForSignal, { once: true });
    timer = setTimeout(
      () => fence(expiresAt <= selected.deadline ? 'expired' : 'late'),
      Math.min(expiresAt, selected.deadline) - Date.now(),
    );
    timer.unref();

    const { choices } = selected;
    const skip = choices.length;
    const votes = choices
      .slice(0, -1)
      .map((_, i) => i + 1)
      .join(',');
    const messages = [
      {
        role: 'user',
        content: `Vote: ${votes}; ${skip}=skip. Reply with a number; skip if evidence is insufficient.`,
      },
    ];
    const decisionId = newId();
    let unsent = false;
    const releaseUnsent = () => {
      const pending = meter.pendingAuthorization();
      if (pending) meter.abandonUnsignedAuthorization(pending);
    };
    try {
      // A pristine meter has nothing to request. This checks the actual channel's
      // allocation/run/cap and campaign state before any hosted work is admitted.
      if (channel.request(meter) !== null) {
        fence('unexpected-authorization');
        return null;
      }
      if (!active()) return null;
      phase = 'measuring';
      const measured = await meter.run({
        seatId: newId(),
        decisionId,
        attemptId: newId(),
        messages,
        signal: cancel.signal,
      });
      if (measured.status !== 'measured') {
        if (checkTime()) fence(measured.status === 'insufficient' ? 'insufficient' : 'measurement-unavailable');
        return null;
      }
      if (!active()) return null;
      const reply = measured.text.trim();
      const choiceId = /^[1-9]$/.test(reply) ? choices[Number(reply) - 1] : undefined;
      if (!choiceId || measured.chargeStroops === '0') {
        fence(choiceId ? 'missing-charge' : 'invalid-choice');
        return null;
      }
      phase = 'authorizing';
      unsent = true;
      const request = channel.request(meter);
      if (!request) {
        fence('authorization-unavailable');
        return null;
      }
      if (!active()) {
        releaseUnsent();
        return null;
      }
      unsent = false;
      // Resolve promptly even if the signer disregards cancellation. A credential that
      // was already issued may still be verified/reconciled, but can never act late.
      const stopped = new Promise((resolve) =>
        cancel.signal.addEventListener('abort', () => resolve(null), { once: true }),
      );
      const verified = (async () => {
        try {
          const credential = await authorize(request, cancel.signal);
          const live = active();
          const accepted = channel.accept(meter, credential);
          if (!live) return null;
          if (accepted.phase !== 'active' || accepted.authorizedStroops !== measured.chargeStroops) {
            fence('wrong-authorization');
            return null;
          }
          phase = 'authorized';
          if (!active()) return null;
          let confirmationUsed = false;
          return {
            choiceId,
            confirm(submissionId) {
              // The host checks active immediately before acting. The native acknowledgement
              // may complete after Stop; preserve a game effect already accepted before it.
              const actionId =
                typeof submissionId === 'string' && guid.test(submissionId)
                  ? submissionId.replaceAll('-', '').toLowerCase()
                  : null;
              if (confirmationUsed || !actionId || actionId === '0'.repeat(32)) {
                fence(confirmationUsed ? 'duplicate-confirmation' : 'invalid-confirmation');
                confirmationUsed = true;
                return false;
              }
              confirmationUsed = true;
              action = { actionId, decisionId, receiptId: measured.receiptId };
              phase = 'confirmed';
              clearTimeout(timer);
              if (meter.snapshot().stopReason === 'exhausted') fence('exhausted');
              return true;
            },
          };
        } catch {
          fence('authorization-uncertain');
          return null;
        }
      })();
      return await Promise.race([verified, stopped]);
    } catch {
      fence(phase === 'authorizing' ? 'authorization-uncertain' : 'channel-unavailable');
      if (unsent) releaseUnsent();
      return null;
    } finally {
      signal?.removeEventListener('abort', stopForSignal);
    }
  }

  function snapshot(ended = false) {
    if (phase === 'confirmed') checkTime();
    else active();
    const { capStroops, heldStroops, authorizedStroops, availableStroops, pendingAuthorization } =
      meter.snapshot();
    const state = channel.status();
    const reconciled = state.phase === 'reconciled';
    const paid = reconciled || Boolean(state.observations?.close || state.observations?.close_start);
    return {
      name,
      capStroops,
      heldStroops,
      authorizedStroops,
      availableStroops,
      stopped: reason !== null,
      reason,
      fallback,
      phase:
        state.phase !== 'active'
          ? state.phase
          : reason
            ? pendingAuthorization
              ? 'authorization-uncertain'
              : 'stopped'
            : 'active',
      paidStroops: paid ? state.authorizedStroops : null,
      returnedStroops: reconciled ? String(BigInt(capStroops) - BigInt(state.authorizedStroops)) : null,
      providerUsd: ended && selected ? providerUsd(meter.evidence().operator.attempts) : null,
    };
  }

  function evidence() {
    const result = meter.evidence();
    result.operator.actions = action ? [{ ...action }] : [];
    return result;
  }

  function idle(id, round) {
    return (
      fallback === 'idle' &&
      id === seatId &&
      Boolean(selected) &&
      phase !== 'confirmed' &&
      (selected.round === undefined ? Date.now() < selected.deadline : round === selected.round) &&
      !active()
    );
  }

  return { select, decide, active, stop: () => fence('operator-stop'), snapshot, evidence, idle };
}
