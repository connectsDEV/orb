import { createHmac } from 'node:crypto';
import { decodeSnapshot, encodeState } from './snapshot.mjs';

export const roomSchema = `
  CREATE TABLE IF NOT EXISTS rooms (
    room_id TEXT PRIMARY KEY, state TEXT NOT NULL, tick INTEGER NOT NULL, time INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS submissions (
    submission_id TEXT PRIMARY KEY, room_id TEXT NOT NULL,
    member_id TEXT NOT NULL, seat_id TEXT NOT NULL, generation INTEGER NOT NULL,
    revision INTEGER NOT NULL, decision_id TEXT NOT NULL, action_key TEXT NOT NULL,
    fingerprint TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('proposed', 'applied', 'rejected')),
    UNIQUE(room_id, member_id, seat_id, generation, action_key)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS applied_decision ON submissions(room_id,seat_id,decision_id) WHERE status = 'applied';
  CREATE UNIQUE INDEX IF NOT EXISTS pending_seat ON submissions(room_id,seat_id) WHERE status = 'proposed';
`;

export function roomJournal(db, key) {
  const put = db.prepare(`INSERT INTO rooms VALUES (?, ?, ?, ?)
    ON CONFLICT(room_id) DO UPDATE SET state = excluded.state`);
  const step = db.prepare('UPDATE rooms SET tick = ?, time = ? WHERE room_id = ?');
  const load = db.prepare('SELECT state, tick, time FROM rooms WHERE room_id = ?');
  const byId = db.prepare('SELECT * FROM submissions WHERE room_id = ? AND submission_id = ?');
  const byKey = db.prepare(`SELECT * FROM submissions WHERE room_id = ? AND member_id = ?
    AND seat_id = ? AND generation = ? AND action_key = ?`);
  const reserve = db.prepare('INSERT INTO submissions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const settle = db.prepare("UPDATE submissions SET status = ? WHERE submission_id = ? AND status = 'proposed'");
  const list = db.prepare("SELECT * FROM submissions WHERE room_id = ? AND status = 'proposed' ORDER BY rowid");
  const applied = db.prepare(`SELECT 1 FROM submissions WHERE room_id = ? AND seat_id = ?
    AND decision_id = ? AND status = 'applied' LIMIT 1`);
  return {
    save(room) { put.run(room.state.scope.roomId, encodeState(room.state), room.tick, room.time); },
    step(room) { step.run(room.tick, room.time, room.state.scope.roomId); },
    load(scope) { return decodeSnapshot(load.get(scope.roomId), scope); },
    byId(scope, submissionId) { return byId.get(scope.roomId, submissionId); },
    byKey(scope, { memberId, seatId, generation, key: actionKey }) {
      return byKey.get(scope.roomId, memberId, seatId, generation, actionKey);
    },
    pending(scope) { return list.all(scope.roomId); },
    applied(scope, seatId, decisionId) { return !!applied.get(scope.roomId, seatId, decisionId); },
    fingerprint(contents) { return createHmac('sha256', key).update(contents).digest('hex'); },
    reserve(scope, value) {
      reserve.run(value.submissionId, scope.roomId, value.memberId, value.seatId, value.generation,
        value.revision, value.decisionId, value.key, value.fingerprint, 'proposed');
    },
    settle(submissionId, status) { settle.run(status, submissionId); },
  };
}
