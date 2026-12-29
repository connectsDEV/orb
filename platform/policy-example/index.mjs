import { randomUUID } from 'node:crypto';
import { createStdio } from './stdio.mjs';

const protocolVersion = '2025-11-25';
const tools = ['game_observe', 'game_act', 'game_wait', 'game_leave'];
const scopeFields = ['projectId', 'buildId', 'roomId'];
const invalidAuthority = ['expired', 'revoked', 'closed', 'forbidden'];
const unknownAction = ['unconfirmed_reply', 'pending_effect', 'unavailable'];
const refusals = new Map([
  ['illegal_choice', 'The game refused the proposed choice as illegal.'],
  ['stale', 'The observed decision is no longer current; no replacement was sent.'],
  ['decision_expired', 'The decision deadline passed. The seat lease is still valid.'],
  ['already_acted', 'The seat has already acted on this decision.'],
  ['conflict', 'The action conflicts with a previous submission.'],
  ['pending_effect', 'A previous action may still have an effect; do not send another.'],
  ['unavailable', 'The seat or operation is unavailable.'],
  ['malformed', 'The player bridge refused the request format.'],
  ['expired', 'The seat lease expired. Fresh consent is required.'],
  ['revoked', 'The player withdrew this seat lease. Fresh consent is required.'],
  ['closed', 'The room has closed.'],
  ['forbidden', 'The player bridge denied access to this seat.'],
]);
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isCounter = value => Number.isSafeInteger(value) && value >= 0;
const isId = value => typeof value === 'string' && value.length > 0;
const isTerminal = status => status === 'applied' || status === 'rejected';

export function explainRejection({ code }) {
  return refusals.get(code) ?? 'The player bridge returned an unrecognized refusal.';
}

function inspect(value) {
  const projection = value?.projection;
  const binding = projection?.authority;
  if (!isRecord(value?.scope) || !scopeFields.every(key => isId(value.scope[key])) ||
      !isId(value.agentId) || !isCounter(value.expiresAtMs) || !isCounter(value.serverTimeMs) ||
      !isId(binding?.seatId) || !isCounter(binding.generation) || !isCounter(projection.revision) ||
      !(projection.deadlineMs === null || isCounter(projection.deadlineMs)) || !Array.isArray(projection.choices)) return;
  const { projectId, buildId, roomId } = value.scope;
  return {
    scope: { projectId, buildId, roomId }, agentId: value.agentId,
    seatId: binding.seatId, generation: binding.generation, expiresAtMs: value.expiresAtMs,
    revision: projection.revision, deadlineMs: projection.deadlineMs, choiceCount: projection.choices.length,
  };
}

