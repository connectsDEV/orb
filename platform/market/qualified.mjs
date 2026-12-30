import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createTournament, pins, rules, verifyServicePlay, verifyStandings } from '@bagle/tournament';
import { assertQualifiedWasm, verifySlotBook } from './index.mjs';

const from = 120, until = 140, expires = 135;
const times = { bid: 108, clear: 110, dispatch: from, interrupt: 124, reconcile: 141 };
const ledgers = { bid: 108, clear: 110, dispatch: from };
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
// Both suppliers bid into one fixture pool. The contract's region key names
// that pool by its direct comparator right, not by geographic location.
const rightFor = permit => hash(['qualified reservation right', permit]);
const pool = right => ({ model: hash(['Beacon qualified leg', rules, 'L', 'free-hold', from, until]), region: right });
const oracleValues = [9800, 10100, 10000];
const requestInputs = [[44, 46], [33, 45], [22, 45]];
const accepted = grant => grant.id;
const order = (state, id) => state.orders.find(row => row.id === id);

function offerFor(marketId, index) {
  return { marketId, inventory: 10 + 10 * index, ask: 39 + 2 * index, from, until, expires };
}

function reserveInput({ marketId, permits }) {
  const offers = permits.map(permit => ({ id: permit.offer.inventory, ask: permit.offer.ask,
    expires: permit.offer.expires, rights: rightFor(permit) }));
  const terms = pool(offers[0].rights);
  const direct = { price: offers[0].ask, expires };
  const benchmark = { ...direct, right: offers[0].rights };
  const requests = requestInputs.map(([id, max], buyer) => {
    const bid = { id, buyer, max, expires: 133, bundledIn: null };
    return { ...bid, intent: hash(['qualified buyer intent', marketId, terms, bid, benchmark]) };
  });
  return { op: 'reserve', terms, offers, requests, direct,
    observations: oracleValues.map(value => ({ value, at: 102 })) };
}

function comparisonFor(evidence, input, direct) {
  const [offer] = input.offers;
  assert.equal(direct.terms.region, offer.rights, 'Direct supplier did not authorize this right');
  return { quoteId: direct.id, inventory: offer.id, right: direct.terms.region,
    policyDigest: evidence.permits[0].qualification.entry.pin.digest };
}

function denialInputs(input) {
  return [
    ['Oracle', { ...input, observations: input.observations.slice(0, 2) }],
    ['Oracle', { ...input, observations: input.observations.map((o, i) => i ? o : { ...o, at: 100 }) }],
    ['Oracle', { ...input, observations: input.observations.map((o, i) => i ? o : { ...o, value: 7000 }) }],
    ['Limit', { ...input, requests: input.requests.map((r, i) => i ? r : { ...r, max: 38 }) }],
    ['Bundle', { ...input, requests: input.requests.map((r, i) => i ? r : { ...r, bundledIn: input.offers[0].rights }) }],
  ];
}

async function competition(consent) {
  const cup = createTournament();
  const ports = pins.map(pin => cup.invite(pin.author));
  const entries = await Promise.all(ports.map((port, i) => port.register(pins[i], consent[i] ?? accepted)));
  const report = await cup.play(entries);
  verifyStandings(report);
  const marketId = randomUUID();
  const offers = ports.map((_, i) => offerFor(marketId, i));
  const records = report.qualifications;
  await assert.rejects(ports[0].permitService(entries[0], offers[0]), /eligible/);
  await assert.rejects(ports[0].permitService({ ...records[0], entry: entries[1] }, offers[0]), /eligible/);
  await assert.rejects(ports[0].permitService(records[0], { ...offers[0], payToRank: true }), /service offer/);
  const permits = await Promise.all(ports.map((port, i) => port.permitService(records[i], offers[i])));
  return { cup, ports, entries, evidence: { marketId, report, permits } };
}

function reservation(evidence, state, id, at) {
  const o = order(state, id);
  assert(o?.status === 'Dispatched' && o.dispatched === at, 'No matching dispatched allocation');
  const { allocation } = o;
  return { marketId: evidence.marketId, inventory: allocation.inventory, order: id,
    at, price: allocation.price, expires: allocation.expires };
}

function selected(evidence, allocation) {
  return evidence.permits.find(permit => permit.offer.inventory === allocation.inventory);
}

