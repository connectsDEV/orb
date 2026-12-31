import {
  ROOM_VERSION, RoomError, authorityValid, canonical, check, decode, fields, id, int, schemaCheck, scopeEqual, scopeValid,
} from '../room/protocol.mjs';

const schema = `
  CREATE TABLE IF NOT EXISTS recoverable_game_head (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    binding TEXT NOT NULL, sequence INTEGER NOT NULL CHECK (sequence >= 0), owner INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS recoverable_game_log (
    sequence INTEGER PRIMARY KEY CHECK (sequence > 0),
    binding TEXT NOT NULL, message_id TEXT NOT NULL UNIQUE,
    request TEXT NOT NULL, reply TEXT
  ) STRICT;
  CREATE TABLE IF NOT EXISTS recoverable_game_reads (
    message_id TEXT PRIMARY KEY, request TEXT NOT NULL, reply TEXT NOT NULL
  ) STRICT;`;

// An advance is a read for this build: it has no timed turns, frames or events.
const mutation = new Set(['membership', 'submit', 'checkpoint']);
const member = ({ memberId, authority }) => id(memberId) && (authority === null || authorityValid(authority));
const validFrame = frame => fields(frame, ['seatId','generation','epoch','frame','sampleTick','expiresAtMs','value']) &&
  id(frame.seatId) && int(frame.generation, 1) && int(frame.epoch, 1) && int(frame.frame) &&
  int(frame.sampleTick) && int(frame.expiresAtMs) && frame.value === null;
const validData = {
  membership: data => fields(data, ['memberId', 'change', 'authority']) && member(data) &&
    (['join', 'leave'].includes(data.change) ? data.authority === null :
      ['claim', 'revoke'].includes(data.change) && data.authority !== null),
  submit: (data, choiceValid) => fields(data, ['memberId', 'seatId', 'generation', 'submissionId', 'revision', 'decisionId', 'deadlineMs', 'choice']) &&
    [data.memberId, data.seatId, data.submissionId, data.decisionId].every(id) && int(data.generation, 1) &&
    int(data.revision, 1) && (data.deadlineMs === null || int(data.deadlineMs)) && choiceValid(data.choice),
  checkpoint: data => fields(data, ['tick']) && int(data.tick),
  restore: data => fields(data, ['checkpointId', 'tick']) && id(data.checkpointId) && int(data.tick),
  lookup: data => fields(data, ['submissionId']) && id(data.submissionId),
  project: data => fields(data, ['memberId', 'authority', 'tick', 'serverTimeMs']) && member(data) &&
    int(data.tick) && int(data.serverTimeMs),
  advance: data => fields(data, ['tick', 'serverTimeMs', 'frames']) && int(data.tick) &&
    int(data.serverTimeMs) && Array.isArray(data.frames) && data.frames.every(validFrame),
};
const validResult = {
  membership: result => fields(result, ['accepted']) && typeof result.accepted === 'boolean',
  submit: result => fields(result, ['status']) && ['proposed', 'rejected'].includes(result.status),
  checkpoint: (result, data) => fields(result, ['checkpointId', 'tick']) && id(result.checkpointId) && result.tick === data.tick,
  restore: result => fields(result, ['restored']) && typeof result.restored === 'boolean',
  lookup: result => fields(result, ['status']) && ['unknown', 'applied', 'rejected'].includes(result.status),
  project: result => fields(result, ['public', 'private', 'choices', 'deadlineMs', 'decisionId']) &&
    result.private === null && result.deadlineMs === null && Array.isArray(result.choices) &&
    (result.decisionId === null ? result.choices.length === 0 : id(result.decisionId)),
  advance: result => fields(result, ['events']) && Array.isArray(result.events) && result.events.length === 0,
};

function gameBinding(definition, scope, stamp) {
  check(scopeValid(scope) && scope.projectId === definition.projectId && scope.buildId === definition.buildId &&
    definition.gameId === 'bellwake' && definition.buildId === 'bellwake-2' && definition.definitionVersion === '2' && id(stamp),
  'unsupported_game');
  return canonical({ scope, stamp });
}

