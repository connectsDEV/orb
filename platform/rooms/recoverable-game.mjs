import {
  ROOM_VERSION, authorityValid, canonical, check, decode, fields, id, int, schemaCheck, scopeEqual, scopeValid,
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

// For the reviewed Bellwake B exchange only: synchronous, deterministic and entirely
// in-memory. A committed row authorizes rebuilding that local state, not retrying a
// provider call, payment, physical operation or any other irreversible work.
// One storage instance/file per room. The trusted caller pins the exact game artifact
// in stamp (the public schema stamp alone does not identify executable bytes).
export function openRecoverableGame({ definition, scope, stamp, storage }) {
  check(scopeValid(scope) && scope.projectId === definition.projectId && scope.buildId === definition.buildId &&
    definition.gameId === 'bellwake' && definition.buildId === 'bellwake-2' && definition.definitionVersion === '2' && id(stamp),
  'unsupported_game');
  const choiceValid = schemaCheck(definition.schemas.choice);
  scope = Object.freeze({ ...scope });
  const binding = canonical({ scope, stamp });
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

  // Bellwake has no externally controlled start gate in DurableRoom. No live clock,
  // start callback or other process-dependent input is passed into replay.
  const game = definition.exchange({ scope });
  const receipts = new Map();
  const submissions = new Map();
  let sequence = 0;
  let poisoned = false;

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