export async function connectPlayerPolicy({ fromBridge, toBridge, timeoutMs = 7000 }) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) throw new RangeError('Invalid MCP request timeout.');
  const wire = createStdio(fromBridge, toBridge, timeoutMs);
  try {
    const init = await wire.request('initialize', { protocolVersion, capabilities: {},
      clientInfo: { name: 'bagle-player-policy-example', version: '0.1.0' } });
    if (init?.protocolVersion !== protocolVersion || !isRecord(init.capabilities?.tools)) {
      throw new Error('Player MCP version or tool capability did not match.');
    }
    wire.initialized();
    const list = await wire.request('tools/list', {});
    if (list?.nextCursor !== undefined || !Array.isArray(list?.tools) || list.tools.length !== tools.length ||
        !tools.every(name => list.tools.some(tool => tool?.name === name))) {
      throw new Error('Player MCP must expose exactly the four seat tools.');
    }
  } catch (error) {
    wire.close();
    throw error;
  }

  let busy = false;
  let closed = false;
  let stopCode;
  let authority;
  let attemptedRevision = -1;
  // undefined: no unknown; null: unknown with no usable submission ID.
  let pending;

  const stopped = () => ({ status: 'stopped', code: stopCode, ...(refusals.has(stopCode) &&
    { explanation: explainRejection({ code: stopCode }) }) });

  async function operate(run, { canLeave = false } = {}) {
    if (busy) throw new Error('Wait for the current player policy operation.');
    if (closed || (stopCode && !canLeave)) return stopped();
    busy = true;
    try { return await run(); } finally { busy = false; }
  }

  async function call(name, args = {}) {
    try {
      const result = await wire.request('tools/call', { name, arguments: args });
      if (result?.isError === true && !Object.hasOwn(result, 'structuredContent') &&
          Array.isArray(result.content) && result.content.length === 1 && result.content[0]?.type === 'text') {
        const code = result.content[0].text;
        if (refusals.has(code)) return { code };
      }
      if ((result?.isError === undefined || result.isError === false) && isRecord(result?.structuredContent)) {
        return { value: result.structuredContent };
      }
    } catch {
      // A lost or protocol-level reply says nothing about whether the game applied an action.
    }
    return { code: 'unconfirmed_reply' };
  }

  function readScope(reply) {
    if (reply.code) {
      if (invalidAuthority.includes(reply.code) || reply.code === 'unconfirmed_reply') return stop(reply.code);
      return { status: 'unavailable', code: reply.code, explanation: explainRejection(reply) };
    }
    const info = inspect(reply.value);
    if (!info || reply.value.serverTimeMs >= info.expiresAtMs) return stop(info ? 'expired' : 'invalid_observation');
    if (authority && (scopeFields.some(key => info.scope[key] !== authority.scope[key]) ||
        info.agentId !== authority.agentId || info.seatId !== authority.seatId ||
        info.generation !== authority.generation || info.expiresAtMs !== authority.expiresAtMs)) {
      return stop('changed_authority');
    }
    authority ??= { ...info, scope: { ...info.scope } };
    return { status: 'observed', ...info };
  }

  function stop(code) {
    stopCode ??= code;
    return stopped();
  }

  function close() {
    closed = true;
    stopCode ??= 'disconnected';
    wire.close();
  }

  return Object.freeze({
    observe: () => operate(async () => readScope(await call('game_observe'))),
    act: () => operate(async () => {
      if (pending !== undefined) return { status: 'unknown', code: 'pending_effect' };
      const reply = await call('game_observe');
      const observation = readScope(reply);
      if (observation.status !== 'observed') return observation;
      const { revision, deadlineMs, choiceCount } = observation;
      if (revision <= attemptedRevision || !choiceCount ||
          (deadlineMs !== null && reply.value.serverTimeMs >= deadlineMs)) return { status: 'idle' };

      attemptedRevision = revision;
      const action = await call('game_act', { revision, key: randomUUID(), choice: reply.value.projection.choices[0] });
      if (invalidAuthority.includes(action.code)) return stop(action.code);
      if (action.code && !unknownAction.includes(action.code)) {
        const explanation = action.code === 'illegal_choice'
          ? 'The game rejected the advertised choice as illegal; no replacement was sent.'
          : explainRejection(action);
        return { status: 'rejected', code: action.code, explanation };
      }
      if (isId(action.value?.submissionId)) {
        const { submissionId, status } = action.value;
        if (isTerminal(status)) return { submissionId, status, ...(status === 'rejected' &&
          { explanation: 'The game confirmed that the proposed action was rejected.' }) };
        if (status === 'proposed') {
          pending = submissionId;
          return { status, submissionId, explanation: 'Proposed, not confirmed. Wait for the game outcome.' };
        }
      }
      pending = null;
      return { status: 'unknown', code: action.code ?? 'unconfirmed_reply',
        explanation: 'The action may have reached the game. It will not be retried.' };
    }),
    wait: (timeoutMs = 0) => operate(async () => {
      if (!isCounter(timeoutMs) || timeoutMs > 5000) throw new RangeError('Wait must be 0–5000 ms.');
      const reply = await call('game_wait', { timeoutMs });
      const observation = readScope(reply);
      if (observation.status !== 'observed') return observation;
      if (!Array.isArray(reply.value.events)) return stop('invalid_observation');
      if (typeof pending === 'string') {
        const outcome = reply.value.events.find(event => event?.name === 'outcome' &&
          event.value?.submissionId === pending && isTerminal(event.value.status));
        if (outcome) {
          pending = undefined;
          const { status, submissionId } = outcome.value;
          return { ...observation, outcome: { status, submissionId } };
        }
      }
      return pending === undefined ? observation : { ...observation, pending: true };
    }),
    leave: () => operate(async () => {
      stopCode ??= 'left';
      const reply = await call('game_leave');
      close();
      if (reply.value?.status === 'left' || reply.value?.status === 'draining') return { status: reply.value.status };
      if (invalidAuthority.includes(reply.code)) return { status: 'stopped', code: reply.code,
        explanation: explainRejection(reply) };
      return { status: 'unknown', explanation: 'Handback was not confirmed. Check the trusted player UI.' };
    }, { canLeave: true }),
    close,
  });
}
