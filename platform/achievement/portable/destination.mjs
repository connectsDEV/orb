import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, openSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { MAX_STATUS_MS, atomic, credentialDigest, fields, hex, now, obligation, pathOf, policyDigest, readCredential,
  readCut, readPolicy, requireThat, uuid } from './contract.mjs';

const schema = `
  CREATE TABLE destination_pin (id INTEGER PRIMARY KEY CHECK (id = 1), journal TEXT NOT NULL, policy TEXT NOT NULL) STRICT;
  CREATE TABLE journal.destination_pin (id INTEGER PRIMARY KEY CHECK (id = 1), journal TEXT NOT NULL, policy TEXT NOT NULL) STRICT;
  CREATE TABLE journal.watermarks (id INTEGER PRIMARY KEY CHECK (id = 1), clock INTEGER NOT NULL, cut INTEGER NOT NULL) STRICT;
  INSERT INTO journal.watermarks VALUES (1, -1, -1);
  CREATE TABLE journal.status (
    id TEXT PRIMARY KEY, digest TEXT NOT NULL, observed INTEGER NOT NULL, consent TEXT NOT NULL, issuance TEXT NOT NULL
  ) STRICT;
  CREATE TABLE journal.current_status (scope TEXT PRIMARY KEY, id TEXT NOT NULL) STRICT;
  CREATE TABLE journal.revoked (scope TEXT PRIMARY KEY) STRICT;
  CREATE TABLE journal.credits (
    scope TEXT PRIMARY KEY, digest TEXT NOT NULL, credit TEXT NOT NULL UNIQUE, credited_at INTEGER NOT NULL
  ) STRICT;
`;

function openJournal({ storePath, journalId, policy: input, clock = Date.now, create = false }, readOnly) {
  const policy = readPolicy(input);
  const pin = policyDigest(policy);
  const path = pathOf(storePath);
  const journalPath = `${path}.restore`;
  requireThat(uuid(journalId) && typeof clock === 'function' && !(readOnly && create));
  if (create) {
    requireThat(!existsSync(path) && !existsSync(journalPath), 'destination_exists');
    closeSync(openSync(path, 'wx', 0o600));
    closeSync(openSync(journalPath, 'wx', 0o600));
  }
  requireThat(existsSync(path) && existsSync(journalPath), 'unsafe_restore');
  const db = new DatabaseSync(path, { readOnly, timeout: 5000 });
  try {
    if (readOnly) db.exec('PRAGMA query_only = ON');
    db.prepare('ATTACH DATABASE ? AS journal').run(journalPath);
    if (!readOnly) db.exec(`PRAGMA main.journal_mode = DELETE; PRAGMA main.synchronous = FULL;
      PRAGMA journal.journal_mode = DELETE; PRAGMA journal.synchronous = FULL;`);
    if (create) atomic(db, () => {
      db.exec(schema);
      db.prepare('INSERT INTO main.destination_pin VALUES (1, ?, ?)').run(journalId, pin);
      db.prepare('INSERT INTO journal.destination_pin VALUES (1, ?, ?)').run(journalId, pin);
    });
    requireThat(db.prepare(`SELECT 1 FROM main.destination_pin m JOIN journal.destination_pin j USING (id, journal, policy)
      WHERE m.id = 1 AND m.journal = ? AND m.policy = ?`).get(journalId, pin), 'unsafe_restore');
    const marks = db.prepare('SELECT clock, cut FROM journal.watermarks WHERE id = 1');
    requireThat(marks.get(), 'unsafe_restore');
    return { db, policy, clock, marks };
  } catch (error) {
    db.close();
    throw error;
  }
}

function checkSubject(credential, subject) {
  requireThat(hex(subject) && credential.subject === subject, 'wrong_subject');
}

function status(db, credential, at) {
  if (at >= credential.expiresAtMs) return 'expired';
  const scope = obligation(credential);
  if (db.prepare('SELECT 1 FROM journal.revoked WHERE scope = ?').get(scope)) return 'revoked';
  const row = db.prepare(`SELECT s.digest, s.consent, s.issuance, s.observed, c.id AS current_id
    FROM journal.status s JOIN journal.current_status c ON c.scope = ? WHERE s.id = ?`).get(scope, credential.credentialId);
  if (!row || row.digest !== credentialDigest(credential)) return 'unknown_status';
  if (row.consent === 'withdrawn') return 'withdrawn';
  if (row.consent !== 'active' || row.issuance !== 'active') return 'unavailable';
  if (row.current_id !== credential.credentialId || row.observed > at || at - row.observed >= MAX_STATUS_MS) return 'stale_status';
  return 'eligible';
}

