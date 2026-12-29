import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

const scale = 10_000n;
const network = Buffer.from('Bagle capacity local fixture v01').toString('hex');
const scope = '15'.repeat(32);
const journal = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4';
const maxU64 = (1n << 64n) - 1n;

function integer(value, min = 1) {
  assert(Number.isSafeInteger(value) && value >= min, 'Expected a bounded integer');
  return value;
}

function u32(value, name, min = 1) {
  assert(Number.isInteger(value) && value >= min && value <= 0xffff_ffff, `${name} outside u32 range`);
  return value;
}

function unique(values, reason) {
  assert.equal(new Set(values).size, values.length, reason);
}

function hex32(value) {
  assert(typeof value === 'string' && /^[a-f0-9]{64}$/.test(value), 'Expected a 32-byte reference');
  return value;
}

function address(value) {
  assert(typeof value === 'string' && /^C[A-Z2-7]{55}$/.test(value), 'Expected a local contract address');
  return value;
}

const zero = () => ({ held: 0, paid: 0, earned: 0 });

function reference(observations, policy, at) {
  const prices = observations.map(o => {
    assert(o.at <= at && at - o.at <= policy.maxAge, 'Out-of-window oracle observation');
    return BigInt(integer(o.value));
  }).sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
  const median = prices[1];
  assert((median - prices[0]) * scale <= median * BigInt(policy.toleranceBps) &&
    (prices[2] - median) * scale <= median * BigInt(policy.toleranceBps), 'Oracle deviation');
  return median;
}

function convertedOffers(offers, median, at) {
  return offers.filter(o => at < o.expires).map(o => ({
    ...o, price: integer(Number((BigInt(o.ask) * median + scale - 1n) / scale))
  })).sort((a, b) => a.price - b.price || a.id - b.id);
}

function matchedQuote(p, market, request, supply, median) {
  const budget = Math.min(p.actors.buyers[request.buyer].cap - market.buyers[request.buyer].held,
    p.policy.cap - market.exposure.held, p.policy.projectCap - market.projectExposure.held);
  for (const offer of supply) {
    if (offer.price > request.max) break;
    const units = Math.min(request.units, market.inventories.find(i => i.id === offer.id).available,
      Number(BigInt(budget) / BigInt(offer.price)));
    if (units > 0) return { inventory: offer.id, units, price: offer.price, median: Number(median), direct: p.direct.id,
      expires: Math.min(request.expires, offer.expires, p.direct.expires) };
  }
  return null;
}

function confirmState(actual, replayed, stage) {
  assert.deepEqual(actual, replayed, `Replay differs from the recorded ${stage} state`);
}

