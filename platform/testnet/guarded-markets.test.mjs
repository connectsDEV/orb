import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { audit, marketIntents, marketOperation, observe, prepare } from './guarded-markets.mjs';
import { expectedSourcePins, sha256, testnet } from './prepare-market.mjs';
import { predictContract } from './stellar.mjs';

const { Address, StrKey, xdr } = createRequire(new URL('../../tools/stellar/package.json', import.meta.url))('@stellar/stellar-sdk');
const hex = n => n.toString(16).padStart(64, '0');
const actor = n => StrKey.encodeEd25519PublicKey(Buffer.alloc(32, n));
const wasm = Buffer.from('0061736d01000000', 'hex');
function fixture() {
  const names = ['owner', 'marketOperator', 'meter', 'oracle1', 'oracle2', 'oracle3', 'seller1', 'seller2', 'direct', 'buyer1', 'buyer2'];
  const roles = Object.fromEntries(names.map((name, i) => [name, actor(i + 1)]));
  const targets = Object.fromEntries(['journal', 'compute', 'qualified'].map((lane, i) => {
    const salt = hex(100 + i);
    return [lane, { salt, contract: predictContract(roles.owner, salt) }];
  }));
  const policy = (base, from, until) => ({ service: { model: hex(base), region: hex(base + 1), from, until, rate: '1' },
    opens: base === 10 ? '110' : '240', closes: base === 10 ? '150' : '280', max_age: '90', tolerance_bps: '200', market_cap: '900', ends_ledger: '999' });
  const policies = { journal: policy(10, '300', '350'), compute: policy(10, '300', '350'), qualified: policy(20, '300', '350') };
  const market = (base, units, until, priceAt, staleAt) => ({
    offers: [0, 1].map(i => ({ id: String(i + 1), seller: roles[`seller${i + 1}`], origin: hex(40 + i), rights: hex(base + i),
      units, ask: String(20 + i), expires: until })),
    direct: { id: '1', provider: roles.direct, origin: hex(42), units, price: '20', expires: until },
    stalePrice: { value: '10000', at: staleAt }, prices: [{ value: '9900', at: priceAt }, { value: '10000', at: priceAt }, { value: '10100', at: priceAt }],
  });
  const order = (i, base, units) => ({
    id: String(5 + i), buyer: roles[`buyer${i + 1}`], origin: hex(45 + i), cap: '200', units,
    maxPrice: '40', expires: '350', intent: hex(base),
  });
  const guardedMarkets = { stage: 'admission', scope: hex(1), targets, policies, projectCap: '900',
    computeInstruments: ['seller-counter', 'separate-meter'], qualification: { rulesSha256: hex(155) },
    auctions: { compute: { ...market(60, '3', '350', '120', '20'), orders: [order(0, 70, '3')] },
      qualified: { ...market(80, '1', '350', '242', '140'), wrongWorkId: '87',
        orders: [order(0, 90, '1'), order(1, 95, '1')] } } };
  const review = { exercise: 'guarded-markets', operator: 'Shipyard', network: testnet, protocol: 30, rpc: 'https://soroban-testnet.stellar.org',
    resetAnchor: { ledger: '100', ledgerHash: hex(159) }, roles, guardedMarkets, contract: targets.journal.contract, wasmHash: sha256(wasm) };
  guardedMarkets.sourceSha256 = expectedSourcePins(review);
  review.actions = marketIntents(review).map(action => {
    const name = action.obligation;
    const compute = name.startsWith('compute-');
    const lane = compute || name.startsWith('qualified-');
    let start = lane ? compute ? 130 : 250 : 20;
    if (name.endsWith('-clear')) start = compute ? 154 : 285;
    if (name.includes('-dispatch-')) start = 305;
    return { ...action, minTime: String(start), maxTime: String(start + 1), minLedger: '110', maxLedger: '190', maxInclusionFee: '100', maxResourceFee: '10000' };
  });
  return review;
}

