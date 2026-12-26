import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';

// Internal store for one allocation. The operator must protect this database like a
// payment credential. Only the highest usable signature is retained, never logged.
export class ChannelJournal {
  #db;
  #cap;

  constructor(path, pins) {
    this.#cap = BigInt(pins.capStroops);
    this.#db = new DatabaseSync(path, {timeout:5000});
    try {
      this.#db.exec(`PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS channel (
          id INTEGER PRIMARY KEY CHECK (id=1), pins TEXT NOT NULL, state TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS accepted (authorization TEXT PRIMARY KEY NOT NULL);`);
      this.#db.prepare('INSERT OR IGNORE INTO channel VALUES (1,?,?)').run(JSON.stringify(pins), JSON.stringify({
        phase:'initial', highest:null, ledger:Number(pins.resetAnchor.ledger), effectiveAt:null, observations:{},
      }));
      const existing = JSON.parse(this.#db.prepare('SELECT pins FROM channel').get().pins);
      if (!isDeepStrictEqual(pins, existing)) throw new Error('Channel pins mismatch; use the original configuration.');
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  close() { if (this.#db.isOpen) this.#db.close(); }
  read() { return JSON.parse(this.#db.prepare('SELECT state FROM channel').get().state); }

  #change(required, change) {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const state = this.read();
      if (state.phase !== required) throw new Error(`Expected ${required} channel, found ${state.phase}.`);
      change(state);
      this.#db.prepare('UPDATE channel SET state=?').run(JSON.stringify(state));
      this.#db.exec('COMMIT');
      return state;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  reserve(operation) {
    this.#change('initial', s => { s.phase = 'reserved'; s.pending = operation; });
  }

  deploy(operation) {
    this.#change('released', s => { s.phase = 'opening'; s.pending = operation; });
  }

  recordVerified(pair) {
    this.#change('active', s => {
      const total = BigInt(pair.cumulativeStroops);
      const previous = BigInt(s.highest?.cumulativeStroops ?? '0');
      if (total <= previous || previous + BigInt(pair.incrementStroops) !== total)
        throw new Error('Expected an increasing authorization with the exact increment.');
      if (total > this.#cap) throw new Error('Authorization exceeds the funded cap.');
      if (!this.#db.prepare('INSERT OR IGNORE INTO accepted VALUES (?)').run(pair.authorizationId).changes)
        throw new Error('Authorization ID reuse.');
      s.highest = pair;
    });
  }

  fence(expected, operation) {
    return this.#change('active', s => {
      if (expected !== (s.highest?.cumulativeStroops ?? '0')) throw new Error('Meter and accepted authorization differ.');
      s.phase = s.highest ? 'closing' : 'waiting';
      s.pending = operation;
    });
  }

  refund(ledger, operation) {
    this.#change('refund-pending', s => {
      if (!Number.isSafeInteger(ledger) || ledger < s.effectiveAt) throw new Error('Refund is not effective yet.');
      s.phase = 'refunding';
      s.pending = operation;
    });
  }

  observe(kind, proof, reconcile) {
    const required = {release:'reserved',open:'opening',close:'closing',close_start:'waiting',refund:'refunding'};
    return this.#change(required[kind], s => {
      if (proof.ledger < s.ledger || Object.values(s.observations).includes(proof.hash))
        throw new Error('Stale or repeated transaction.');
      if (proof.ledger === s.ledger && s.position && (!proof.position || proof.position <= s.position))
        throw new Error('Operation precedes the previous movement in this ledger.');
      s.position = proof.position;
      s.pending = null;
      s.ledger = proof.ledger;
      s.observations[kind] = proof.hash;
      if (kind === 'release') s.phase = 'released';
      else if (kind === 'open') s.phase = 'active';
      else {
        const remaining = this.#cap - BigInt(s.highest?.cumulativeStroops ?? '0');
        if (kind === 'refund') {
          if (proof.ledger < s.effectiveAt || !proof.transfer) throw new Error('Missing effective refund transfer.');
        } else s.effectiveAt = proof.effectiveAt;
        if (proof.transfer && BigInt(proof.transfer.amountStroops) !== remaining) throw new Error('Wrong refund amount.');
        s.phase = remaining > 0n && !proof.transfer ? 'refund-pending' : 'reconciled';
      }
      // Campaign writes are idempotent by release ID and movement. If interrupted
      // before this commit, replay the same confirmed capture, never the transfer.
      reconcile?.(s);
    });
  }
}