// Only the pinned Bellwake B exchange may be rebuilt this way: deterministic,
// synchronous, in-memory and without a clock, start gate or external side effects.
function bellwakeExchange(definition, scope) {
  const choiceValid = schemaCheck(definition.schemas.choice);
  const game = definition.exchange({ scope });
  const receipts = new Map();
  const submissions = new Map();

  function validate(request, code) {
    check(fields(request, ['version', 'scope', 'messageId', 'op', 'data']) && request.version === ROOM_VERSION &&
      scopeValid(request.scope) && scopeEqual(scope, request.scope), code);
    check(id(request.messageId) && typeof request.op === 'string' && Object.hasOwn(validData, request.op) &&
      validData[request.op](request.data, choiceValid), code);
  }

  function invoke(request, previous) {
    const response = previous ? { ...decode(previous.reply), messageId: request.messageId } : game(request);
    check(fields(response, ['version', 'scope', 'messageId', 'result']) && response.version === ROOM_VERSION &&
      scopeValid(response.scope) && scopeEqual(scope, response.scope) && response.messageId === request.messageId &&
      validResult[request.op](response.result, request.data), 'unavailable');
    return canonical(response);
  }

  function submission(request, code) {
    if (request.op !== 'submit') return undefined;
    const previous = submissions.get(request.data.submissionId);
    check(!previous || canonical(previous.data) === canonical(request.data), code);
    return previous;
  }

  function remember(request, text, reply) {
    receipts.set(request.messageId, { text, reply });
    if (request.op === 'submit' && !submissions.has(request.data.submissionId)) {
      submissions.set(request.data.submissionId, { data: request.data, reply });
    }
  }

  return { validate, invoke, submission, remember, receipts, submissions };
}

