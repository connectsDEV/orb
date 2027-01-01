import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { routeFixture } from '../../../tools/stellar/routes-v2-fixture.mjs';
import { openSponsorRoutes, routeDigest, ROUTE_VERSION } from '../../routes/index.mjs';
import { exercise, first } from '../../service-evidence/exercise.mjs';
import { openServiceRegistry } from '../../service-evidence/index.mjs';
import { meteringApprovalDigest } from '../index.mjs';
import { fundReleasedAllocation } from './funding.mjs';

function journal(t) {
  const directory = mkdtempSync(join(tmpdir(), 'bagle-funding-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return join(directory, 'routes.sqlite');
}

function releaseFixture(path, f, { epochByte, phase = 'released' } = {}) {
  const xdr = routeFixture(epochByte);
  const { creator, operator, sponsor } = f.roles;
  const { projectId, roomId } = f.service.offer(operator, first.grantId);
  const { treasury, treasuryRouteId, releaseId, sourceA, pins } = xdr;
  const scope = { projectId, roomId, gameId: 'beacon', campaignId: 'fixture-campaign' };
  const routeId = '0', sponsorId = 'fixture:sponsor';
  const release = { routeId, releaseId, amountStroops: '100' };
  const deposit = xdr.deposit(90, sourceA, xdr.w(routeId), '150');
  const capture = xdr.release(99);
  const releaseEvidenceSha256 = routeDigest(capture);
  const approval = { version: ROUTE_VERSION, source: 'synthetic-offline', projectId, expiresAt: Number.MAX_SAFE_INTEGER,
    pins, routes: [{ routeId, sponsorId, source: sourceA, gameId: scope.gameId, campaignId: scope.campaignId,
      roomId, treasury, treasuryRouteId, limitStroops: '150' }],
    releases: [release], captures: [routeDigest(deposit), releaseEvidenceSha256],
    opening: routeDigest(xdr.balances(Number(pins.resetAnchor.ledger), '25', '3000', '4500')) };
  const sponsors = new Map([[sponsorId, sponsor]]);
  const book = { path, approval, approvedDigest: routeDigest(approval), operator, sponsorFor: id => sponsors.get(id) };
  using routes = openSponsorRoutes(book, { creator, operator, sponsors });
  routes.issue(sponsor, routeId);
  routes.credit(operator, scope, deposit);
  if (phase !== 'unknown') routes.reserveRelease(operator, release);
  if (phase !== 'unknown' && phase !== 'reserved') routes.confirmRelease(operator, releaseId, capture);
  if (phase === 'retired') routes.retire(sponsor, routeId);
  if (phase === 'stopped') routes.stop(creator);
  return { book, routeId, releaseId, releaseEvidenceSha256 };
}

const funded = f => f.service.read(f.roles.operator).charges.fundedStroops;

// Replace only the default meter with a separately approved one for the same
// joined participant. A competing release must fail independently of collisions
// on either of the terse default IDs used by the standalone service exercise.
async function competingAllocation(t, name) {
  const fixture = await exercise(t, undefined, { fund: false });
  const { roles, room } = fixture;
  const { observations: { terms } } = fixture.service.exportEvidence(roles.operator);
  const approval = { ...terms, allocationId: `allocation-${name}`, fundingId: `funding-${name}`,
    playerId: room.client.memberId, sponsorId: 'sponsor', recipientId: 'recipient', returnRecipientId: 'funder' };
  const directory = mkdtempSync(join(tmpdir(), 'bagle-meter-'));
  const path = join(directory, 'meter.sqlite');
  const allocation = { roles, restart };
  let registry;
  function restart() {
    registry?.close();
    registry = openServiceRegistry(path);
    const approvedDigest = meteringApprovalDigest(registry.id, approval);
    allocation.service = registry.openService({ approval, approvedDigest }, roles, () => 10_000,
      { client: room.client, connect(meter) { allocation.meter = meter; } });
  }
  t.after(() => {
    registry?.close();
    rmSync(directory, { recursive: true, force: true });
  });
  restart();
  return allocation;
}

async function competeForRelease({ path, epochByte, gate }) {
  const cleanup = [];
  let result;
  try {
    const f = await competingAllocation({ after: fn => cleanup.push(fn) }, epochByte);
    const release = releaseFixture(path, f, { epochByte });
    const { roomId, approvalDigest, allocationId, fundingId } = f.service.read(f.roles.operator);
    // Neither worker starts the handoff until both independent meters and
    // approved epochs are ready in the shared route journal.
    parentPort.postMessage('ready');
    Atomics.wait(gate, 0, 0, 10_000);
    assert.equal(Atomics.load(gate, 0), 1, 'Funding worker did not reach the competing start.');
    let receipt;
    try {
      receipt = fundReleasedAllocation(release, f);
    } catch (error) {
      assert.match(error.message, /already bound/);
    }
    assert.equal(funded(f), receipt ? '100' : '0');
    await f.restart();
    if (receipt) {
      assert.equal(receipt.approvalDigest, approvalDigest);
      assert.equal(receipt.roomId, roomId);
      assert.deepEqual(fundReleasedAllocation(release, f), receipt);
    } else {
      assert.throws(() => fundReleasedAllocation(release, f), /already bound/);
    }
    result = { roomId, approvalDigest, allocationId, fundingId, releaseId: release.releaseId, amount: funded(f) };
  } finally {
    for (const close of cleanup.reverse()) await close();
  }
  parentPort.postMessage(result);
}

async function raceFundingClaims(path) {
  const gate = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  const workers = [];
  const directory = dirname(path);
  let ready = 0, alarm;
  try {
    const claims = Promise.all(['a9', 'b1'].map(epochByte => new Promise((resolve, reject) => {
      const worker = new Worker(new URL(import.meta.url), {
        workerData: { path, epochByte, gate },
        env: { ...process.env, TMPDIR: directory, TEMP: directory, TMP: directory },
      });
      workers.push(worker);
      let result;
      worker.on('message', message => {
        if (message === 'ready') {
          if (++ready === 2) {
            Atomics.store(gate, 0, 1);
            Atomics.notify(gate, 0);
          }
        } else {
          result = message;
        }
      });
      worker.once('error', reject);
      worker.once('exit', code => {
        if (code === 0 && result) resolve(result);
        else reject(new Error(`Funding worker exited without a result (code ${code}).`));
      });
    })));
    const deadline = new Promise((_, reject) => {
      alarm = setTimeout(() => reject(new Error('Funding workers did not complete.')), 15_000);
    });
    return await Promise.race([claims, deadline]);
  } finally {
    clearTimeout(alarm);
    Atomics.store(gate, 0, -1);
    Atomics.notify(gate, 0);
    await Promise.all(workers.map(worker => worker.terminate()));
  }
}

function registerTests() {
  test('one of two competing workers funds its original allocation, with no transfer on recovery', async t => {
    const [a, b] = await raceFundingClaims(journal(t));
    assert.notEqual(a.roomId, b.roomId);
    assert.notEqual(a.approvalDigest, b.approvalDigest);
    assert.notEqual(a.allocationId, b.allocationId);
    assert.notEqual(a.fundingId, b.fundingId);
    assert.equal(a.releaseId, b.releaseId);
    assert.deepEqual([a.amount, b.amount].sort(), ['0', '100']);
  });

  for (const afterMeter of [false, true]) {
    test(`only the original routed allocation recovers an interruption ${afterMeter ? 'after' : 'before'} meter funding`, async t => {
      const f = await exercise(t, undefined, { fund: false });
      const release = releaseFixture(journal(t), f);
      const { projectId, buildId, roomId, allocationId, fundingId, approvalDigest } = f.service.read(f.roles.operator);
      const interruption = new Error('Interrupted before completing the handoff');
      const interrupted = { ...f, meter: { fund(actor) {
        if (afterMeter) f.meter.fund(actor);
        throw interruption;
      } } };
      assert.throws(() => fundReleasedAllocation(release, interrupted), error => error === interruption);
      assert.equal(funded(f), afterMeter ? '100' : '0');
      const other = await competingAllocation(t, 'intervening');
      const view = other.service.read(other.roles.operator);
      assert.notEqual(view.allocationId, allocationId);
      assert.notEqual(view.fundingId, fundingId);
      const competing = releaseFixture(release.book.path, other, { epochByte: 'a9' });
      assert.equal(competing.releaseId, release.releaseId);
      assert.throws(() => fundReleasedAllocation(competing, other), /already bound/);
      assert.equal(funded(other), '0');
      await f.restart();
      const expected = { projectId, buildId, roomId, routeId: release.routeId, releaseId: release.releaseId,
        releaseEvidenceSha256: release.releaseEvidenceSha256, fixtureTreasury: release.book.approval.routes[0].treasury,
        allocationEpoch: 'controlled', allocationId, fundingId, approvalDigest, fundedStroops: '100' };
      assert.deepEqual(fundReleasedAllocation(release, f), expected);
      assert.deepEqual(fundReleasedAllocation(release, f), expected);
      assert.equal(funded(f), '100');
    });
  }

  test('a release used by one allocation cannot fund another allocation in the same book or a fresh epoch', async t => {
    const path = journal(t);
    const a = await exercise(t, undefined, { fund: false });
    const original = releaseFixture(path, a);
    fundReleasedAllocation(original, a);
    const b = await exercise(t, undefined, { fund: false });
    assert.throws(() => fundReleasedAllocation(original, b), /principal|binding/);
    const replay = releaseFixture(path, b, { epochByte: 'a9' });
    assert.throws(() => fundReleasedAllocation(replay, b), /already bound/);
    assert.equal(funded(b), '0');
  });

  for (const phase of ['stopped', 'retired', 'unknown', 'reserved']) {
    test(`a ${phase} route or release does not fund the allocation`, async t => {
      const f = await exercise(t, undefined, { fund: false });
      const release = releaseFixture(journal(t), f, { phase });
      assert.throws(() => fundReleasedAllocation(release, f), /stopped|retired|not confirmed/);
      assert.equal(funded(f), '0');
    });
  }

  test('wrong route, capture, approval, sponsor, and missing journals cannot fund an allocation', async t => {
    const f = await exercise(t, undefined, { fund: false });
    const path = journal(t);
    const release = releaseFixture(path, f);
    const { book } = release;
    const approval = { ...book.approval, routes: book.approval.routes.map(route => ({ ...route, campaignId: 'substituted' })) };
    for (const invalid of [
      { ...release, routeId: '1' },
      { ...release, releaseId: 'malformed' },
      { ...release, releaseEvidenceSha256: '0'.repeat(64) },
      { ...release, releaseEvidenceSha256: book.approval.captures[0] },
      { ...release, releaseEvidenceSha256: true },
      { ...release, book: { ...book, approval: null } },
      { ...release, book: { ...book, approval, approvedDigest: routeDigest(approval) } },
      { ...release, book: { ...book, sponsorFor: () => f.roles.player } },
      { ...release, book: { ...book, path: `${path}.missing` } },
    ]) {
      assert.throws(() => fundReleasedAllocation(invalid, f), /approval|principal|journal|release|binding/i);
    }
    assert.equal(funded(f), '0');
    assert.equal(fundReleasedAllocation(release, f).fundedStroops, '100');
  });

  test('stopping the route after an interrupted claim prevents recovery from funding it', async t => {
    const f = await exercise(t, undefined, { fund: false });
    const release = releaseFixture(journal(t), f);
    const { creator, operator, sponsor } = f.roles;
    const interruption = new Error('Interrupted before meter funding');
    assert.throws(() => fundReleasedAllocation(release, { ...f, meter: { fund() { throw interruption; } } }),
      error => error === interruption);
    const sponsors = new Map([[release.book.approval.routes[0].sponsorId, sponsor]]);
    using routes = openSponsorRoutes(release.book, { creator, operator, sponsors });
    routes.stop(creator);
    await f.restart();
    assert.throws(() => fundReleasedAllocation(release, f), /stopped/);
    assert.equal(funded(f), '0');
  });

  test('pre-existing meter funding does not become the receipt for a fresh route handoff', async t => {
    const f = await exercise(t, undefined, { fund: true });
    const release = releaseFixture(journal(t), f);
    assert.throws(() => fundReleasedAllocation(release, f), /unexplained/i);
    await f.restart();
    assert.throws(() => fundReleasedAllocation(release, f), /unexplained/i);
  });
}

if (isMainThread) registerTests();
else await competeForRelease(workerData);
