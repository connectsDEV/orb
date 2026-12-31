import assert from 'node:assert/strict';
import { test } from 'node:test';
import { exercise, first, next } from '../../service-evidence/exercise.mjs';
import cpu from './cpu.json' with { type: 'json' };
import { openFixtureWorker } from './worker-protocol.mjs';

async function start(t) {
  const f = await exercise(t);
  f.consent(first);
  const worker = openFixtureWorker(t, f, cpu);
  const { step, report } = await worker.first();
  assert.equal(report.choice, null);
  f.service.observe(f.roles.provider, step, report);
  return { f, worker, step };
}

async function finish(t) {
  const { f, worker, step } = await start(t);
  f.confirm(step);
  await f.restart();
  const final = await worker.continue();
  f.confirm(final);
  await f.restart();
  return { f, worker, final };
}

const book = f => f.meter.snapshot(f.roles.operator);

test('one fixture context releases only after both durable cumulative authorizations', async t => {
  const { f, worker, final } = await finish(t);
  assert.deepEqual(await worker.release(final), { choice: 'push', evidence: {
    source: 'synthetic-offline', channel: 'authenticated-inherited-ipc', steps: [
      { promptIds: 10, outputIds: 2, decodeEntries: 2, sampleEntries: 2, requiredCumulativeStroops: 20 },
      { promptIds: 0, outputIds: 3, decodeEntries: 3, sampleEntries: 3, requiredCumulativeStroops: 35 },
    ],
  } });
  assert.equal(book(f).lastAuthorizationId, final.stepId);
  await assert.rejects(worker.release(final), /already claimed/);
});

test('unknown authorization does not start step two, even after restart; it cannot re-enter a closed pipe', async t => {
  const { f, worker, step } = await start(t);
  const { signer, observer, operator } = f.roles;
  const pending = f.meter.beginAuthorization(signer, step);
  f.meter.checkAuthorization(signer, pending);
  await f.restart();
  await assert.rejects(worker.continue(), /matching authorized step required/);
  const held = book(f);
  assert.deepEqual([held.heldStroops, held.authorizedStroops, held.steps.map(row => row.phase)], ['20', '0', ['authorization-unknown']]);
  const result = { result: 'confirmed', authorizationId: pending.authorizationId, evidenceId: 'test-independent-confirmation' };
  f.meter.recordAuthorization(observer, pending, result);
  f.meter.reconcileAuthorization(operator, pending, result);
  assert.equal(book(f).authorizedStroops, '20');
  await assert.rejects(worker.continue(), /already claimed/);
  await assert.rejects(openFixtureWorker(t, f, cpu).first(), /obligation already claimed/);
});

test('a completed second measurement cannot release a choice with an unknown final authorization', async t => {
  const { f, worker, step } = await start(t);
  f.confirm(step);
  const final = await worker.continue();
  const pending = f.meter.beginAuthorization(f.roles.signer, final);
  f.meter.checkAuthorization(f.roles.signer, pending);
  await f.restart();
  await assert.rejects(worker.release(final), /matching authorized step required/);
  const held = book(f);
  assert.deepEqual([held.authorizedStroops, held.heldStroops, held.steps.at(-1).phase], ['20', '15', 'authorization-unknown']);
  assert.deepEqual(f.room.effects(), []);
});

test('Stop while paused persists a dispatch fence and does not authorize another decode', async t => {
  const { f, worker, step } = await start(t);
  f.confirm(step);
  await worker.stop();
  await f.restart();
  assert.equal(book(f).stopped, true);
  await assert.rejects(worker.continue(), /already claimed/);
  await assert.rejects(f.service.issue(f.roles.operator, next(step)), /stopped/);
  assert.deepEqual(book(f).steps.map(row => row.stepId), [step.stepId]);
});

test('a same-ID release with a replaced generation closes the pipe without releasing the choice', async t => {
  const { f, worker, final } = await finish(t);
  await assert.rejects(worker.release({ ...final, generation: 'another-generation' }), /replaced step scope/);
  await assert.rejects(worker.release(final), /already claimed/);
  assert.deepEqual(f.room.effects(), []);
});

test('losing the release reply does not repeat dispatch or guess the choice', async t => {
  const { f, worker, final } = await finish(t);
  const pending = worker.release(final);
  // The release write has started, but close the pipe before servicing a reply.
  const closed = worker.close();
  await assert.rejects(pending, /Offline worker: invalid or lost pipe reply/);
  await closed;
  await f.restart();
  assert.equal(book(f).authorizedStroops, '35');
  assert.equal(book(f).stopped, false);
  await assert.rejects(worker.release(final), /already claimed/);
  await assert.rejects(openFixtureWorker(t, f, cpu).first(), /obligation already claimed/);
  await assert.rejects(f.service.issue(f.roles.operator, next(book(f).steps[0])), /obligation already claimed/);
  assert.deepEqual(f.room.effects(), []);
});
