import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runQualifiedExercise, verifyQualifiedCapture } from '@bagle/market-evidence/qualified';
import { createTournament, pins, verifyServicePlay } from '@bagle/tournament';

const { BAGLE_QUALIFIED_CAPTURE, BAGLE_MARKET_TEST_WASM } = process.env;
assert(BAGLE_QUALIFIED_CAPTURE && BAGLE_MARKET_TEST_WASM, 'Generate the qualified Wasm capture (see market README)');
const capture = JSON.parse(readFileSync(BAGLE_QUALIFIED_CAPTURE, 'utf8'));
const wasm = readFileSync(BAGLE_MARKET_TEST_WASM);
const replay = value => verifyQualifiedCapture(value, { wasm });

test('reconciles actual play, timeout and withdrawal fallback, unused orders and a frozen dispute', () => {
  const report = replay(capture);
  assert.deepEqual(report.availability, { completed: 1, committed: 2 });
  assert.equal(report.creatorCost, 39);
  assert.equal(report.supplierEarnings, 39);
  assert.equal(report.directCost, 39);
  assert.equal(report.directSupplierEarnings, 39);
  assert.equal(report.returnedAfterMiss, 41);
  assert.equal(report.returnedAfterWithdrawal, 39);
  assert.equal(report.returnedUnused, 80);
  assert.equal(report.frozenForDispute, 39);
  const [delivered, missed, dispute, withdrawal] = report.responses;
  assert.equal(delivered.attempts, 4);
  assert.equal(delivered.onTime, 4);
  assert.equal(missed.attempts, 1);
  assert.equal(missed.onTime, 0);
  assert.equal(dispute.measured, 0);
  assert.equal(withdrawal.status, 'revoked');
  assert.equal(withdrawal.onTime, 1);
  assert.equal(withdrawal.measured, 0);
  const recovered = capture.withdrawn.book.steps.at(-2).reply.state;
  const reconciled = capture.withdrawn.book.steps.at(-1).reply.state;
  assert.equal(recovered.exposure.held, 39);
  assert.deepEqual(reconciled.exposure, { held: 0, paid: 0, earned: 0 });
  assert.equal(capture.delivered.plays[1].report.leg.finish.winner, 'tie');
});

for (const [label, change, error] of [
  ['displaced policy pin', c => { c.delivered.permits[0].qualification.entry.pin.digest = '0'.repeat(64); }, /Service consent differs/],
  ['transposed registration consent', c => { c.delivered.permits[0].kind = 'register'; }, /Service consent differs/],
  ['missing unused permit scope', c => { delete c.released.permits[1].scope; }, /Service consent differs/],
  ['direct supplier authorizing a different pool', c => {
    c.delivered.book.direct.terms.region = c.delivered.book.offers[1].rights;
  }, /strictly deep-equal/],
  ['direct quote policy substitution', c => {
    c.delivered.comparator.policyDigest = c.delivered.permits[1].qualification.entry.pin.digest;
    c.delivered.comparator.right = c.delivered.book.offers[1].rights;
    c.delivered.comparator.inventory = c.delivered.book.offers[1].id;
  }, /Direct comparator right differs/],
  ['substituted approval', c => { c.delivered.plays[0].report.service.permit = c.delivered.permits[1].id; }, /strictly deep-equal/],
  ['minted purchase rank', c => { c.delivered.report.standings[1].rank = 2; }, /tournament evidence/],
  ['overbooking', c => { c.delivered.book.awards.push(33); }, /Clearing order/],
  ['bundle charged twice', c => { c.delivered.book.requests[0].bundledIn = 'aa'.repeat(32); }, /strictly deep-equal/],
  ['lost interruption reserve', c => { c.delivered.book.steps[6].reply.state.exposure.held = 0; }, /recovered slot state/],
  ['changed supplier meter attribution', c => { c.delivered.book.steps[7].reply.supplierLog[0].event = 'aa'.repeat(32); }, /Supplier readback/],
  ['fake duplicate settlement denial', c => { delete c.delivered.book.steps.at(-1).reply.denial; }, /Wrong reconcile disposition/],
  ['fake late decision', c => { c.delivered.plays[1].report.leg.responses[0].elapsedMs = 0; }, /tournament evidence/],
  ['paid fallback effect', c => { c.delivered.plays[1].report.leg.effects[0].consent = 'replayed-decision'; }, /tournament evidence/],
  ['missing dispute hold', c => { c.frozen.book.steps.at(-1).reply.state.projectExposure.held = 0; }, /recovered slot state/],
  ['withdrawal without stale-action refusal', c => { c.withdrawn.plays[0].report.leg.handoffs[0].late = 'applied'; }, /tournament evidence/],
  ['false charge after a verified withdrawal', c => {
    c.withdrawn.book.steps.at(-1).reply.state.orders.find(o => o.id === 44).receipt.charged = 39;
  }, /reconcile slot state/],
]) test(`refuses ${label}`, () => {
  const copy = structuredClone(capture);
  change(copy);
  assert.throws(() => replay(copy), error);
});

test('refuses unapproved Wasm before launching a host even if a supplied capture matches the new bytes', async () => {
  const modified = Buffer.from(wasm);
  modified[modified.length - 1] ^= 1;
  const forged = structuredClone(capture);
  const substitutedDigest = createHash('sha256').update(modified).digest('hex');
  for (const part of ['delivered', 'released', 'withdrawn', 'frozen']) forged[part].book.wasmSha256 = substitutedDigest;
  assert.throws(() => verifyQualifiedCapture(forged, { wasm: modified }), /owner-approved qualified market Wasm/);
  await assert.rejects(runQualifiedExercise({ wasm: modified, openHost: () => assert.fail('Unapproved Wasm reached launch') }),
    /owner-approved qualified market Wasm/);
  assert.throws(() => replay({ schema: 'bagle-capacity-fixture/v1' }), /bagle-qualified-slots/);
});

test('a withdrawal cuts off an outstanding service decision, rejects stale effects and leaves no paid leg', { timeout: 3000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const cup = createTournament();
  const ports = pins.map(pin => cup.invite(pin.author));
  const pending = Promise.withResolvers();
  const entries = await Promise.all(ports.map((port, i) => port.register(pins[i], grant => {
    if (i === 0 && grant.service && grant.kind === 'decision' && grant.turn === 2) {
      pending.resolve(grant);
      return new Promise(() => {});
    }
    return grant.id;
  })));
  const report = await cup.play(entries);
  const offer = { marketId: 'revocation-edge', inventory: 10, ask: 39, from: 120, until: 140, expires: 135 };
  const permit = await ports[0].permitService(report.qualifications[0], offer);
  const booking = { marketId: offer.marketId, inventory: 10, order: 44, at: 120, expires: 133, price: 39 };
  const playing = cup.playService(permit, booking);
  const grant = await Promise.race([pending.promise, playing.then(() => assert.fail('Service finished before withdrawing'))]);
  assert.equal(grant.service.permit, permit.id);
  ports[0].revoke();
  const play = await playing;
  assert.deepEqual(play.leg.effects.filter(e => e.seatId === 'L').slice(0, 2).map(e => [e.generation, e.choice]), [[1, 'push'], [2, 'hold']]);
  assert.equal(play.leg.handoffs[0].late, 'revoked');
  const measured = verifyServicePlay(permit, play);
  assert.equal(measured.status, 'revoked');
  assert.equal(measured.measured, 0);
  await assert.rejects(cup.playService(permit, booking), /eligible/);
});
