import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { startEngine } from '../sidecar.mjs';
import { RoomError, fields, int, replyValid, requestValid, requireThat } from '../wire.mjs';

const project = fileURLToPath(new URL('../', import.meta.url));
const stable = value => Array.isArray(value) ? value.map(stable) : value !== null && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])])) : value;
const fingerprint = value => createHash('sha256').update(JSON.stringify(stable(value))).digest('hex');

/** The Beacon simulation is a deterministic, fixed Godot script. Retain its private state and
 * exchange replies together in the game deployment, never in the room or player carrier. */
export function nativeBeaconFactory(executable, { env = {} } = {}) {
  return options => openBeaconSimulation({ ...options, requireAuthority: true }, () => startEngine({
    executable, cwd: project, env, args: ['--headless', '--no-header', '--path', project, '--script', 'res://beacon/authority.gd'],
  }));
}

export function openBeaconSimulation({ directory, scope, clock, epoch, label, startMs, requireAuthority = false }, openEngine) {
  requireThat(int(startMs) && int(epoch, 1));
  const storage = new DatabaseSync(join(directory, `native-${encodeURIComponent(scope.roomId)}.sqlite`), { timeout: 1000 });
  let engine;
  try {
    storage.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS simulation (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1), scope TEXT NOT NULL, start INTEGER NOT NULL,
        epoch INTEGER NOT NULL, state TEXT
      ) STRICT;
      CREATE TABLE IF NOT EXISTS receipts (id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, reply TEXT NOT NULL) STRICT;
    `);
    const binding = JSON.stringify(stable(scope));
    const change = storage.prepare(`INSERT INTO simulation VALUES (1, ?, ?, ?, NULL)
      ON CONFLICT(singleton) DO UPDATE SET epoch = excluded.epoch
      WHERE scope = excluded.scope AND start = excluded.start AND epoch < excluded.epoch`).run(binding, startMs, epoch);
    requireThat(change.changes === 1, 'stale');
    engine = openEngine();
  } catch (error) { storage.close(); throw error; }
  const current = storage.prepare('SELECT epoch, state FROM simulation');
  const save = storage.prepare('UPDATE simulation SET state = ? WHERE epoch = ?');
  const recall = storage.prepare('SELECT fingerprint, reply FROM receipts WHERE id = ?');
  const remember = storage.prepare('INSERT INTO receipts VALUES (?, ?, ?)');
  let closed = false;
  let unavailable = false;
  let tail = Promise.resolve();
  function order(command, signal, authority) {
    const operation = tail.then(async () => {
      requireThat(!closed && !unavailable && !signal?.aborted && (command.op === 'effects' ||
        !requireAuthority || typeof authority?.persist === 'function'), 'unavailable');
      const row = current.get();
      requireThat(row.epoch === epoch, 'stale');
      const request = command.request;
      const stamp = request && fingerprint(request);
      if (request) {
        const prior = recall.get(request.messageId);
        if (prior) {
          if (prior.fingerprint !== stamp) return { version: request.version, scope, messageId: request.messageId, error: 'conflict' };
          return JSON.parse(prior.reply);
        }
      }
      const state = row.state === null ? null : JSON.parse(row.state);
      const previousEffects = state?.effects.length ?? 0;
      let nowMs = clock();
      try {
        for (;;) {
          const result = await engine.request({ ...command, startMs, nowMs, state }, signal);
          requireThat(!closed && !signal?.aborted && fields(result, 'state', 'value') && (!request || replyValid(result.value, request)), 'unavailable');
          function write() {
            storage.exec('BEGIN IMMEDIATE');
            try {
              requireThat(current.get().epoch === epoch && !signal?.aborted, 'stale');
              if (result.state !== null && result.state.effects.length > previousEffects) {
                const effect = result.state.submissions[result.state.effects.at(-1)];
                requireThat(result.state.effects.length === previousEffects + 1 && int(effect?.deadlineMs) && nowMs < effect.deadlineMs, 'unavailable');
                const commitMs = clock();
                requireThat(int(commitMs), 'unavailable');
                if (commitMs >= effect.deadlineMs) {
                  // The pure calculation crossed the cutoff in transit. Nothing was saved or sent.
                  storage.exec('ROLLBACK');
                  nowMs = commitMs;
                  return false;
                }
              }
              if (result.state !== null) save.run(JSON.stringify(result.state), epoch);
              if (request) remember.run(request.messageId, stamp, JSON.stringify(result.value));
              storage.exec('COMMIT');
              return true;
            } catch (error) { storage.exec('ROLLBACK'); throw error; }
          }
          if (authority ? authority.persist(write) : write()) return result.value;
        }
      } catch {
        unavailable = true;
        engine.close();
        throw new RoomError('unavailable');
      }
    });
    tail = operation.catch(() => {});
    return operation;
  }
  return Object.freeze({
    exchange(request, { reportedOnly = false, signal, authority } = {}) {
      requireThat(requestValid(request, scope));
      if (request.op === 'submit') requireThat(['push', 'hold'].includes(request.data.choice) && int(request.data.deadlineMs));
      if (request.op === 'advance') requireThat(request.data.frames.every(frame => frame.value === null));
      const name = request.op === 'membership' && request.data.change === 'claim' ? label(request.data.memberId) : null;
      return order({ op: 'exchange', request, label: name, reportedOnly }, signal, authority);
    },
    commit: (submissionId, signal, authority) => order({ op: 'commit', submissionId }, signal, authority),
    report: (submissionId, signal, authority) => order({ op: 'report', submissionId }, signal, authority),
    effects: () => order({ op: 'effects' }),
    async stop() {
      if (closed) return;
      closed = true;
      engine.close();
      await tail;
      storage.close();
    },
  });
}
