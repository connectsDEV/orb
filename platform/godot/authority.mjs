import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createPlayerGateway } from './player-gateway.mjs';
import {
  AUTHORITY_VERSION, RoomError, cutValid, decode, encode, fields, grantValid, id, int, profileValid,
  replyValid, requestValid, requireThat, same, scopeValid, watch,
} from './wire.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
const fail = () => new RoomError('unavailable');
const matches = (value, valid, expected) => valid(value) && same(value, expected);

/** One broker per assigned room; both handles and epoch/session checks are server-only. */
export function openAuthorityBroker({ filename, scope, profile, clock = Date.now, grantMs = 15_000,
  callMs = 750, heartbeatMs = 5_000, onInterruption = () => {}, reconcile }) {
  requireThat(id(filename) && scopeValid(scope) && profileValid(profile) && typeof clock === 'function' &&
    int(grantMs, 1) && grantMs <= 30_000 && int(callMs, 1) && callMs <= 30_000 &&
    int(heartbeatMs, 1) && heartbeatMs <= 30_000 && typeof onInterruption === 'function' &&
    (reconcile === undefined || typeof reconcile === 'function'));
  scope = Object.freeze({ ...scope });
  profile = Object.freeze({ ...profile });
  const db = new DatabaseSync(filename, { timeout: 1000 });
  let active, ownedEpoch = null, closed = false;
  const connections = new Set();
  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS authority (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1), project TEXT NOT NULL, build TEXT NOT NULL,
        room TEXT NOT NULL, game TEXT NOT NULL, definition TEXT NOT NULL, epoch INTEGER NOT NULL DEFAULT 0,
        phase TEXT NOT NULL DEFAULT 'new', grant TEXT, expires INTEGER, session TEXT, cut TEXT
      ) STRICT;
      CREATE TABLE IF NOT EXISTS possible_submission (id TEXT PRIMARY KEY) STRICT;
      CREATE TABLE IF NOT EXISTS live_process (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1), epoch INTEGER NOT NULL
      ) STRICT;
    `);
    db.prepare('INSERT OR IGNORE INTO authority (singleton, project, build, room, game, definition) VALUES (1, ?, ?, ?, ?, ?)')
      .run(scope.projectId, scope.buildId, scope.roomId, profile.gameId, profile.definitionVersion);
    const row = db.prepare('SELECT project, build, room, game, definition FROM authority').get();
    requireThat(row.project === scope.projectId && row.build === scope.buildId && row.room === scope.roomId &&
      row.game === profile.gameId && row.definition === profile.definitionVersion, 'forbidden');
  } catch (error) { db.close(); throw error; }
  const read = db.prepare('SELECT epoch, phase, grant, expires, session, cut FROM authority');
  const mint = db.prepare(`UPDATE authority SET epoch = epoch + 1, grant = ?, expires = ?, phase = 'offered'
    WHERE epoch = ? AND NOT EXISTS (SELECT 1 FROM live_process)
      AND (phase IN ('new', 'frozen') OR (phase = 'offered' AND expires <= ?))`);
  const takeOver = db.prepare(`UPDATE authority SET epoch = epoch + 1, grant = ?, expires = ?, session = NULL, phase = 'offered'
    WHERE epoch = ? AND phase IN ('ready', 'await_restore', 'recovering') AND cut IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM live_process)`);
  const abortUnrestorable = db.prepare(`UPDATE authority SET grant = NULL, expires = NULL, session = NULL, phase = 'interrupted'
    WHERE epoch = ? AND phase = 'ready' AND cut IS NULL AND NOT EXISTS (SELECT 1 FROM live_process)`);
  const drainSealed = db.prepare(`UPDATE authority SET session = NULL, grant = NULL, expires = NULL, phase = 'draining'
    WHERE epoch = ? AND phase IN ('ready', 'draining') AND EXISTS (SELECT 1 FROM live_process WHERE epoch = authority.epoch)`);
  const finishSealed = db.prepare(`UPDATE authority SET phase = 'interrupted'
    WHERE epoch = ? AND phase = 'draining' AND EXISTS (SELECT 1 FROM live_process WHERE epoch = authority.epoch)`);
  const claim = db.prepare(`UPDATE authority SET session = ?, phase = ?, grant = NULL, expires = NULL
    WHERE epoch = ? AND phase = 'offered' AND grant = ? AND expires > ?`);
  const freezeEpoch = db.prepare(`UPDATE authority SET phase = ?, session = NULL, grant = NULL, expires = NULL
    WHERE epoch = ? AND phase NOT IN ('interrupted', 'draining') AND (phase <> 'frozen' OR ? = 'interrupted')`);
  const saved = db.prepare('UPDATE authority SET cut = ? WHERE epoch = ? AND session = ?');
  const move = db.prepare('UPDATE authority SET phase = ? WHERE epoch = ? AND session = ? AND phase = ?');
  const reserve = db.prepare(`INSERT OR IGNORE INTO possible_submission SELECT ? FROM authority
    WHERE epoch = ? AND session = ? AND phase = 'ready' AND cut IS NOT NULL`);
  function now() {
    const time = clock();
    requireThat(int(time) && int(time + grantMs), 'unavailable');
    return time;
  }
  const cutOf = row => row.cut === null ? null : JSON.parse(row.cut);
  function current(connection) {
    const row = read.get();
    requireThat(connection && active === connection && row.epoch === connection.epoch && row.session === connection.session, 'unavailable');
    return row;
  }
  function dispose(connection, reason) {
    if (!connection || connection.closed) return;
    connection.closed = true;
    connections.delete(connection);
    clearInterval(connection.heartbeat);
    clearTimeout(connection.handshake);
    connection.unwatch();
    connection.lifetime.abort();
    connection.pending?.reject(fail());
    if (active === connection) active = undefined;
    try { connection.socket.close(4000, reason); } catch { /* Socket already lost. */ }
  }
  function fence(connection = active, terminal = false) {
    if (connection?.closed || closed || ownedEpoch === null) return false;
    const epoch = connection?.epoch ?? ownedEpoch;
    const row = read.get();
    const ownsCurrent = epoch === ownedEpoch && epoch === row.epoch;
    const phase = connection?.liveProcess ? 'draining' :
      ownsCurrent && (terminal || (!row.cut && row.session)) ? 'interrupted' : 'frozen';
    const changed = ownsCurrent && freezeEpoch.run(phase, epoch, phase).changes === 1;
    dispose(connection, phase);
    if (changed || (connection && !ownsCurrent)) onInterruption(phase);
    else if (connection && connection.liveProcess && ['draining', 'interrupted'].includes(row.phase)) onInterruption(row.phase);
    return changed;
  }
  function send(connection, op, data = {}) {
    connection.socket.send(encode({ version: AUTHORITY_VERSION, epoch: connection.epoch, session: connection.session, op, ...data }));
  }
  function withAuthority(work, readyOnly) {
    const connection = active;
    function assertCurrent() {
      requireThat(!closed, 'unavailable');
      const row = current(connection);
      if (readyOnly) requireThat(row.phase === 'ready' && row.cut !== null, 'unavailable');
    }
    function persist(write) {
      requireThat(!closed, 'unavailable');
      // Serialize synchronous game-journal commits against takeOver's write to this journal.
      db.exec('BEGIN IMMEDIATE');
      try {
        assertCurrent();
        const result = write();
        db.exec('COMMIT');
        return result;
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    }
    assertCurrent();
    return work(connection.lifetime.signal, { assertCurrent, persist });
  }

  function exchange(connection, request, signal) {
    const row = current(connection);
    requireThat(!connection.pending && !signal?.aborted, 'unavailable');
    if (request.op === 'restore') {
      if (row.phase !== 'await_restore' || !matches(request.data, cutValid, cutOf(row))) {
        fence(connection, true);
        throw fail();
      }
    } else {
      requireThat(row.phase === 'ready' || (row.phase === 'recovering' && request.op !== 'submit' &&
        (request.op !== 'advance' || request.data.frames?.length === 0)), 'unavailable');
    }
    if (request.op === 'submit') {
      requireThat(row.cut !== null, 'unavailable');
      requireThat(id(request.data.submissionId) && reserve.run(request.data.submissionId, row.epoch, row.session).changes === 1, 'pending_effect');
    }
    return new Promise((resolve, reject) => {
      const cancel = () => fence(connection);
      const timeout = setTimeout(cancel, callMs);
      function finish(settle, value) {
        clearTimeout(timeout);
        signal?.removeEventListener('abort', cancel);
        connection.pending = undefined;
        settle(value);
      }
      connection.pending = { request, resolve: value => finish(resolve, value), reject: error => finish(reject, error) };
      signal?.addEventListener('abort', cancel, { once: true });
      try { send(connection, 'request', { request }); } catch { cancel(); }
    });
  }

  function confirmExit(epoch) {
    if (!closed && finishSealed.run(epoch).changes) onInterruption('interrupted');
  }

  function matchesAssignment(assignment) {
    return matches(assignment?.scope, scopeValid, scope) && matches(assignment?.profile, profileValid, profile);
  }

  return Object.freeze({
    get status() { return closed ? 'closed' : read.get().phase; },
    get epoch() { return closed ? null : read.get().epoch; },
    get ready() {
      if (closed || !active) return false;
      const row = read.get();
      return row.epoch === ownedEpoch && row.session === active.session && row.phase === 'ready' && row.cut !== null;
    },
    issueGrant() {
      requireThat(!closed, 'closed');
      const row = read.get();
      requireThat(ownedEpoch === null || ownedEpoch === row.epoch, 'stale');
      const issuedAtMs = now();
      requireThat(['new', 'frozen'].includes(row.phase) || (row.phase === 'offered' && row.expires <= issuedAtMs), 'unavailable');
      const grant = randomBytes(32).toString('base64url');
      const expiresAtMs = issuedAtMs + grantMs;
      requireThat(int(row.epoch + 1, 1) && mint.run(digest(grant), expiresAtMs, row.epoch, issuedAtMs).changes === 1, 'conflict');
      ownedEpoch = row.epoch + 1;
      return Object.freeze({ grant, scope, profile, epoch: ownedEpoch, expiresAtMs });
    },
    recoverOwner(previousEpoch) {
      requireThat(!closed, 'closed');
      requireThat(int(previousEpoch, 1) && int(previousEpoch + 1, 1) && ownedEpoch === null, 'conflict');
      const row = read.get();
      requireThat(row.epoch === previousEpoch && ['ready', 'await_restore', 'recovering'].includes(row.phase), 'conflict');
      if (row.cut === null) {
        requireThat(abortUnrestorable.run(previousEpoch).changes === 1, 'conflict');
        onInterruption('interrupted');
        throw fail();
      }
      // Compare and fence the old owner in the same durable operation that issues the new grant.
      const grant = randomBytes(32).toString('base64url');
      const expiresAtMs = now() + grantMs;
      requireThat(takeOver.run(digest(grant), expiresAtMs, previousEpoch).changes === 1, 'conflict');
      ownedEpoch = previousEpoch + 1;
      return Object.freeze({ grant, scope, profile, epoch: ownedEpoch, expiresAtMs });
    },
    // A sealed game cannot restore a cut. After losing its broker, the
    // supervisor can fence that exact assignment, never mint another grant.
    // Only its independently observed process exit permits terminal status.
    retireLiveProcess(assignment, exited) {
      requireThat(!closed && ownedEpoch === null && !active, 'conflict');
      requireThat(matchesAssignment(assignment) && int(assignment.epoch, 1) && exited instanceof Promise, 'forbidden');
      const { epoch } = assignment;
      requireThat(drainSealed.run(epoch).changes === 1, 'conflict');
      ownedEpoch = epoch;
      const result = exited.then(() => {
        requireThat(!closed, 'closed');
        confirmExit(epoch);
        requireThat(read.get().phase === 'interrupted', 'unavailable');
      }, () => { throw fail(); });
      onInterruption('draining');
      return result;
    },
    // One gateway per admitted player route. Never carry invitations or
    // connections over to a different engine session.
    playerGateway(options) {
      return withAuthority((signal, lease) => {
        const { available, ...config } = options;
        return createPlayerGateway({ ...config, scope, authoritySignal: signal, available() {
          if (signal.aborted) return false;
          try {
            lease.assertCurrent();
            return available === undefined || available() === true;
          } catch { return false; }
        } });
      }, true);
    },
    accept(socket) {
      requireThat(!closed && socket.readyState === 1, 'unavailable');
      const connection = { socket, epoch: null, session: null, pong: null, candidate: null, lifetime: new AbortController() };
      const interrupted = () => connection.session ? fence(connection) : dispose(connection, 'forbidden');
      connection.unwatch = watch(socket, {
        lost: interrupted,
        message(raw) {
          try {
            const message = decode(raw);
            if (!connection.session) {
              const row = read.get();
              requireThat(fields(message, 'version', 'op', 'grant', 'scope', 'profile', 'epoch') &&
                message.version === AUTHORITY_VERSION && message.op === 'attach' && int(message.epoch, 1) &&
                grantValid(message.grant) && matches(message.scope, scopeValid, scope) && matches(message.profile, profileValid, profile) &&
                row.epoch === message.epoch && message.epoch === ownedEpoch && !active, 'forbidden');
              const session = randomUUID();
              const cut = cutOf(row);
              requireThat(claim.run(session, cut ? 'await_restore' : 'ready', message.epoch, digest(message.grant), now()).changes === 1, 'forbidden');
              connection.session = session;
              connection.epoch = message.epoch;
              active = connection;
              clearTimeout(connection.handshake);
              send(connection, 'session', { scope, profile, cut });
              connection.heartbeat = setInterval(() => {
                try {
                  current(connection);
                  requireThat(connection.pong === null, 'unavailable');
                  connection.pong = randomUUID();
                  send(connection, 'ping', { nonce: connection.pong });
                } catch { fence(connection); }
              }, heartbeatMs);
              connection.heartbeat.unref();
              return;
            }
            const row = current(connection);
            requireThat(message.version === AUTHORITY_VERSION && message.epoch === connection.epoch && message.session === connection.session, 'stale');
            if (message.op === 'pong') {
              requireThat(fields(message, 'version', 'epoch', 'session', 'op', 'nonce') && connection.pong !== null && message.nonce === connection.pong);
              connection.pong = null;
              return;
            }
            const pending = connection.pending;
            requireThat(message.op === 'reply' && fields(message, 'version', 'epoch', 'session', 'op', 'reply') &&
              pending && replyValid(message.reply, pending.request), 'stale');
            const { request } = pending;
            const { result } = message.reply;
            if (request.op === 'restore') {
              if (!fields(result, 'restored') || result.restored !== true) { fence(connection, true); return; }
              requireThat(move.run('recovering', row.epoch, row.session, 'await_restore').changes === 1, 'stale');
            } else if (request.op === 'checkpoint' && cutValid(result) && result.tick === request.data.tick) {
              connection.candidate = { ...result };
            }
            pending.resolve(message.reply);
            if (reconcile && request.op === 'submit' && fields(result, 'status') && result.status === 'proposed') {
              // Not in the request's room order: reconciliation queues behind the submit.
              // A miss or transport error retains the original reservation for restore.
              void Promise.resolve().then(() => {
                if (current(connection).phase === 'ready') return reconcile(scope, request.data.submissionId);
              }).catch(() => {});
            }
          } catch { interrupted(); }
        },
      });
      connection.handshake = setTimeout(interrupted, callMs);
      connection.handshake.unref();
      connections.add(connection);
    },
    exchange(request, signal) {
      requireThat(!closed && requestValid(request, scope), 'forbidden');
      const connection = active;
      if (!connection?.liveProcess) return exchange(connection, request, signal);
      // Host receipt reads release Room ordering. Keep this single-flight pipe
      // ordered even when several lookups and the next tick arrive together.
      const reply = connection.liveProcess.then(() => exchange(connection, request, signal));
      connection.liveProcess = reply.catch(() => {});
      return reply;
    },
    // A memory-only simulation cannot restore a checkpoint in a second process.
    // Seal before starting physics. The seal survives broker crashes and is never
    // recycled, even if the child exits cleanly. A new race needs a new room.
    sealLiveProcess(assignment, session, exited) {
      requireThat(matchesAssignment(assignment) && assignment.epoch === ownedEpoch && id(session) &&
        session === active?.session && exited instanceof Promise, 'forbidden');
      return withAuthority((signal, lease) => {
        const connection = active;
        lease.persist(() => {
          const insert = db.prepare('INSERT OR IGNORE INTO live_process VALUES (1, ?)');
          requireThat(insert.run(connection.epoch).changes === 1, 'conflict');
        });
        connection.liveProcess = Promise.resolve();
        exited.then(() => {
          if (closed) return;
          if (!connection.closed) fence(connection);
          confirmExit(connection.epoch);
        }, () => { if (!closed) fence(connection); });
        return Object.freeze({ signal, assertCurrent: lease.assertCurrent });
      }, false);
    },
    withSession(work) { return withAuthority(work, false); },
    withReady(work) { return withAuthority(work, true); },
    confirmCheckpoint(cut) {
      requireThat(!closed, 'closed');
      const row = current(active);
      requireThat(active.candidate && matches(cut, cutValid, active.candidate) &&
        (!row.cut || cut.tick >= cutOf(row).tick), 'conflict');
      requireThat(saved.run(JSON.stringify(cut), row.epoch, row.session).changes === 1, 'stale');
      active.candidate = null;
    },
    confirmRecovery() {
      requireThat(!closed, 'closed');
      const row = current(active);
      requireThat(move.run('ready', row.epoch, row.session, 'recovering').changes === 1, 'unavailable');
    },
    freeze() { return fence(); },
    interrupt() { return fence(active, true); },
    close() {
      if (closed) return;
      try { fence(); }
      finally {
        closed = true;
        for (const connection of connections) dispose(connection, 'authority disconnected');
        db.close();
      }
    },
  });
}
