import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { closeTime, ledgerAnchor } from '../../routes/rpc-fixture.mjs';
import { fingerprint } from '../../service-evidence/reconcile.mjs';
import { checkPackage } from './index.mjs';
import { replay, replayNativeTrial } from './replay.mjs';

function pinRouteReview({ routeCut: { archive, manifest, review }, routing }) {
  routing.rpc.archiveSha256 = review.archiveDigest = fingerprint(archive);
  routing.manifestDigest = review.auditManifestDigest = fingerprint(manifest);
  routing.rpc.reviewSha256 = fingerprint(review);
}

test('offline replay verifies the route, funding, and payer cut without establishing live payment', async t => {
  const output = await checkPackage();
  const { local, fixture, replaySha256 } = output;
  const cut = { local, fixture };

  await t.test('a fresh process can replay the saved check after the operator books close', t => {
    const dir = mkdtempSync(join(tmpdir(), 'sponsor-replay-'));
    t.after(() => rmSync(dir, { force: true, recursive: true }));
    const file = join(dir, 'private-input.json');
    writeFileSync(file, JSON.stringify(output, null, 2));
    const run = pin => spawnSync(process.execPath, [join(import.meta.dirname, 'replay.mjs'), file, pin], { encoding: 'utf8' });
    const accepted = run(replaySha256);
    assert.equal(accepted.status, 0, accepted.stderr);
    assert.deepEqual(JSON.parse(accepted.stdout), replay(cut, replaySha256));
    const rejected = run('0'.repeat(64));
    assert.equal(rejected.status, 1);
    assert.equal(rejected.stdout, '');
    assert.ok(!rejected.stderr.includes(file));
  });

  await t.test('the original cut reconciles in synthetic units and remains unpriced', () => {
    const { status, live, deposits, releasedStroops, fundedStroops, paidStroops, returnedStroops,
      pricing, comparisonUsd, collectibleUsd, ledgerInclusion, attempts } = replay(cut, replaySha256);
    assert.deepEqual({ status, live, deposits, releasedStroops, fundedStroops, paidStroops, returnedStroops,
      pricing, comparisonUsd, collectibleUsd, ledgerInclusion }, {
      status: 'offline-replayed', live: false, deposits: 2, releasedStroops: '100', fundedStroops: '100',
      paidStroops: '41', returnedStroops: '59', pricing: 'held-unpriced', comparisonUsd: null, collectibleUsd: null,
      ledgerInclusion: 'not-established',
    });
    assert.deepEqual(attempts.map(attempt => [attempt.effect, attempt.paidStroops, attempt.comparisonUsd]), [
      ['accepted', '35', '0.348'], ['rejected', '6', null], ['not-submitted', '0', null],
    ]);
  });

  await t.test('native replay cannot accept even a correctly pinned inert cut', () => {
    assert.throws(() => replayNativeTrial(cut, { replaySha256, approvalSha256: 'a'.repeat(64), receiptSha256: 'b'.repeat(64) }),
      /substituted worker evidence/);
  });

  await t.test('a pin for a different cut cannot authorize the original evidence', () => {
    const stalePin = fingerprint({ local, fixture: { ...fixture, refusals: [] } });
    assert.throws(() => replay(cut, stalePin));
  });

  await t.test('a fresh pin cannot substitute the inventoried executable', () => {
    const changed = { local: { ...local, executableHash: '0'.repeat(64) }, fixture };
    assert.throws(() => replay(changed, fingerprint(changed)));
  });

  for (const [description, change] of [
    ['swapped recipient and return references in both observations and report', changed => {
      const { recipientId, returnRecipientId } = changed.observations.roles;
      for (const roles of [changed.observations.roles, changed.report.roles]) Object.assign(roles, { recipientId: returnRecipientId, returnRecipientId: recipientId });
      changed.observationsSha256 = fingerprint(changed.observations);
    }],
    ['a replacement epoch in both service records', changed => {
      changed.observations.terms.epoch = changed.report.epoch = 'replacement';
      changed.observationsSha256 = fingerprint(changed.observations);
    }],
    ['a replacement epoch in the funding receipt', ({ funding }) => { funding.allocationEpoch = 'replacement'; }],
    ['non-fixture envelope bytes with the same transaction body hash', changed => {
      const tx = changed.routeCut.archive.transfers[0].transaction.result;
      tx.envelopeXdr += 'AAAA';
      pinRouteReview(changed);
    }],
    ['substituted worker measurement', ({ workerEvidence }) => {
      workerEvidence.authorizationCuts[0].measurementId = workerEvidence.authorizationCuts[1].measurementId;
    }],
    ['cumulative credit reordered across the required pause', ({ workerEvidence }) => {
      workerEvidence.authorizationCuts.reverse();
    }],
    ['work moved ahead of authorization', ({ workerEvidence: { trace } }) => {
      const gate = trace.findIndex(row => row.event === 'authorized');
      [trace[gate], trace[gate + 1]] = [trace[gate + 1], trace[gate]];
    }],
    ['prefill billed again on continuation', ({ workerEvidence }) => { workerEvidence.steps[1].promptIds = 10; }],
    ['fixture mislabeled as native', ({ workerEvidence }) => { workerEvidence.source = 'compiled'; }],
    ['funding attached to the comparison room', ({ funding, routeCut }) => {
      funding.roomId = routeCut.manifest.routes[1].roomId;
    }],
    ['campaigns swapped consistently across the route records', changed => {
      const { approval, manifest, allocations } = changed.routeCut;
      for (const [first, second] of [approval.routes, manifest.routes, allocations]) {
        [first.campaignId, second.campaignId] = [second.campaignId, first.campaignId];
      }
      const [first, second] = changed.routing.allocations;
      for (const key of ['expected', 'observed']) {
        [first[key].campaignId, second[key].campaignId] = [second[key].campaignId, first[key].campaignId];
      }
      changed.routing.approvalSha256 = fingerprint(approval);
      pinRouteReview(changed);
    }],
    ['funding referring to a different release', ({ funding }) => {
      const [first] = funding.releaseId;
      funding.releaseId = (first === '0' ? '1' : '0') + funding.releaseId.slice(1);
    }],
    ['a valid replacement ledger header outside the reviewed identity', changed => {
      const { archive } = changed.routeCut;
      const { ledger } = archive.transfers[0].transaction.result;
      const { result } = archive.ledgers.find(reply => reply.result.ledgers[0].sequence === ledger);
      result.ledgers[0] = ledgerAnchor(ledger, closeTime(ledger), 101);
      pinRouteReview(changed);
    }],
    ['an envelope copied from a different transaction', changed => {
      const [first, second] = changed.routeCut.archive.transfers;
      first.transaction.result.envelopeXdr = second.transaction.result.envelopeXdr;
      pinRouteReview(changed);
    }],
    ['a request generation copied from another attempt', changed => {
      const [first, second] = changed.statement.attempts;
      first.requestGenerationId = second.requestGenerationId;
      changed.statementSha256 = fingerprint(changed.statement);
    }],
    ['a payer payout mismatch with the same total outflow', changed => {
      changed.statement.balanceCut.recipientAfterClose = '40';
      changed.statement.balanceCut.treasuryAfterReturn = '3060';
      changed.statementSha256 = fingerprint(changed.statement);
    }],
    ['a cached routing success over a contradictory allocation', ({ routeCut }) => {
      routeCut.allocations[0].availableStroops = '49';
    }],
  ]) {
    await t.test(`a fresh pin cannot authorize ${description}`, () => {
      const changed = { local, fixture: structuredClone(fixture) };
      change(changed.fixture);
      assert.throws(() => replay(changed, fingerprint(changed)));
    });
  }
});