test('pre-service intent ends at dispatch, with no forecast delivery, charge or payout', async () => {
  const review = fixture();
  assert.match((await prepare(review)).blockers[0], /pre-service Room standings and two exact service permits required/);
  const functions = review.actions.map(a => a.intent.function);
  assert.deepEqual(functions.slice(-3), ['dispatch', 'dispatch', 'dispatch']);
  assert(!functions.includes('reconcile'));
  assert(!functions.includes('report'));
  const [upload, journal, compute, qualified, approve] = review.actions;
  assert.deepEqual([upload.kind, journal.kind, compute.kind, qualified.kind, approve.intent.function],
    ['market-upload', 'market-deploy', 'market-deploy', 'market-deploy', 'project_approve']);
  const deploy = marketOperation(review, journal).body.value.hostFunction;
  assert.equal(deploy.type, 'hostFunctionTypeCreateContractV2');
  assert.deepEqual(deploy.value.constructorArgs.map(arg => arg.toXDR('base64')), journal.intent.constructorArguments);
  const a = review.actions.find(row => row.obligation === 'qualified-wrong-intent');
  const call = marketOperation(review, a).body.value.hostFunction;
  assert.equal(call.type, 'hostFunctionTypeInvokeContract');
  assert.equal(call.value.contractAddress.toXDR('base64'), Address.fromString(review.guardedMarkets.targets.qualified.contract).toScAddress().toXDR('base64'));
  assert.equal(String(call.value.functionName), 'register_work');
  for (const action of review.actions) assert.equal(action.amount, '0');
});

test('rejects a changed destination, extra operation and shortened service window', async () => {
  const review = fixture();
  const changed = structuredClone(review);
  changed.actions.find(a => a.obligation === 'approve-compute').recipient = review.guardedMarkets.targets.qualified.contract;
  await assert.rejects(prepare(changed), /exact XDR differs/);
  await assert.rejects(prepare({ ...review, actions: [...review.actions, review.actions[1]] }), /action count differs/);
  const moved = structuredClone(review);
  const dispatch = moved.actions.find(a => a.obligation === 'compute-dispatch-0');
  dispatch.minTime = '350';
  dispatch.maxTime = '351';
  await assert.rejects(prepare(moved), /dispatch outside reviewed window/);
});

test('admission rejects forecast samples, work above contracted capacity and changed work arguments', async () => {
  const review = fixture();
  review.guardedMarkets.auctions.compute.orders[0].samples = [];
  assert.throws(() => marketIntents(review), /invalid work fields/);
  const oversized = fixture();
  const compute = oversized.guardedMarkets.auctions.compute;
  compute.orders[0].units = compute.direct.units = '33';
  assert.throws(() => marketIntents(oversized), /service capacity/);
  const exact = fixture();
  const a = exact.actions.find(row => row.obligation === 'compute-work-0');
  a.intent.arguments[1] = xdr.ScVal.scvVoid().toXDR('base64');
  await assert.rejects(prepare(exact), /exact XDR differs/);
});

test('missing originals or raw independent inclusion cannot be upgraded by a verdict field', async () => {
  const review = fixture();
  const missing = observe(review, []);
  assert.equal((await audit(review, missing, { verified: true })).verified, false);
  const records = review.actions.map((action, i) => ({ obligation: action.obligation, hash: hex(i + 1), sequence: String(i) }));
  const observations = observe(review, records);
  const independent = { reviewDigest: sha256(JSON.stringify(review)), verified: true,
    network: { id: 1, jsonrpc: '2.0', result: { passphrase: testnet, protocolVersion: 30 } }, ledgers: [] };
  const result = await audit(review, observations, independent);
  assert.equal(result.verified, false);
  assert.match(result.claims[0].missing, /contiguous reset-anchored ledger headers/);
  assert.equal(result.claims.at(-1).claim, 'independent-demand');
  records[1].hash = records[0].hash;
  assert.throws(() => observe(review, records), /transaction reused/);
});