function sample(service, event, permit) {
  return { event: hash([service.marketId, service.order, event]), ...pool(rightFor(permit)), at: service.at + 1, units: 1 };
}

function expectedSettlement(id, permit, report, at, metric = verifyServicePlay(permit, report)) {
  assert(report.service.order === id, 'Service order substituted');
  assert(['completed', 'timeout', 'revoked'].includes(metric.status), 'Disputed or uncertain service must stay reserved');
  if (metric.status === 'revoked') assert(report.leg.handoffs.length === 1, 'Withdrawal without verified fallback');
  const log = metric.measured ? [sample(report.service, report.leg.effects.findLast(e => e.seatId === 'L').submissionId, permit)] : [];
  return { op: 'reconcile', id, confirmation: hash(['restricted service meter', permit.id, report]),
    outcome: metric.measured ? 'Delivered' : 'Unavailable', log, at };
}

async function withHost(openHost, task) {
  const host = await openHost();
  try { return await task(host.request); }
  finally { await host.close(); }
}

async function withBook(openHost, evidence, transact) {
  const input = reserveInput(evidence);
  return withHost(openHost, async request => {
    const { host, awards, bids, state, denial } = await request(input);
    assert(!denial && host, `Qualified bidding refused: ${denial}`);
    const book = { ...host, schema: 'bagle-qualified-book/v1', times, ledgers, states: { bids, reserved: state }, awards, steps: [] };
    async function step(command) {
      const { host: recovered, ...reply } = await request(command);
      if (command.op === 'state') assert.deepEqual(recovered, host, 'Recovered a different slot book');
      book.steps.push({ command, reply });
      return reply;
    }
    return { ...evidence, book, comparator: comparisonFor(evidence, input, host.direct), plays: await transact(step, state) };
  });
}

const op = (op, id, at) => ({ op, id, at });

async function exerciseStop(openHost, reason) {
  const entrants = await competition([grant => {
    if (grant.service && grant.kind === 'decision' && grant.turn === 2) {
      if (reason === 'revoked') entrants.ports[0].revoke();
      else entrants.cup.dispute(entrants.entries[0]);
      return new Promise(() => {});
    }
    return grant.id;
  }]);
  return withBook(openHost, entrants.evidence, async (step, state) => {
    const permit = selected(entrants.evidence, order(state, 44).allocation);
    await step(op('cancel', 22, 111));
    entrants.cup.checkService(permit);
    const dispatched = await step(op('dispatch', 44, from));
    const booking = reservation(entrants.evidence, dispatched.state, 44, from);
    const report = await entrants.cup.playService(permit, booking);
    assert.throws(() => entrants.cup.checkService(permit), /eligible/);
    await step(op('interrupt', 44, 124));
    const recovered = await step({ op: 'state' });
    assert.equal(order(recovered.state, 44).status, 'Unknown');
    const metric = verifyServicePlay(permit, report);
    assert.equal(metric.status, reason);
    if (reason === 'revoked') await step(expectedSettlement(44, permit, report, 125, metric));
    return [{ id: 44, report }];
  });
}