function terms(input) {
  const { policy: p, actors, direct, observations, requests, offers, times: t, ledgers } = input;
  const s = p.service;
  hex32(s.model);
  hex32(s.region);
  for (const x of [p.opens, p.closes, s.from, s.until, p.cap, p.projectCap, p.maxAge, ...Object.values(t)]) integer(x);
  assert(p.cap <= p.projectCap, 'Market cap exceeds project authority');
  u32(s.rate, 'Service rate');
  assert(u32(p.toleranceBps, 'Tolerance', 0) <= Number(scale), 'Invalid tolerance');
  const endsLedger = u32(p.endsLedger, 'Ledger expiry');
  const bidLedger = u32(ledgers.bid, 'Bid ledger');
  const clearLedger = u32(ledgers.clear, 'Clear ledger');
  const dispatchLedger = u32(ledgers.dispatch, 'Dispatch ledger');
  assert(bidLedger <= clearLedger && clearLedger <= dispatchLedger && dispatchLedger < endsLedger,
    'Invalid ledger chronology or expired ledger authority');
  assert(p.opens <= t.bid && t.bid < p.closes && p.closes <= t.clear && t.clear < s.from && s.from <= t.dispatch &&
    t.dispatch < t.interrupt && t.interrupt < s.until && s.until <= t.reconcile, 'Invalid service chronology');
  assert.equal(observations.length, 3, 'Three independent observations required');
  const parties = [...actors.buyers, ...actors.sellers, actors.direct];
  unique([input.contract, input.journal, p.owner, p.operator, p.meter, ...parties.map(a => a.address), ...observations.map(o => o.source)].map(address),
    'Contract roles or oracle sources overlap');
  unique(parties.map(a => hex32(a.origin)), 'Relabeled participant');
  for (const o of observations) integer(o.at, 0);
  for (const [group, role] of [[actors.buyers, 'Buyer'], [actors.sellers, 'Seller'], [[actors.direct], 'Direct']]) {
    for (const a of group) {
      assert.equal(a.role, role);
      integer(a.cap, role === 'Buyer' ? 1 : 0);
      if (role !== 'Buyer') assert.equal(a.cap, 0);
    }
  }
  assert.deepEqual(direct.terms, s, 'Direct service not matched');
  assert.equal(direct.provider, actors.direct.address, 'Direct supplier substituted');
  integer(direct.id);
  integer(direct.price);
  u32(direct.units, 'Direct capacity');
  assert(BigInt(direct.price) * BigInt(direct.units) <= maxU64, 'Direct liability exceeds u64 range');
  assert(integer(direct.expires) > s.from && direct.expires <= s.until, 'Invalid direct terms');
  assert(offers.length >= 2 && offers.length <= 12 && offers.length === actors.sellers.length, 'Missing independent supply');
  unique(offers.map(o => integer(o.id)), 'Relabeled inventory');
  for (const o of offers) {
    u32(o.units, 'Inventory capacity');
    integer(o.ask);
    assert(integer(o.expires) > s.from && o.expires <= s.until, 'Invalid listing expiry');
  }
  assert(requests.length > 0 && requests.length <= 12, 'Invalid batch length');
  unique(requests.map(r => integer(r.id)), 'Duplicate request');
  unique(requests.map(r => hex32(r.intent)), 'Duplicate obligation');
  for (const r of requests) {
    assert(integer(r.buyer, 0) < actors.buyers.length, 'Unknown buyer');
    assert.equal(r.bundledIn, null, 'Bundled compute cannot be bought');
    assert(u32(r.units, 'Request capacity') <= Math.min(s.until - s.from, 32) * s.rate, 'Invalid requested capacity');
    assert.equal(r.units, direct.units, 'Direct usage ceiling not matched');
    integer(r.max);
    assert(integer(r.expires) > s.from && r.expires <= s.until, 'Invalid bid expiry');
  }
}

function opening(input) {
  const { actors, states, times, offers, requests, observations, policy } = input;
  assert.equal(states.bids.inventories.length, offers.length, 'Missing inventory state');
  const rights = states.bids.inventories.map(i => hex32(i.rights));
  unique(rights, 'Quota relabeled across sellers');
  const book = { inventories: offers.map((o, i) => ({ id: o.id, seller: actors.sellers[i].address, rights: rights[i],
    units: o.units, available: o.units, held: 0, used: 0 })), exposure: zero(), projectExposure: zero(), buyers: actors.buyers.map(zero),
    sellers: actors.sellers.map(zero), orders: [] };
  const median = reference(observations, policy, times.bid);
  const supply = convertedOffers(offers, median, times.bid);
  book.orders = requests.map(r => {
    const quote = matchedQuote(input, book, r, supply, median);
    assert(quote, 'Accepted order had no guarded quote');
    return { id: r.id, status: 'Pending', quote, allocation: null, dispatched: null, claim: null, interrupted: null, receipt: null };
  });
  confirmState(states.bids, book, 'quoted');
  return book;
}

function allocation(input, book) {
  const { observations, offers, policy, times, awards, requests, states } = input;
  const median = reference(observations, policy, times.clear);
  const supply = convertedOffers(offers, median, times.clear);
  const wins = [];
  for (const r of requests.toSorted((a, b) => b.max - a.max || a.id - b.id)) {
    const o = book.orders.find(o => o.id === r.id);
    const q = matchedQuote(input, book, r, supply, median);
    if (q === null) { o.status = 'Unfilled'; continue; }
    const inv = book.inventories.find(i => i.id === q.inventory);
    inv.available -= q.units;
    inv.held += q.units;
    const liability = q.units * q.price;
    book.buyers[r.buyer].held += liability;
    book.exposure.held += liability;
    book.projectExposure.held += liability;
    o.allocation = q;
    o.status = 'Reserved';
    wins.push(r.id);
  }
  assert.deepEqual(awards, wins, 'Clearing order differs');
  assert(wins.length === 2 && wins.length < requests.length, 'Missing competing allocation');
  confirmState(states.reserved, book, 'allocated');
  return wins.map(id => book.orders.find(o => o.id === id));
}

