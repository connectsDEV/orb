import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rehearseBeacon } from './rehearse.mjs';
import { MessageChannel } from 'node:worker_threads';
import { openParticipant } from './participant.mjs';

test('a failing loss notification reaches the participant waiting for recovery', async () => {
  const { port1, port2 } = new MessageChannel();
  const participant = openParticipant(port1, () => { throw new Error('offline display'); });
  try {
    port2.postMessage('frozen');
    await assert.rejects(participant.observe('frozen'), /status delivery failed/);
    await assert.rejects(participant.observe('frozen'), /status delivery failed/);
  } finally { participant.close(); port2.close(); }
});

test('packaged Beacon: drop, fence, rehydrate, resnapshot and interrupt on a lost cut', {
  skip: process.env.BAGLE_DEPLOY_TLS_TEST !== '1', timeout: 45000,
}, async t => {
  const views = [];
  const result = await rehearseBeacon({ onView: view => views.push(view) });
  t.diagnostic(JSON.stringify(result));
  assert.equal(result.artifact, result.scope.buildId);
  assert.equal(result.scope.projectId, 'studio/beacon');
  assert.deepEqual(result.checkpoint, { tick: 1, checkpointId: 'beacon:1' });
  assert.deepEqual(result.epochs, [1, 2, 3, 4]);
  assert.equal(result.verifiedUpgrades, 5);
  assert.deepEqual(result.phases, ['frozen', 'frozen', 'frozen', 'interrupted']);
  assert.equal(result.staleGrant, 'forbidden');
  assert.equal(result.staleAdvance, 'unavailable');
  assert.equal(result.frozenSubmit, 'unavailable');
  assert.equal(result.duplicateSubmit, 'pending_effect');
  assert.equal(result.submissions, 1);
  assert.deepEqual(result.effects, [[result.submissionId, 'Ada:1']]);
  assert.equal(result.staleInputSent, true);
  assert.equal(result.stalePoll, 'unavailable');
  assert.equal(result.snapshot.position, 5);
  assert.equal(result.snapshot.resolvedTurn, 1);
  assert.deepEqual(views.map(({ status, board }) => [status, board?.position ?? null]), [
    ['joined', 4], ['frozen', null], ['resumed', 4], ['frozen', null],
    ['resumed', 5], ['frozen', null], ['interrupted', null],
  ]);
  assert.deepEqual(views.at(-1), { status: 'interrupted', board: null });
  assert.deepEqual(result.client, views.at(-1));
  assert.equal(result.terminalAction, 'unavailable');
  assert.equal(result.terminalSubmit, 'unavailable');
});