/** Exercise trusted local fixture principals only. openHost creates a fresh Wasm host session. */
export async function runQualifiedExercise({ openHost, wasm }) {
  assertQualifiedWasm(wasm);
  const live = await competition([accepted, grant => grant.service && grant.kind === 'decision' ? new Promise(() => {}) : grant.id]);
  const delivered = await withBook(openHost, live.evidence, async step => {
    for (const id of [44, 22]) {
      const allocation = order((await step({ op: 'state' })).state, id).allocation;
      live.cup.checkService(selected(live.evidence, allocation));
      await step(op('dispatch', id, from));
    }
    const { state } = await step({ op: 'state' });
    const plays = [];
    for (const id of [44, 22]) {
      const booking = reservation(live.evidence, state, id, from);
      const permit = selected(live.evidence, booking);
      await assert.rejects(live.cup.playService({ ...permit, id: 'substituted' }, booking), /eligible/);
      await assert.rejects(live.cup.playService(permit, { ...booking, at: booking.expires }), /reservation/);
      const report = await live.cup.playService(permit, booking);
      await assert.rejects(live.cup.playService(permit, booking), /reservation/);
      plays.push({ id, report });
    }
    await step(op('interrupt', 44, 124));
    await step({ op: 'state' }); // recover from host state without resubmitting either dispatch
    const [completed, missed] = plays;
    const supplier = completed.report.leg.applied.findLast(([, holder]) => holder === `${pins[0].author}:1`);
    assert(supplier && completed.report.leg.handback?.reason === 'completed', 'No completed supplier observation');
    await step({ ...op('report', 44, 125), log: [sample(completed.report.service, supplier[0], live.evidence.permits[0])] });
    const meter = expectedSettlement(44, live.evidence.permits[0], completed.report, 126);
    await step(meter);
    await step(op('expire', 22, 140));
    const unavailable = expectedSettlement(22, live.evidence.permits[1], missed.report, 141);
    await step(unavailable);
    await step(unavailable);
    live.ports[0].revoke();
    assert.throws(() => live.cup.checkService(live.evidence.permits[0]), /eligible/);
    return plays;
  });

  const unused = await competition([]);
  const released = await withBook(openHost, unused.evidence, async step => {
    await step(op('cancel', 44, 111));
    await step(op('dispatch', 22, 133));
    await step(op('expire', 22, 133));
    return [];
  });

  const withdrawn = await exerciseStop(openHost, 'revoked');
  const frozen = await exerciseStop(openHost, 'disputed');

  const denials = [];
  for (const [expected, command] of denialInputs(reserveInput(delivered))) {
    const denial = await withHost(openHost, async request => (await request(command)).denial);
    assert.equal(denial, expected);
    denials.push({ command, denial });
  }
  const evidence = { schema: 'bagle-qualified-slots/v1', delivered, released, withdrawn, frozen, denials };
  return { evidence, summary: verifyQualifiedCapture(evidence, { wasm }) };
}

function checkBook(scenario, wasm) {
  const { report, permits, book, marketId } = scenario;
  verifyStandings(report);
  assert.equal(typeof marketId, 'string');
  assert.equal(report.qualifications.length, 2, 'Two actual qualified entries are required');
  assert.equal(permits.length, 2);
  assert.notEqual(permits[0].id, permits[1].id);
  for (const [i, permit] of permits.entries()) {
    assert(typeof permit.id === 'string' && permit.id.length);
    assert.deepEqual(permit, { kind: 'service', id: permit.id, qualification: report.qualifications[i], rules,
      scope: 'one local Beacon seat for one leg; no spend', offer: { ...offerFor(marketId, i), role: 'L',
        opponent: 'free-hold', responseMs: rules.decisionMs, decisionCap: rules.turnsPerLeg } }, 'Service consent differs');
  }
  const input = reserveInput(scenario);
  assert.deepEqual(book.policy.service, { ...input.terms, from, until, rate: 1 });
  assert.deepEqual(book.times, times);
  assert.deepEqual(book.ledgers, ledgers);
  assert.deepEqual(book.offers, input.offers.map(o => ({ ...o, units: 1 })));
  assert.deepEqual(book.states.bids.inventories.map(inv => inv.rights), input.offers.map(o => o.rights));
  assert.deepEqual(book.requests, input.requests.map(r => ({ ...r, units: 1 })));
  assert.deepEqual(book.direct, { ...input.direct, units: 1, terms: book.policy.service, id: 1, provider: book.actors.direct.address });
  assert.deepEqual(scenario.comparator, comparisonFor(scenario, input, book.direct), 'Direct comparator right differs');
  assert.deepEqual(book.observations.map(({ source, ...o }) => o), input.observations);
  return verifySlotBook(book, wasm);
}

function checkPlays(scenario, ids) {
  assert.deepEqual(scenario.plays.map(play => play.id), ids);
  const roomIds = new Set(scenario.report.legs.map(leg => leg.roomId));
  return scenario.plays.map(({ id, report }) => {
    assert(!roomIds.has(report.leg.roomId), 'Repeated competition or service room');
    roomIds.add(report.leg.roomId);
    const dispatched = scenario.book.steps.find(({ command }) => command.op === 'dispatch' && command.id === id);
    assert(dispatched, 'Service has no contract dispatch');
    const booking = reservation(scenario, dispatched.reply.state, id, dispatched.command.at);
    const permit = selected(scenario, booking);
    assert.deepEqual(report.service, { ...booking, permit: permit.id });
    return { metric: verifyServicePlay(permit, report), permit, report };
  });
}

