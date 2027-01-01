import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fingerprint } from '../../service-evidence/reconcile.mjs';
import { checkPackage } from './index.mjs';
import { comparePayer } from './payer.mjs';

const firstLine = statement => statement.attempts[0].increments[0].lines[0];
const privateMarker = 'private-payer-marker';

test('the exact offline payer statement compares paid attempts without collecting or establishing live evidence', async t => {
  const { fixture } = await checkPackage();
  const { report, observations, observationsSha256, statement, statementSha256 } = fixture;
  const pins = { observationsSha256, statementSha256 };
  const { status, paidStroops, returnedStroops, comparisonUsd, collectibleUsd, attempts, live } = comparePayer(fixture, pins);
  assert.deepEqual({ status, paidStroops, returnedStroops, comparisonUsd, collectibleUsd, live }, {
    status: 'held-unpriced', paidStroops: '41', returnedStroops: '59', comparisonUsd: null, collectibleUsd: null, live: false,
  });
  assert.deepEqual(attempts.map(({ attemptId, effect, paidStroops, comparisonUsd }) => [attemptId, effect, paidStroops, comparisonUsd]), [
    [report.attempts[0].attemptId, 'accepted', '35', '0.348'],
    [report.attempts[1].attemptId, 'rejected', '6', null],
    [report.attempts[2].attemptId, 'not-submitted', '0', null],
  ]);

  await t.test('the CLI refuses conflicting duplicate fields even when the last value matches both pins', t => {
    const dir = mkdtempSync(join(tmpdir(), 'payer-check-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, 'cut.json');
    const replay = text => {
      writeFileSync(file, text);
      return spawnSync(process.execPath, [join(import.meta.dirname, 'payer.mjs'), file, observationsSha256, statementSha256],
        { encoding: 'utf8' });
    };
    const pretty = JSON.stringify({ fixture: { statement, report, observations } }, null, 2);
    assert.equal(JSON.parse(replay(pretty).stdout).status, 'held-unpriced');
    const conflict = pretty.replace('"payer":', `"payer": "${privateMarker}", "payer":`);
    assert.deepEqual(JSON.parse(conflict), JSON.parse(pretty));
    const result = replay(conflict);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.ok(!result.stderr.includes(privateMarker));
  });

  await t.test('old pins do not authorize changed statement or observation bytes', () => {
    // Move one key to the end without changing any values or bindings.
    const { currency, ...statementFields } = statement;
    const { terms, ...observationFields } = observations;
    assert.throws(() => comparePayer({ ...fixture, statement: { ...statementFields, currency } }, pins), /payer evidence/i);
    assert.throws(() => comparePayer({ ...fixture, observations: { ...observationFields, terms } }, pins), /service evidence/i);
  });

  await t.test('a new observation pin does not cure a contradiction with the service report', () => {
    const changed = structuredClone(observations);
    changed.book.returnEvidenceId = 'another-fixture-return';
    assert.throws(() => comparePayer({ ...fixture, observations: changed }, {
      ...pins, observationsSha256: fingerprint(changed),
    }), /service evidence/i);
  });

  for (const [description, change] of [
    ['a different approval', s => { s.approvalDigest = 'a'.repeat(64); }],
    ['another allocation', s => { s.allocationId = 'another-allocation'; }],
    ['another funding scope', s => { s.fundingId = 'another-funding'; }],
    ['request groups swapped between attempts', s => {
      const [first, second] = s.attempts;
      [first.requestGroupId, second.requestGroupId] = [second.requestGroupId, first.requestGroupId];
    }],
    ['another generation', s => { s.attempts[0].requestGenerationId = s.attempts[1].requestGenerationId; }],
    ['another provider', s => { s.attempts[0].providerId = 'another-provider'; }],
    ['another served model', s => { s.attempts[0].servedModel = 'another-model'; }],
    ['a duplicate attempt', s => { s.attempts[1] = s.attempts[0]; }],
    ['paid stroops moved between attempts without changing the total', s => {
      s.attempts[0].paidStroops = '34';
      s.attempts[1].paidStroops = '7';
    }],
    ['reordered increments', s => { s.attempts[0].increments.reverse(); }],
    ['a duplicate increment', s => { s.attempts[0].increments[1] = s.attempts[0].increments[0]; }],
    ['a measurement from another increment', s => {
      const [first, second] = s.attempts[0].increments;
      [first.measurementId, second.measurementId] = [second.measurementId, first.measurementId];
    }],
    ['a missing line', s => { s.attempts[0].increments[0].lines.pop(); }],
    ['a duplicate meter line', s => { s.attempts[0].increments[0].lines[1] = firstLine(s); }],
    ['an unknown meter', s => { firstLine(s).meter = 'compute'; }],
    ['a different line unit', s => { firstLine(s).unit = 'request'; }],
    ['a changed quantity', s => { firstLine(s).quantity = '8'; }],
    ['a changed rate', s => { firstLine(s).rate = '0.01'; }],
    ['a changed amount', s => { firstLine(s).amount = '0.15'; }],
    ['a different quantity and rate with the same line amount', s => {
      Object.assign(firstLine(s), { quantity: '14', rate: '0.01' });
    }],
    ['a price supplied for unpriced usage', s => {
      Object.assign(s.attempts[1].increments[0].lines[0], { rate: '0.01', amount: '0.01' });
    }],
    ['a known price removed', s => { Object.assign(firstLine(s), { rate: null, amount: null }); }],
    ['a private statement field', s => { s.account = privateMarker; }],
    ['a private field inside a line', s => { firstLine(s).prompt = privateMarker; }],
    ['a different statement currency', s => { s.currency = 'EUR'; }],
    ['a different payer', s => { s.payer = 'another-payer'; }],
    ['a claimed live statement', s => { s.source = 'live-payer-statement'; }],
    ['a different balance currency', s => { s.balanceCut.currency = 'XLM'; }],
    ['a different release delta', s => { s.balanceCut.treasuryBeforeRelease = '3001'; }],
    ['different release and funding deltas that agree with one another', s => { s.balanceCut.treasuryAfterRelease = '3101'; }],
    ['a different recipient delta', s => { s.balanceCut.recipientAfterClose = '40'; }],
    ['a different return delta', s => { s.balanceCut.treasuryAfterReturn = '3058'; }],
    ['paid and returned deltas changed without changing the total', s => {
      s.balanceCut.recipientAfterClose = '40';
      s.balanceCut.treasuryAfterReturn = '3060';
    }],
  ]) {
    await t.test(`a fresh statement pin does not authorize ${description}`, () => {
      const changed = structuredClone(statement);
      change(changed);
      assert.throws(() => comparePayer({ ...fixture, statement: changed }, {
        ...pins, statementSha256: fingerprint(changed),
      }), error => {
        assert.match(error.message, /payer evidence/i);
        assert.ok(!error.message.includes(privateMarker), 'Refusal disclosed a private value.');
        return true;
      });
    });
  }
});