// SQLite remains the synchronous storage path used by DurableRoom. The trusted
// caller pins the executable artifact in stamp, not merely the public schema.
export function openRecoverableGame({ definition, scope, stamp, storage }) {
  const binding = gameBinding(definition, scope, stamp);
  scope = Object.freeze({ ...scope });
  check(typeof storage.writeAlarmSync === 'function', 'unsupported_game');
  const { sql } = storage;
  const first = (statement, ...parameters) => sql.exec(statement, ...parameters).toArray()[0];
  const head = () => first('SELECT binding, sequence, owner FROM recoverable_game_head WHERE singleton = 1');
  sql.exec(schema);
  if (!head()) {
    storage.transactionSync(() => {
      check(!first('SELECT sequence FROM recoverable_game_log LIMIT 1') &&
        !first('SELECT message_id FROM recoverable_game_reads LIMIT 1'), 'unavailable');
      sql.exec('INSERT INTO recoverable_game_head VALUES (1, ?, 0, 0) ON CONFLICT(singleton) DO NOTHING', binding);
    });
  }
  const saved = head();
  check(saved?.binding === binding, 'unsupported_game');
  check(int(saved.sequence), 'unavailable');
  const { validate, invoke, submission, remember, receipts } = bellwakeExchange(definition, scope);
  let sequence = 0;
  let poisoned = false;

  for (const row of sql.exec('SELECT sequence, binding, message_id, request, reply FROM recoverable_game_log ORDER BY sequence')) {
    check(row.sequence === ++sequence && row.binding === binding, 'unavailable');
    const request = decode(row.request);
    validate(request, 'unavailable');
    check(mutation.has(request.op) && request.messageId === row.message_id && !receipts.has(row.message_id) &&
      canonical(request) === row.request, 'unavailable');
    const reply = invoke(request, submission(request, 'unavailable'));
    // A crash or lost acknowledgment may leave only the committed command. Its
    // validated deterministic result is rebuilt here; it was never sent to the caller.
    check(row.reply === null || row.reply === reply, 'unavailable');
    remember(request, row.request, reply);
  }
  check(sequence === saved.sequence, 'unavailable');
  // An equal log length is not a lease: reopening fences the earlier owner
  // even before the first mutation by its successor.
  const owner = storage.transactionSync(() => {
    const row = first(`UPDATE recoverable_game_head SET owner = owner + 1
      WHERE singleton = 1 AND binding = ? AND sequence = ? AND owner = ? RETURNING owner`,
    binding, sequence, saved.owner);
    check(int(row?.owner, 1), 'unavailable');
    return row.owner;
  });
  const pending = new Set();

  function guarded(work) {
    check(!poisoned, 'unavailable');
    try { return work(); }
    catch (error) { poisoned = true; throw error; }
  }

  function current() {
    const row = head();
    check(row?.binding === binding && row.sequence === sequence && row.owner === owner, 'unavailable');
  }

  function dispatch(request) {
    check(!poisoned, 'unavailable');
    validate(request, 'forbidden');
    const prior = receipts.get(request.messageId);
    if (prior) {
      check(prior.text === canonical(request), 'conflict');
      return guarded(() => { current(); return decode(prior.reply); });
    }
    const text = canonical(request);
    const recorded = guarded(() => {
      current();
      return first('SELECT request, reply FROM recoverable_game_reads WHERE message_id = ?', request.messageId);
    });
    if (recorded) {
      check(recorded.request === text, 'conflict');
      return decode(recorded.reply);
    }
    if (!mutation.has(request.op)) {
      return guarded(() => storage.transactionSync(() => {
        current();
        const reply = invoke(request);
        sql.exec('INSERT INTO recoverable_game_reads VALUES (?, ?, ?)', request.messageId, text, reply);
        return decode(reply);
      }));
    }
    // Use the same stable JSON input live and on replay (including key order).
    request = decode(text);
    const previous = submission(request, 'conflict');
    return guarded(() => {
      const next = sequence + 1;
      storage.transactionSync(() => {
        const updated = first(`UPDATE recoverable_game_head SET sequence = ?
          WHERE singleton = 1 AND binding = ? AND sequence = ? AND owner = ? RETURNING sequence`, next, binding, sequence, owner);
        check(updated?.sequence === next, 'unavailable');
        sql.exec('INSERT INTO recoverable_game_log VALUES (?, ?, ?, ?, NULL)', next, binding, request.messageId, text);
      });
      // Until the storage call acknowledges the append, do not enter the game at all.
      sequence = next;
      const reply = invoke(request, previous);
      storage.transactionSync(() => {
        current();
        const updated = first(`UPDATE recoverable_game_log SET reply = ?
          WHERE sequence = ? AND binding = ? AND reply IS NULL RETURNING sequence`, reply, sequence, binding);
        check(updated?.sequence === sequence, 'unavailable');
      });
      remember(request, text, reply);
      const response = decode(reply);
      if (request.op === 'submit' && response.result.status === 'proposed') pending.add(request.data.submissionId);
      return response;
    });
  }

  return {
    definition: { ...definition, exchange(context) {
      check(scopeValid(context?.scope) && scopeEqual(scope, context.scope), 'forbidden');
      guarded(current);
      return dispatch;
    } },
    assertCurrent() { guarded(current); },
    needsReconciliation: () => pending.size > 0,
    nextWake() { guarded(current); return null; },
    async onAlarm(_, room) {
      for (const submissionId of pending) {
        const { status } = await room.lookup(submissionId);
        if (status !== 'proposed') await room.acknowledge(submissionId, status);
        pending.delete(submissionId);
      }
    },
  };
}

