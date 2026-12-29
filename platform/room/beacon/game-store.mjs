import { DatabaseSync } from 'node:sqlite';
import { beaconJournal, gameSchema } from './game-journal.mjs';

export function openBeaconGameStore(filename) {
  const db = new DatabaseSync(filename);
  try {
    db.exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; ${gameSchema}`);
    return beaconJournal(db, work => {
      db.exec('BEGIN IMMEDIATE');
      try {
        work();
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    }, () => db.close());
  } catch (error) {
    db.close();
    throw error;
  }
}