/** Check JSON, separately remeasure gameplay and reconcile all units with the exact Wasm capture. */
export function verifyQualifiedCapture(capture, { wasm } = {}) {
  assert.equal(capture.schema, 'bagle-qualified-slots/v1');
  const { delivered, released, withdrawn, frozen } = capture;
  const scenarios = [delivered, released, withdrawn, frozen];
  assert.equal(new Set(scenarios.map(s => s.marketId)).size, scenarios.length);
  assert.equal(new Set(scenarios.map(s => s.report.tournamentId)).size, scenarios.length);
  const [paid, unused, revoked, dispute] = scenarios.map(scenario => checkBook(scenario, wasm));
  const [onTime, missed] = checkPlays(delivered, [44, 22]);
  checkPlays(released, []);
  const [withdrawal] = checkPlays(withdrawn, [44]);
  const [contested] = checkPlays(frozen, [44]);
  assert.equal(onTime.metric.status, 'completed');
  assert.equal(missed.metric.status, 'timeout');
  assert.equal(withdrawal.metric.status, 'revoked');
  assert.equal(contested.metric.status, 'disputed');
  const meter = expectedSettlement(44, onTime.permit, onTime.report, 126, onTime.metric);
  const unavailable = expectedSettlement(22, missed.permit, missed.report, 141, missed.metric);
  assert.deepEqual(delivered.book.steps.map(step => step.command), [
    { op: 'state' }, op('dispatch', 44, 120), { op: 'state' }, op('dispatch', 22, 120), { op: 'state' },
    op('interrupt', 44, 124), { op: 'state' }, { ...op('report', 44, 125), log: meter.log }, meter,
    op('expire', 22, 140), unavailable, unavailable,
  ]);
  assert.deepEqual(released.book.steps.map(step => step.command), [op('cancel', 44, 111), op('dispatch', 22, 133), op('expire', 22, 133)]);
  const stop = [op('cancel', 22, 111), op('dispatch', 44, 120), op('interrupt', 44, 124), { op: 'state' }];
  const withdrawalReceipt = expectedSettlement(44, withdrawal.permit, withdrawal.report, 125, withdrawal.metric);
  assert.deepEqual(withdrawn.book.steps.map(step => step.command), [...stop, withdrawalReceipt]);
  assert.deepEqual(frozen.book.steps.map(step => step.command), stop);
  assert.deepEqual(capture.denials, denialInputs(reserveInput(delivered)).map(([denial, command]) => ({ command, denial })));

  const { receipt: charged, allocation } = order(paid, 44);
  const returned = order(paid, 22).receipt;
  const withdrawnReceipt = order(revoked, 44).receipt;
  assert.equal(order(paid, 33).status, 'Unfilled');
  assert.deepEqual(delivered.comparator, {
    quoteId: allocation.direct, inventory: allocation.inventory, right: paid.inventories.find(i => i.id === allocation.inventory).rights,
    policyDigest: onTime.permit.qualification.entry.pin.digest,
  }, 'Direct comparison must be for the delivered qualified policy');
  assert.equal(charged.charged, charged.directCost, 'Direct comparison must be price-matched');
  assert.equal(returned.charged, 0);
  assert.equal(withdrawnReceipt.charged, 0);
  assert.equal(revoked.exposure.held, 0);
  assert.equal(unused.exposure.held, 0);
  assert.equal(dispute.exposure.held, order(dispute, 44).allocation.price);
  return { tier: 'controlled-local-wasm', unit: 'nonredeemable', measured: charged.measured,
    availability: { completed: charged.measured, committed: delivered.book.awards.length },
    responses: [onTime.metric, missed.metric, contested.metric, withdrawal.metric], creatorCost: paid.exposure.paid,
    supplierEarnings: paid.exposure.earned, directCost: charged.directCost, directSupplierEarnings: charged.directCost,
    returnedAfterMiss: returned.returned, returnedAfterWithdrawal: withdrawnReceipt.returned,
    returnedUnused: order(unused, 44).receipt.returned + order(unused, 22).receipt.returned,
    frozenForDispute: dispute.exposure.held, marketOutcome: 'held-for-owner' };
}