function settlementFixture() {
  const admission = fixture();
  const records = admission.actions.map((a, i) => ({ obligation: a.obligation, hash: hex(300 + i), sequence: String(i) }));
  const dispatches = records.filter(r => r.obligation.includes('-dispatch-')).map((r, i) => ({
    obligation: r.obligation, hash: r.hash, ledger: '150', ledgerHash: hex(150), order: i + 1, closeTime: '305',
  }));
  const closing = { ledger: 151, hash: hex(151), closeTime: '310', digest: hex(152) };
  const { policies, targets, auctions } = admission.guardedMarkets;
  const { model, region, from, until, rate } = policies.compute.service;
  const measured = { market: targets.compute.contract, intent: auctions.compute.orders[0].intent,
    dispatch: dispatches[0].hash, model, region, from, until, rate, finished: 'partial',
    readings: [{ at: '315', fromCounter: '0', toCounter: '1' }] };
  const service = {
    compute: [
      { ...measured, principal: admission.roles.seller1, instrument: 'seller-counter' },
      { ...measured, readings: structuredClone(measured.readings), principal: admission.roles.meter, instrument: 'separate-meter' },
    ],
    qualified: {
      permits: [{ id: 'one', offer: { inventory: 1 } }, { id: 'two', offer: { inventory: 2 } }],
      plays: [
        { dispatch: dispatches[1].hash, finishedAtMs: '320100', capture: {
          leg: { effects: [{ seatId: 'L', status: 'applied', submissionId: 'effect' }], handback: { reason: 'completed' } },
        } },
        { dispatch: dispatches[2].hash, finishedAtMs: '322100', capture: { leg: { handoffs: [{ reason: 'timeout' }] } } },
      ],
    },
  };
  const review = { ...admission, issuedAt: new Date(355_000).toISOString(), actions: [], guardedMarkets: { stage: 'settlement',
    admission: { review: admission, reviewDigest: sha256(JSON.stringify(admission)), archiveDigest: hex(312), records, dispatches, closing },
    service, serviceDigest: sha256(JSON.stringify(service)),
  } };
  return review;
}

test('settlement holds without actual service instead of replaying hypothetical admission results', async () => {
  const review = settlementFixture();
  delete review.guardedMarkets.service;
  const prepared = await prepare(review);
  assert.match(prepared.blockers[0], /measured compute and Room evidence required/);
  assert.equal(prepared.intents.length, 0);
});

test('settlement derives only new calls from measured counters and immutable original obligations', async () => {
  const review = settlementFixture();
  const intents = marketIntents(review);
  assert.deepEqual(intents.map(a => a.intent.function), [
    'expire', 'report', 'reconcile', 'reconcile', 'report', 'reconcile', 'expire', 'reconcile', 'reconcile',
  ]);
  review.actions = intents.map(a => ({
    ...a, minTime: '360', maxTime: '370', minLedger: '155', maxLedger: '190', maxInclusionFee: '100', maxResourceFee: '10000',
  }));
  const attempted = await prepare(review);
  assert.match(attempted.blockers[0], /Room competition, permits, plays and refusal required/);

  const orphan = structuredClone(review);
  orphan.guardedMarkets.admission.dispatches[0].hash = hex(999);
  await assert.rejects(prepare(orphan), /exact original dispatch/);

  const changed = structuredClone(review);
  changed.guardedMarkets.admission.review.actions[0].maxResourceFee = '101';
  assert.throws(() => marketIntents(changed), /previous reviewed admission/);

  const different = structuredClone(review);
  const service = different.guardedMarkets.service;
  service.compute[1].readings[0].toCounter = '2';
  different.guardedMarkets.serviceDigest = sha256(JSON.stringify(service));
  assert.throws(() => marketIntents(different), /independent compute counters differ/);
});

test('admission refuses an allocation that cannot return capacity after positive delivery', () => {
  const review = fixture();
  review.guardedMarkets.auctions.compute.orders[0].cap = '20';
  assert.throws(() => marketIntents(review), /positive partial settlement/);
});

test('settlement issuance follows the checkpoint, closed compute samples and both Room finishes', () => {
  const review = settlementFixture();
  const issued = ms => ({ ...review, issuedAt: new Date(ms).toISOString() });
  assert.throws(() => marketIntents(issued(310_999)), /admission checkpoint/);
  assert.throws(() => marketIntents(issued(316_000)), /closed service sample/);
  assert.throws(() => marketIntents(issued(320_100)), /completion of a Room observation/);
  assert.throws(() => marketIntents(issued(322_100)), /completion of a Room observation/);
  assert.throws(() => marketIntents({ ...review, issuedAt: '1970-01-01T00:05:55.000+00:00' }), /canonical UTC/);
  assert.equal(marketIntents(issued(322_101)).at(-1).obligation, 'qualified-duplicate');
});

test('settlement cannot reuse one instrument for both independently reviewed compute roles', () => {
  const review = settlementFixture();
  const { admission, service } = review.guardedMarkets;
  admission.review.guardedMarkets.computeInstruments[1] = service.compute[0].instrument;
  service.compute[1].instrument = service.compute[0].instrument;
  admission.reviewDigest = sha256(JSON.stringify(admission.review));
  review.guardedMarkets.serviceDigest = sha256(JSON.stringify(service));
  assert.throws(() => marketIntents(review), /original admission prerequisites missing: reviewed supplier and meter instruments/);
});