/** Trusted status intake. The presenter and credit operator must not supply a cut. */
export function openPortableStatusImport(options) {
  requireThat(!options.create);
  const { db, policy, clock, marks } = openJournal(options, false);
  return Object.freeze({
    close: () => db.close(),
    publish(evidence) {
      // The independent verifier supplies this cut, never the presenter. No field authenticates it.
      const { credential: input, cut: supplied } = fields(evidence, ['credential', 'cut']);
      const credential = readCredential(input, policy);
      atomic(db, () => {
        const at = now(clock);
        const watermark = marks.get();
        requireThat(at >= watermark.clock, 'invalid_clock');
        const cut = readCut(supplied, credential, at);
        requireThat(cut.observedAtMs > watermark.cut, 'old_cut');
        const existing = db.prepare('SELECT digest, consent FROM journal.status WHERE id = ?').get(credential.credentialId);
        requireThat(!existing || existing.digest === cut.credentialDigest, 'wrong_status');
        db.prepare(`INSERT INTO journal.status VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE
          SET observed = excluded.observed, consent = excluded.consent, issuance = excluded.issuance`).run(credential.credentialId,
          cut.credentialDigest, cut.observedAtMs, existing?.consent === 'withdrawn' ? 'withdrawn' : cut.consent, cut.issuance);
        const scope = obligation(credential);
        db.prepare(`INSERT INTO journal.current_status VALUES (?, ?) ON CONFLICT(scope) DO UPDATE SET id = excluded.id`)
          .run(scope, credential.credentialId);
        if (cut.issuance === 'revoked') db.prepare('INSERT OR IGNORE INTO journal.revoked VALUES (?)').run(scope);
        db.prepare('UPDATE journal.watermarks SET clock = ?, cut = ? WHERE id = 1').run(at, cut.observedAtMs);
      });
    },
  });
}

/** Trusted destination host. Accept only an independently enrolled subject. */
export function openPortableDestination(options) {
  const { db, policy, clock, marks } = openJournal(options, false);
  const observe = db.prepare('UPDATE journal.watermarks SET clock = ? WHERE id = 1');
  const getCredit = db.prepare('SELECT credit FROM journal.credits WHERE scope = ?');
  return Object.freeze({
    close: () => db.close(),
    accept(input, subject) {
      const credential = readCredential(input, policy);
      checkSubject(credential, subject);
      const result = atomic(db, () => {
        const at = now(clock);
        requireThat(at >= marks.get().clock, 'invalid_clock');
        observe.run(at);
        const scope = obligation(credential);
        if (getCredit.get(scope)) return { status: 'already_credited' };
        const decision = status(db, credential, at);
        if (decision !== 'eligible') return { status: decision };
        const creditId = randomUUID();
        db.prepare('INSERT INTO journal.credits VALUES (?, ?, ?, ?)').run(scope, credentialDigest(credential), creditId, at);
        return { status: 'credited', creditId };
      });
      requireThat(result.status === 'credited', result.status);
      return result;
    },
  });
}

/** Read-only destination verifier. A status read is not a reservation or an operation. */
export function openPortableVerifier(options) {
  const { db, policy, clock, marks } = openJournal(options, true);
  const getCredit = db.prepare('SELECT digest, credit, credited_at FROM journal.credits WHERE scope = ?');
  function read(input, subject, action) {
    const credential = readCredential(input, policy);
    checkSubject(credential, subject);
    db.exec('BEGIN');
    try {
      return action(credential, getCredit.get(obligation(credential)));
    } finally {
      db.exec('ROLLBACK');
    }
  }
  return Object.freeze({
    close: () => db.close(),
    verify(input, subject) {
      return read(input, subject, (credential, credit) => {
        const at = now(clock);
        requireThat(at >= marks.get().clock, 'invalid_clock');
        return { status: credit ? 'already_credited' : status(db, credential, at) };
      });
    },
    readCredit(input, subject) {
      return read(input, subject, (credential, credit) => credit?.digest === credentialDigest(credential)
        ? { status: 'credited', creditId: credit.credit, creditedAtMs: credit.credited_at }
        : { status: 'not_credited' });
    },
  });
}
