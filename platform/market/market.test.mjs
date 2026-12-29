import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { verifyCapacityCapture } from './index.mjs';

const { BAGLE_MARKET_NATIVE_CAPTURE, BAGLE_MARKET_WASM_CAPTURE, BAGLE_MARKET_TEST_WASM } = process.env;
assert(BAGLE_MARKET_NATIVE_CAPTURE && BAGLE_MARKET_WASM_CAPTURE && BAGLE_MARKET_TEST_WASM,
  'Generate both Soroban host captures and supply the exact Wasm file (see README)');
const native = JSON.parse(readFileSync(BAGLE_MARKET_NATIVE_CAPTURE, 'utf8'));
const wasmCapture = JSON.parse(readFileSync(BAGLE_MARKET_WASM_CAPTURE, 'utf8'));
const wasm = readFileSync(BAGLE_MARKET_TEST_WASM);

for (const [tier, capture, options] of [['native', native, {}], ['wasm', wasmCapture, { wasm }]]) {
  test(`independently replays the public ${tier} Soroban capture`, () => {
    assert.deepEqual(verifyCapacityCapture(capture, options), {
      tier: `controlled-local-${tier}`, awards: [44, 22], measured: 3, released: 7, creatorCost: 117,
      supplierEarnings: 117, directCost: 150, unfilled: 1, directNoMoreExpensive: false, marketOutcome: 'held-for-owner'
    });
  });
}

test('refuses an executable substitution, native-as-Wasm, and a Wasm file without bytes for inspection', () => {
  const different = Buffer.from(wasm);
  different[different.length - 1] ^= 1;
  assert.throws(() => verifyCapacityCapture(wasmCapture, { wasm: different }), /digest differs/);
  assert.throws(() => verifyCapacityCapture(native, { wasm }), /not Wasm/);
  assert.throws(() => verifyCapacityCapture(wasmCapture), /requires the exact executable/);
});

test('refuses scope or journal substitution and impossible ledger or service fields', () => {
  for (const [capture, options] of [[native, {}], [wasmCapture, { wasm }]]) {
    for (const [mutate, reason] of [
      [x => { x.scope = 'aa'.repeat(32); }, /project scope differs/],
      [x => { x.journal = x.contract; }, /project journal differs/],
      [x => { x.ledgers.dispatch = x.policy.endsLedger; }, /expired ledger authority/],
      [x => { x.ledgers.clear = x.ledgers.bid - 1; }, /ledger chronology/],
      [x => { x.policy.service.rate = x.direct.terms.rate = 2 ** 32; }, /Service rate outside u32/],
      [x => { x.direct.units = 2 ** 32; }, /Direct capacity outside u32/],
      [x => { x.requests[0].units = 2 ** 32; }, /Request capacity outside u32/],
      [x => { x.offers[0].units = 2 ** 32; }, /Inventory capacity outside u32/],
      [x => { x.meterReports[0].log[0].units = x.supplierLog[0].units = 2 ** 32; }, /Sample quantity outside u32/],
      [x => { x.states.interrupted.orders[0].claim.market = x.journal; }, /interrupted state/],
      [x => { x.requests[0].intent = 'a1'.repeat(32); }, /interrupted state/],
      [x => { x.states.recovered.projectExposure.held -= 246; }, /recovered state/]
    ]) {
      const evidence = structuredClone(capture);
      mutate(evidence);
      assert.throws(() => verifyCapacityCapture(evidence, options), reason);
    }
  }
});

test('refuses altered identity, quotation, overbooking, and unmatched direct terms', () => {
  for (const [mutate, reason] of [
    [x => { x.observations[2].source = x.observations[1].source; }, /overlap/],
    [x => { x.observations[0].at -= 20; }, /Out-of-window/],
    [x => { x.observations[2].value *= 2; }, /deviation/],
    [x => { x.actors.sellers[1].origin = x.actors.sellers[0].origin; }, /Relabeled/],
    [x => { x.states.bids.inventories[1].rights = x.states.bids.inventories[0].rights; }, /Quota relabeled/],
    [x => { x.requests[1].bundledIn = '95'.repeat(32); }, /Bundled compute/],
    [x => { x.states.bids.orders[1].quote.units = 6; }, /quoted state/],
    [x => { x.awards.push(33); }, /Clearing order/],
    [x => { x.direct.terms.rate += 1; }, /Direct service not matched/]
  ]) {
    const evidence = structuredClone(wasmCapture);
    mutate(evidence);
    assert.throws(() => verifyCapacityCapture(evidence, { wasm }), reason);
  }
});

test('refuses missing, transposed and unverified delivery or fabricated release', () => {
  for (const [mutate, reason] of [
    [x => { x.meterReports.shift(); }, /Missing independent/],
    [x => { x.meterReports[0].log[0].units += 1; }, /supplier disagree/],
    [x => { x.meterReports[1].confirmation = x.meterReports[0].confirmation; }, /Duplicate confirmation/],
    [x => { x.meterReports[0].log[0].model = x.supplierLog[0].model = 'aa'.repeat(32); }, /Substituted model/],
    [x => { x.meterReports[0].log[0].at = x.supplierLog[0].at = 119; }, /outside confirmed interval/],
    [x => { x.meterReports[0].log[0].units = x.supplierLog[0].units = 5; }, /Throughput exceeded/],
    [x => { x.states.recovered.exposure.held -= 246; }, /recovered state/],
    [x => { x.states.final.orders[0].receipt.returned += 1; }, /reconciled state/],
    [x => { x.states.final.orders[0].receipt.directCost += 1; }, /reconciled state/]
  ]) {
    const evidence = structuredClone(wasmCapture);
    mutate(evidence);
    assert.throws(() => verifyCapacityCapture(evidence, { wasm }), reason);
  }
});
