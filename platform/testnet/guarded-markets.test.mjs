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
  const policies = { journal: policy(10, '170', '220'), compute: policy(10, '170', '220'), qualified: policy(20, '300', '350') };
  const market = (base, units, until, priceAt, staleAt) => ({
    offers: [0, 1].map(i => ({ id: String(i + 1), seller: roles[`seller${i + 1}`], origin: hex(40 + i), rights: hex(base + i),
      units, ask: String(20 + i), expires: until })),
    direct: { id: '1', provider: roles.direct, origin: hex(42), units, price: '20', expires: until },
    stalePrice: { value: '10000', at: staleAt }, prices: [{ value: '9900', at: priceAt }, { value: '10000', at: priceAt }, { value: '10100', at: priceAt }],
  });
  const order = (lane, i, base, units, time) => {
    const { model, region, until } = policies[lane].service;
    return { id: String(5 + i), buyer: roles[`buyer${i + 1}`], origin: hex(45 + i), cap: '200', units,
      maxPrice: '40', expires: until, intent: hex(base), confirmation: hex(base + 1),
      samples: time ? [{ model, region, event: hex(base + 2), at: time, units: '1' }] : [] };
  };
  const guardedMarkets = { scope: hex(1), targets, policies, projectCap: '900',
    computeInstruments: ['seller-counter', 'separate-meter'], qualification: { rulesSha256: hex(155) },
    auctions: { compute: { ...market(60, '3', '220', '120', '20'), orders: [order('compute', 0, 70, '3', '180')] },
      qualified: { ...market(80, '1', '350', '242', '140'), wrongWorkId: '87',
        orders: [order('qualified', 0, 90, '1', '306'), order('qualified', 1, 95, '1', null)] } } };
  const review = { exercise: 'guarded-markets', operator: 'Shipyard', network: testnet, protocol: 30, rpc: 'https://soroban-testnet.stellar.org',
    resetAnchor: { ledger: '100', ledgerHash: hex(159) }, roles, guardedMarkets, contract: targets.journal.contract, wasmHash: sha256(wasm) };
  guardedMarkets.sourceSha256 = expectedSourcePins(review);
  review.actions = marketIntents(review).map(action => {
    const name = action.obligation;
    const compute = name.startsWith('compute-');
    const lane = compute || name.startsWith('qualified-');
    let start = lane ? compute ? 130 : 250 : 20;
    if (name.endsWith('-clear')) start = compute ? 154 : 285;
    if (name.includes('-dispatch-')) start = compute ? 175 : 305;
    if (/-(expire|report|settle|duplicate)-?\d*$/.test(name)) {
      start = compute ? 221 : /-(report|settle)-0$/.test(name) ? 310 : 351;
    }
    return { ...action, minTime: String(start), maxTime: String(start + 1), minLedger: '110', maxLedger: '190', maxInclusionFee: '100', maxResourceFee: '10000' };
  });
  return review;
}

test('uses only public operations for one journal and two exact nonredeemable market auctions', () => {
  const review = fixture();
  assert.deepEqual(prepare(review).blockers, []);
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

test('rejects a changed destination, extra operation and shortened service window', () => {
  const review = fixture();
  const changed = structuredClone(review);
  changed.actions.find(a => a.obligation === 'approve-compute').recipient = review.guardedMarkets.targets.qualified.contract;
  assert.throws(() => prepare(changed), /exact XDR differs/);
  assert.throws(() => prepare({ ...review, actions: [...review.actions, review.actions[1]] }), /action count differs/);
  const moved = structuredClone(review);
  const dispatch = moved.actions.find(a => a.obligation === 'compute-dispatch-0');
  dispatch.minTime = '220';
  dispatch.maxTime = '221';
  assert.throws(() => prepare(moved), /dispatch outside reviewed window/);
});

test('refuses zero service used to stand in for measured partial compute and rejects bundled substitution', () => {
  const review = fixture();
  review.guardedMarkets.auctions.compute.orders[0].samples = [];
  assert.throws(() => marketIntents(review), /partial compute/);
  const exact = fixture();
  const a = exact.actions.find(row => row.obligation === 'compute-work-0');
  a.intent.arguments[1] = xdr.ScVal.scvVoid().toXDR('base64');
  assert.throws(() => prepare(exact), /exact XDR differs/);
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
