import { createHash } from 'node:crypto';

export const gameSchema = `
  CREATE TABLE IF NOT EXISTS game_state (id INTEGER PRIMARY KEY CHECK (id = 1), body TEXT NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS exchanges (id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, body TEXT NOT NULL) STRICT;
`;

export function beaconJournal(db, transaction, close) {
  const readState = db.prepare('SELECT body FROM game_state WHERE id = 1');
  const writeState = db.prepare('INSERT INTO game_state VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET body = excluded.body');
  const readReply = db.prepare('SELECT fingerprint, body FROM exchanges WHERE id = ?');
  const writeReply = db.prepare('INSERT INTO exchanges VALUES (?, ?, ?)');
  return {
    load() {
      const stored = readState.get();
      return stored ? JSON.parse(stored.body) : undefined;
    },
    fingerprint: text => createHash('sha256').update(text).digest('hex'),
    recall: id => readReply.get(id),
    save(state, receipt) {
      if (!receipt) writeState.run(JSON.stringify(state));
      else if (!state) writeReply.run(receipt.id, receipt.fingerprint, JSON.stringify(receipt.result));
      else transaction(() => {
        writeState.run(JSON.stringify(state));
        writeReply.run(receipt.id, receipt.fingerprint, JSON.stringify(receipt.result));
      });
    },
    close,
  };
}
