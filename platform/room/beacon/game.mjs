import { ROOM_VERSION } from '@bagle/room';

const seats = ['L', 'R'];
const choices = ['push', 'hold'];
const turnMs = 3000;
const lastTurn = 15;
const endpoint = { L: 0, R: 8 };
const center = 4;

const sameBinding = (a, b) => a?.memberId === b.memberId && a?.generation === b.generation;
const id = value => typeof value === 'string' && value.length > 0;
const int = (value, min = 0) => Number.isSafeInteger(value) && value >= min;
const fields = (value, keys) => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const scopeFields = ['projectId', 'buildId', 'roomId'];
const requestFields = ['version', 'scope', 'messageId', 'op', 'data'];
const authorityFields = ['seatId', 'generation'];
const frameFields = ['seatId', 'generation', 'epoch', 'frame', 'sampleTick', 'expiresAtMs', 'value'];
const authorityValid = value => value === null ||
  (fields(value, authorityFields) && id(value.seatId) && int(value.generation, 1));
const frameValid = value => fields(value, frameFields) && id(value.seatId) && int(value.generation, 1) &&
  int(value.epoch, 1) && int(value.frame) && int(value.sampleTick) && int(value.expiresAtMs) && value.value === null;
const dataValidators = {
  membership: data => fields(data, ['memberId', 'change', 'authority']) && id(data.memberId) &&
    ['join', 'leave', 'claim', 'revoke'].includes(data.change) && authorityValid(data.authority),
  project: data => fields(data, ['memberId', 'authority', 'tick', 'serverTimeMs']) && id(data.memberId) &&
    authorityValid(data.authority) && int(data.tick) && int(data.serverTimeMs),
  submit: data => fields(data, ['submissionId', 'memberId', 'seatId', 'generation', 'revision', 'decisionId', 'deadlineMs', 'choice']) &&
    id(data.submissionId) && id(data.memberId) && id(data.seatId) && int(data.generation, 1) &&
    int(data.revision, 1) && id(data.decisionId) && int(data.deadlineMs) && typeof data.choice === 'string',
  advance: data => fields(data, ['tick', 'serverTimeMs', 'frames']) && int(data.tick) && int(data.serverTimeMs) &&
    Array.isArray(data.frames) && data.frames.every(frameValid),
  lookup: data => fields(data, ['submissionId']) && id(data.submissionId),
  checkpoint: data => fields(data, ['tick']) && int(data.tick),
  restore: data => fields(data, ['checkpointId', 'tick']) && id(data.checkpointId) && int(data.tick),
};

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
}