function delivery(input, book, [partial, unavailable]) {
  const { states, times, policy, meterReports, supplierLog, requests, direct } = input;
  const { service } = policy;
  for (const order of [partial, unavailable]) {
    assert(times.dispatch < order.allocation.expires, 'Dispatch used an expired allocation');
    order.dispatched = times.dispatch;
    order.claim = { intent: requests.find(request => request.id === order.id).intent, market: input.contract, order: order.id };
    order.status = 'Dispatched';
  }
  partial.status = 'Unknown';
  partial.interrupted = times.interrupt;
  confirmState(states.interrupted, book, 'interrupted');
  unavailable.status = 'Unknown';
  unavailable.interrupted = service.until;
  confirmState(states.recovered, book, 'recovered');

  assert.equal(meterReports.length, 2, 'Missing independent meter report');
  unique(meterReports.map(m => hex32(m.confirmation)), 'Duplicate confirmation');
  unique(meterReports.flatMap(m => m.log.map(row => hex32(row.event))), 'Reused service observation');
  for (const [order, outcome, reported] of [[partial, 'Interrupted', supplierLog], [unavailable, 'Unavailable', []]]) {
    const attestation = meterReports.find(m => m.id === order.id);
    assert(attestation && attestation.outcome === outcome, 'Meter disposition does not match the order');
    assert.deepEqual(attestation.log, reported, 'Independent meter and supplier disagree');
    assert(reported.length <= 32, 'Service log too large');
    let measured = 0;
    let last = order.dispatched - 1;
    for (const row of attestation.log) {
      assert.equal(row.model, service.model, 'Substituted model');
      assert.equal(row.region, service.region, 'Substituted region');
      assert(integer(row.at) > last && row.at < order.interrupted, 'Service outside confirmed interval');
      assert(u32(row.units, 'Sample quantity') <= service.rate, 'Throughput exceeded');
      measured += row.units;
      last = row.at;
    }
    const q = order.allocation;
    assert(outcome === 'Interrupted' ? 0 < measured && measured < q.units : measured === 0, 'Invalid measured quantity');
    const released = q.units - measured;
    const charged = measured * q.price;
    const returned = released * q.price;
    const buyer = book.buyers[requests.find(r => r.id === order.id).buyer];
    const sellerIndex = book.inventories.findIndex(i => i.id === q.inventory);
    const inv = book.inventories[sellerIndex];
    inv.held -= q.units;
    inv.used += measured;
    inv.available += released;
    buyer.held -= charged + returned;
    buyer.paid += charged;
    book.sellers[sellerIndex].earned += charged;
    for (const exposure of [book.exposure, book.projectExposure]) {
      exposure.held -= charged + returned;
      exposure.paid += charged;
      exposure.earned += charged;
    }
    order.status = 'Settled';
    order.receipt = { confirmation: attestation.confirmation, outcome, measured, released, charged, returned,
      directCost: integer(measured * direct.price, 0), at: times.reconcile };
  }
  confirmState(states.final, book, 'reconciled');
}

/** Independently replay the controlled capture; the caller is responsible for capture provenance. */
export function verifyCapacityCapture(capture, { wasm } = {}) {
  assert.equal(capture.schema, 'bagle-capacity-fixture/v1');
  assert.equal(capture.protocol, 30);
  assert.equal(capture.network, network, 'Not the fictional local market network');
  assert.equal(hex32(capture.scope), scope, 'Capture project scope differs');
  assert.equal(capture.journal, journal, 'Capture project journal differs');
  if (wasm === undefined) {
    assert.equal(capture.mode, 'native', 'Wasm capture requires the exact executable');
    assert.equal(capture.wasmSha256, null, 'Native capture cannot claim Wasm');
  } else {
    assert.equal(capture.mode, 'wasm', 'Native capture is not Wasm evidence');
    assert.deepEqual([...wasm.subarray(0, 8)], [0, 97, 115, 109, 1, 0, 0, 0], 'Not a Wasm module');
    assert.equal(hex32(capture.wasmSha256), createHash('sha256').update(wasm).digest('hex'), 'Executable digest differs');
  }
  terms(capture);
  const book = opening(capture);
  const winners = allocation(capture, book);
  delivery(capture, book, winners);
  const settled = winners.map(w => w.receipt);
  const measured = settled.reduce((sum, r) => sum + r.measured, 0);
  const directCost = settled.reduce((sum, r) => sum + r.directCost, 0);
  return { tier: `controlled-local-${capture.mode}`, awards: winners.map(w => w.id), measured,
    released: settled.reduce((sum, r) => sum + r.released, 0), creatorCost: book.exposure.paid,
    supplierEarnings: book.exposure.earned, directCost, unfilled: book.orders.filter(o => o.status === 'Unfilled').length,
    directNoMoreExpensive: directCost <= book.exposure.paid, marketOutcome: 'held-for-owner' };
}
