import { DatabaseSync } from 'node:sqlite';
import { isAbsolute, join, resolve } from 'node:path';
import { artifactRoot, requirePlainPath } from '../../local-artifacts.mjs';
import { fingerprint } from '../../service-evidence/reconcile.mjs';

const digest = value => typeof value === 'string' && value.length === 64 && !/[^0-9a-f]/.test(value);

// Trusted setup capabilities, never JSON flags. Each must independently verify
// the exact, current binding and return its role-specific acknowledgment.
export function trialAuthority(input, { operator, supervisor, observer, signal }) {
  const { approvalSha256, receiptSha256, promptSha256, compiledDirectory, trialDirectory, journalDirectory, expiresAt } = input;
  const review = Object.freeze({ approvalSha256, receiptSha256, promptSha256, compiledDirectory, trialDirectory, journalDirectory, expiresAt });
  const paths = [compiledDirectory, trialDirectory, journalDirectory];
  const roles = { operator, supervisor, observer };
  const checks = Object.values(roles);
  if (Object.keys(input).length !== Object.keys(review).length || !Object.keys(review).every(key => Object.hasOwn(input, key)) ||
      ![approvalSha256, receiptSha256, promptSha256].every(digest) || !Number.isSafeInteger(expiresAt) ||
      paths.some(path => typeof path !== 'string' || !isAbsolute(path) || resolve(path) !== path) ||
      new Set(paths).size !== 3 || !(signal instanceof AbortSignal) ||
      checks.some(check => typeof check !== 'function') || new Set(checks).size !== checks.length) {
    throw new Error('Missing CPU trial review or capabilities.');
  }
  const deadline = performance.now() + (expiresAt - Date.now());
  function active() {
    if (signal.aborted || Date.now() >= expiresAt || performance.now() >= deadline) throw new Error('CPU trial stopped or expired.');
  }
  function verify(phase, binding = {}) {
    const request = Object.freeze({ review, phase, ...binding });
    for (const [role, check] of Object.entries(roles)) {
      active();
      const acknowledgment = check(request);
      if (acknowledgment instanceof Promise) acknowledgment.catch(() => {});
      if (acknowledgment !== fingerprint([role, request])) throw new Error('CPU trial verification refused.');
    }
    active();
  }
  verify('review');
  function reserve(journal, executable, scope, stepId) {
    const binding = { executable, scope, stepId };
    verify('reserve', binding);
    const obligationSha256 = journal.claim(scope, stepId);
    verify('start', binding);
    journal.requireClaim();
    active();
    return {
      obligationSha256,
      check(phase, pid, commandStepId, authorization) {
        if (!Number.isSafeInteger(pid) || pid < 1) throw new Error('Missing CPU worker identity.');
        verify(phase, { ...binding, pid, commandStepId, authorization: Object.freeze(authorization) });
        journal.requireClaim();
        active();
      },
    };
  }
  return { review, signal, reserve, active };
}

// Provisioned once by the trusted operator, outside the disposable service books.
// There is no create/reset path here. One slot for the entire reviewed operation,
// not one per freshly generated service approval, room, generation or attempt.
export async function openTrialJournal(review) {
  const root = await artifactRoot(review.journalDirectory);
  const path = join(root, 'cpu-trial.sqlite');
  await requirePlainPath(path, false);
  const db = new DatabaseSync(path);
  const pin = fingerprint(review);
  try {
    db.exec('PRAGMA synchronous = FULL; PRAGMA trusted_schema = OFF');
    const slots = db.prepare('SELECT review, state FROM trial').all();
    if (slots.length !== 1 || slots[0].review !== pin || slots[0].state !== 'ready') {
      throw new Error('Missing, changed or consumed CPU trial review.');
    }
  } catch (error) {
    db.close();
    throw error;
  }
  let obligation;
  function update(sql, ...args) {
    if (db.prepare(sql).run(...args).changes !== 1) throw new Error('CPU trial obligation unavailable.');
  }
  return {
    claim(scope, stepId) {
      const binding = fingerprint({ scope, stepId });
      // Autocommit must complete BEFORE spawn, even if process creation then fails.
      update(`UPDATE trial SET state='unknown', reserved=35, obligation=?
        WHERE review=? AND state='ready' AND obligation IS NULL AND reserved=0 AND evidence IS NULL`, binding, pin);
      obligation = binding;
      return binding;
    },
    requireClaim() {
      const row = db.prepare(`SELECT 1 FROM trial WHERE review=? AND state='unknown' AND reserved=35
        AND obligation=? AND evidence IS NULL`).get(pin, obligation);
      if (!row) throw new Error('CPU trial reservation lost.');
    },
    complete(evidence) {
      update(`UPDATE trial SET state='closed', evidence=?
        WHERE review=? AND state='unknown' AND reserved=35 AND obligation=? AND evidence IS NULL`, evidence, pin, obligation);
    },
    close() { db.close(); },
  };
}
