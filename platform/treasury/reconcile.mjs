#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { id, insist } from './policy.mjs';
import { evidenceContinuity, inspectSettlement } from './settlement.mjs';
import { dispatchFrom, openJournal } from './store.mjs';

try {
  const [path, operation, leg, evidencePath] = process.argv.slice(2);
  insist(process.argv.length === 6 && id(operation) && ['forward', 'reverse'].includes(leg),
    'Usage: bagle-treasury-reconcile <journal> <operation> <forward|reverse> <independent-evidence.json>');
  const journal = openJournal(path, true);
  try {
    const evidence = JSON.parse(readFileSync(evidencePath, 'utf8'));
    const { envelope, previous, published } = dispatchFrom(journal.db, operation, leg);
    const report = inspectSettlement(envelope, evidence);
    evidenceContinuity(evidence, report, published);
    if (previous && previous.evidenceId !== published?.evidenceId) evidenceContinuity(evidence, report, previous);
    const claim = journal.db.prepare('SELECT dispatch FROM receipt WHERE coordinate = ?');
    for (const coordinate of report.coordinates) {
      const known = claim.get(coordinate);
      insist(!known || known.dispatch === report.dispatch, 'Receipt already belongs to another dispatch.');
    }
    console.log(JSON.stringify({ synthetic: true, ...report }));
    if (report.status === 'held') process.exitCode = 2;
  } finally {
    journal.close();
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