// One object per room. Both reads are linearizable: read() returns null or
// { version, value }; readVersion() returns only that version (or null).
// compareAndSwap(expected, value) creates on null, otherwise replaces only that
// version. It returns a fresh, never-reused version or null on mismatch. Any
// operation may reject, including a successful CAS whose acknowledgment was lost.
export async function openConditionalGame({ definition, scope, stamp, storage }) {
  const binding = gameBinding(definition, scope, stamp);
  scope = Object.freeze({ ...scope });
  const saved = await storageCall(() => storage.read());
  let version = null;
  let journal = { format: 1, binding, owner: 0, sequence: 0, entries: [], acknowledged: [] };
  if (saved !== null) {
    check(fields(saved, ['version', 'value']) && id(saved.version) && typeof saved.value === 'string', 'unavailable');
    version = saved.version;
    journal = await storageCall(() => JSON.parse(saved.value));
    check(fields(journal, ['format', 'binding', 'owner', 'sequence', 'entries', 'acknowledged']) &&
      journal.format === 1 && id(journal.binding) && int(journal.owner, 1) && int(journal.sequence) &&
      Array.isArray(journal.entries) && journal.sequence === journal.entries.length &&
      Array.isArray(journal.acknowledged), 'unavailable');
    check(journal.binding === binding, 'unsupported_game');
  }

  const { validate, invoke, submission, remember, receipts, submissions } = await storageCall(() => bellwakeExchange(definition, scope));
  await storageCall(() => {
    for (const text of journal.entries) {
      const request = decode(text);
      validate(request, 'unavailable');
      check(mutation.has(request.op) && !receipts.has(request.messageId) && canonical(request) === text, 'unavailable');
      remember(request, text, invoke(request, submission(request, 'unavailable')));
    }
  });
  const pending = new Set(submissions.keys());
  for (const submissionId of journal.acknowledged) check(pending.delete(submissionId), 'unavailable');

  let poisoned = false;
  let tail = Promise.resolve();
  function order(work) {
    const job = tail.then(() => {
      check(!poisoned, 'unavailable');
      return work();
    });
    tail = job.catch(() => {});
    return job;
  }

  async function guarded(work) {
    try { return await work(); }
    catch { poisoned = true; throw new RoomError('unavailable'); }
  }

  async function current() {
    check(await storage.readVersion() === version, 'unavailable');
  }

  async function commit() {
    const next = await storage.compareAndSwap(version, JSON.stringify(journal));
    check(id(next) && next !== version, 'unavailable');
    version = next;
    await current();
  }

  // A trusted host explicitly takes ownership; acquisition neither renews a
  // timed lease nor retries on conflict. The old owner cannot commit at any cut.
  await guarded(async () => {
    check(int(++journal.owner, 1), 'unavailable');
    await commit();
  });

  function dispatch(request) {
    return order(async () => {
      validate(request, 'forbidden');
      const text = canonical(request);
      // Capture an immutable wire input before awaiting storage.
      request = decode(text);
      await guarded(current);
      const prior = receipts.get(request.messageId);
      if (prior) {
        check(prior.text === text, 'conflict');
        return decode(prior.reply);
      }
      // These are live reads, including advance and projection on each tick.
      // Only mutations reserve an ID in the durable journal.
      if (!mutation.has(request.op)) return guarded(() => decode(invoke(request)));

      const previous = submission(request, 'conflict');
      return guarded(async () => {
        check(int(++journal.sequence, 1), 'unavailable');
        journal.entries.push(text);
        await commit();
        // An unacknowledged append is never executed on this handle. A successor
        // may reconstruct the same deterministic reply from the committed input.
        const reply = invoke(request, previous);
        remember(request, text, reply);
        if (request.op === 'submit' && !previous) pending.add(request.data.submissionId);
        return decode(reply);
      });
    });
  }

  function terminal(submissionId) {
    const { result: { status } } = decode(invoke({ version: ROOM_VERSION, scope, messageId: `wake:${submissionId}`,
      op: 'lookup', data: { submissionId } }));
    check(status === 'applied' || status === 'rejected', 'unavailable');
    return { submissionId, status };
  }

  return {
    definition: { ...definition, exchange(context) {
      check(scopeValid(context?.scope) && scopeEqual(scope, context.scope), 'forbidden');
      return dispatch;
    } },
    head: () => order(() => guarded(async () => {
      await current();
      return { owner: journal.owner, sequence: journal.sequence };
    })),
    // Wake debt is derived from the committed submissions and cleared only by
    // the same CAS path, not by an independent scheduler acknowledgment.
    nextWake: () => order(() => guarded(async () => {
      await current();
      return pending.size ? 0 : null;
    })),
    alarm: () => order(() => guarded(async () => {
      await current();
      return Array.from(pending, terminal);
    })),
    acknowledgeAlarm: submissionId => order(async () => {
      await guarded(current);
      check(submissions.has(submissionId), 'forbidden');
      if (!pending.has(submissionId)) return;
      await guarded(async () => {
        terminal(submissionId);
        journal.acknowledged.push(submissionId);
        await commit();
        pending.delete(submissionId);
      });
    }),
  };
}

async function storageCall(work) {
  try { return await work(); }
  catch { throw new RoomError('unavailable'); }
}