/** The game retains canonical state. Only project() and directed events leave the trusted side. */
export function createBeaconGame({ scope: gameScope, startMs, clock, label, store }) {
  const state = store.load() ?? {
    startMs, time: startMs, tick: -1, turn: 1, resolvedTurn: 0, position: center, winner: null, finalLabels: null,
    holders: { L: null, R: null }, fences: { L: 0, R: 0 },
    intents: { L: null, R: null }, submissions: [], effects: [], events: [], checkpointTicks: [],
  };
  const journal = new Map(state.submissions.map(entry => [entry.submissionId, entry]));
  let inExchange = false, dirty = false, storageError;
  function save(body, receipt) {
    if (storageError) throw storageError;
    try { store.save(body, receipt); }
    catch (error) {
      // Do not expose memory changes if their durable transaction did not finish.
      storageError = error;
      throw error;
    }
  }
  const persist = () => { if (inExchange) dirty = true; else save(state); };
  const deadline = () => state.startMs + state.turn * turnMs;
  const decision = () => String(state.turn);

  function authority(seat) {
    const holder = state.holders[seat];
    if (holder) return holder.label;
    return state.submissions.some(entry => entry.seatId === seat && !entry.reported)
      ? 'draining' : 'vacant';
  }

  function publicState() {
    return {
      turn: state.turn, resolvedTurn: state.resolvedTurn, position: state.position,
      ...(state.finalLabels ?? { L: authority('L'), R: authority('R') }), winner: state.winner,
    };
  }

  function membership({ memberId, change, authority }) {
    if (!authority) return { accepted: change !== 'claim' };
    const { seatId, generation } = authority;
    const holder = { memberId, generation };
    if (!seats.includes(seatId)) return { accepted: false };
    if (change === 'claim') {
      if (state.winner !== null || generation <= state.fences[seatId] || state.holders[seatId] ||
          state.submissions.some(entry => entry.seatId === seatId && !entry.reported)) return { accepted: false };
      state.holders[seatId] = { ...holder, label: `${label(memberId)}:${generation}` };
    } else if (change === 'revoke' || change === 'leave') {
      state.fences[seatId] = Math.max(state.fences[seatId], generation);
      if (sameBinding(state.holders[seatId], holder)) state.holders[seatId] = null;
    }
    persist();
    return { accepted: true };
  }

  function project({ memberId, authority }) {
    const board = publicState();
    const seatId = authority?.seatId;
    const active = seats.includes(seatId) && sameBinding(state.holders[seatId], { memberId, generation: authority.generation });
    const available = active && state.winner === null;
    const submission = active ? journal.get(state.intents[seatId]) : undefined;
    const visible = submission && sameBinding(submission, { memberId, generation: authority.generation });
    return {
      public: board,
      private: active ? {
        distanceToHome: Math.abs(state.position - endpoint[seatId]),
        intent: visible ? { submissionId: submission.submissionId, choice: submission.choice, status: 'applied' } : null,
      } : null,
      choices: available && !submission ? choices.slice() : [],
      deadlineMs: available ? deadline() : null,
      decisionId: available ? decision() : null,
    };
  }

  function eligible(input) {
    const now = Math.max(state.time, clock());
    return seats.includes(input.seatId) && sameBinding(state.holders[input.seatId], input) &&
      state.winner === null && input.decisionId === decision() && input.deadlineMs === deadline() &&
      now < input.deadlineMs && !state.intents[input.seatId] && choices.includes(input.choice);
  }

  function submit(input) {
    if (journal.has(input.submissionId)) return { status: journal.get(input.submissionId).status };
    const accepted = eligible(input);
    const entry = {
      ...input, turn: state.turn, label: accepted ? state.holders[input.seatId].label : null,
      status: accepted ? 'proposed' : 'rejected', reported: !accepted,
    };
    journal.set(entry.submissionId, entry);
    state.submissions.push(entry);
    persist();
    return { status: entry.status };
  }

  function commit(submissionId) {
    if (storageError) throw storageError;
    const entry = journal.get(submissionId);
    if (!entry) throw new Error(`Unknown Beacon submission: ${submissionId}`);
    if (entry.status !== 'proposed') return entry.status;
    entry.status = eligible(entry) ? 'applied' : 'rejected';
    if (entry.status === 'applied') {
      state.intents[entry.seatId] = submissionId;
      state.effects.push(submissionId);
    }
    // The board's pending intent and terminal effect ID are one durable write.
    persist();
    return entry.status;
  }

  function report(submissionId) {
    const status = commit(submissionId);
    const entry = journal.get(submissionId);
    if (!entry.reported) {
      entry.reported = true;
      const { memberId, seatId, generation, turn } = entry;
      if (status === 'applied') state.events.push({
        memberId, authority: { seatId, generation }, name: 'intentRecorded', value: { submissionId, seatId, turn },
      });
      persist();
    }
    return status;
  }

  function advance({ tick, serverTimeMs }) {
    if (tick <= state.tick) return { events: [] };
    state.tick = tick;
    state.time = serverTimeMs;
    while (state.winner === null && state.time >= deadline()) {
      const moved = seat => journal.get(state.intents[seat])?.choice === 'push' ? 1 : 0;
      state.position += moved('R') - moved('L');
      state.intents = { L: null, R: null };
      state.resolvedTurn = state.turn;
      if (state.position === endpoint.L) state.winner = 'L';
      else if (state.position === endpoint.R) state.winner = 'R';
      else if (state.turn === lastTurn) state.winner = state.position === center ? 'tie' : state.position < center ? 'L' : 'R';
      else state.turn++;
      if (state.winner !== null) state.finalLabels = { L: authority('L'), R: authority('R') };
    }
    const events = state.events;
    state.events = [];
    persist();
    return { events };
  }

  const operations = {
    membership, project, submit, advance,
    lookup({ submissionId }, { reportedOnly = false } = {}) {
      const entry = journal.get(submissionId);
      if (!entry) return { status: 'unknown' };
      if (reportedOnly && !entry.reported) return { status: 'proposed' };
      if (entry.status !== 'proposed' && !entry.reported) report(submissionId);
      return { status: entry.status };
    },
    checkpoint({ tick }) {
      if (tick !== state.tick) throw new Error('Beacon checkpoint must match the simulated tick');
      if (!state.checkpointTicks.includes(tick)) {
        state.checkpointTicks.push(tick);
        persist();
      }
      return { checkpointId: `beacon:${tick}`, tick };
    },
    restore: ({ checkpointId, tick }) => ({ restored: state.checkpointTicks.includes(tick) && checkpointId === `beacon:${tick}` }),
  };

  return {
    exchange(request, options) {
      if (storageError) throw storageError;
      const { version, scope, messageId, op, data } = request ?? {};
      const header = { version, scope, messageId };
      if (!fields(request, requestFields) || !fields(scope, scopeFields) || !scopeFields.every(key => id(scope[key])) || !id(messageId)) {
        return { ...header, error: 'malformed' };
      }
      if (version !== ROOM_VERSION) return { ...header, error: 'unsupported_version' };
      if (!scopeFields.every(key => scope[key] === gameScope[key])) return { ...header, error: 'forbidden' };
      if (typeof op !== 'string' || !Object.hasOwn(dataValidators, op) || !dataValidators[op](data)) {
        return { ...header, error: 'malformed' };
      }
      const fingerprint = store.fingerprint(canonical(request));
      const previous = store.recall(messageId);
      if (previous) return previous.fingerprint === fingerprint
        ? { ...header, result: JSON.parse(previous.body) }
        : { ...header, error: 'conflict' };
      inExchange = true;
      try {
        const result = operations[op](data, options);
        save(dirty ? state : null, { id: messageId, fingerprint, result });
        return { ...header, result };
      } finally {
        inExchange = dirty = false;
      }
    },
    commit, report,
    nextWake: () => state.winner === null ? deadline() : null,
    board: publicState,
    confirmCheckpoint({ tick }) {
      // The room now durably points at this cut. Do not prune upon merely sending our reply.
      if (state.checkpointTicks[0] < tick) {
        state.checkpointTicks = state.checkpointTicks.filter(saved => saved >= tick);
        persist();
      }
    },
    effects() {
      if (storageError) throw storageError;
      return state.effects.map(id => [id, journal.get(id).label]);
    },
    stop: () => store.close(),
  };
}
