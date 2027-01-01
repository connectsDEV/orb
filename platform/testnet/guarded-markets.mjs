import { createRequire } from 'node:module';
import { isDeepStrictEqual as same } from 'node:util';
import { deployment, expectedSourcePins, isHash, sha256, testnet } from './prepare-market.mjs';

const { Account, Address, Contract, Keypair, Operation, StrKey, Transaction, TransactionBuilder, nativeToScVal, xdr } =
  createRequire(new URL('../../tools/stellar/package.json', import.meta.url))('@stellar/stellar-sdk');
const wire = value => value.toXDR('base64');
const pin = value => sha256(JSON.stringify(value));
const addr = value => Address.fromString(value).toScVal();
const bytes = value => { check(isHash(value), 'invalid bytes32'); return xdr.ScVal.scvBytes(Buffer.from(value, 'hex')); };
const sym = value => xdr.ScVal.scvSymbol(value);
const vec = (...values) => xdr.ScVal.scvVec(values);
const nil = () => xdr.ScVal.scvVoid();
const maxU64 = 2n ** 64n - 1n;
const maxU32 = 2n ** 32n - 1n;
const int = (value, max = maxU64) => {
  check(typeof value === 'string' && /^(0|[1-9]\d{0,19})$/.test(value) && BigInt(value) <= max, 'invalid decimal');
  return BigInt(value);
};
const positive = (value, max) => { const n = int(value, max); check(n > 0n, 'expected positive units'); return n; };
const u64 = value => nativeToScVal(int(value), { type: 'u64' });
const u32 = value => nativeToScVal(int(value, maxU32), { type: 'u32' });
const isAccount = value => typeof value === 'string' && StrKey.isValidEd25519PublicKey(value);
const account = value => { check(isAccount(value), 'invalid role public key'); return addr(value); };
const label = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(value);
const has = (obj, schema) => obj && typeof obj === 'object' && !Array.isArray(obj) &&
  Object.keys(obj).length === Object.keys(schema).length && Object.keys(schema).every(key => Object.hasOwn(obj, key));
const str = shape => value => {
  check(has(value, shape), 'invalid contract struct');
  return map(Object.fromEntries(Object.entries(shape).map(([key, encode]) => [key, encode(value[key])])));
};
const map = data => xdr.ScVal.scvMap(Object.keys(data).sort().map(key => new xdr.ScMapEntry({ key: sym(key), val: data[key] })));
const enumeration = (...allowed) => value => { check(allowed.includes(value), 'unsupported enum variant'); return vec(sym(value)); };
const option = encode => value => value === null ? nil() : encode(value);
const list = (encode, min, max) => values => {
  check(Array.isArray(values) && values.length >= min && values.length <= max, 'invalid argument vector');
  return vec(...values.map(encode));
};
const service = str({ model: bytes, region: bytes, from: u64, until: u64, rate: u32 });
const policy = str({ scope: bytes, network: bytes, owner: account, operator: account, meter: account,
  oracles: list(account, 3, 3), service, opens: u64, closes: u64, max_age: u64, tolerance_bps: u32, market_cap: u64, ends_ledger: u32 });
const price = str({ value: u64, at: u64 });
const work = str({ buyer: account, units: u32, bundled_in: option(bytes), intent: bytes });
const quote = str({ inventory: u64, units: u32, unit_price: u64, median: u64, direct: u64, expires: u64 });
const log = list(str({ event: bytes, model: bytes, region: bytes, at: u64, units: u32 }), 0, 32);
const outcome = enumeration('Delivered', 'Interrupted', 'Unavailable');
const money = str({ held: u64, paid: u64, earned: u64 });
const inventory = str({ seller: account, rights: bytes, units: u32, available: u32, held: u32, used: u32 });

function check(ok, reason) {
  if (!ok) throw new Error(`Guarded markets: ${reason}`);
}

function unique(values) {
  return new Set(values).size === values.length;
}

// This recipe is the narrow controlled path; it is not an arbitrary contract dispatcher.
// The auction has one compute order and two qualified orders; inventory is distinct across lanes.
function admissionRecipe(review) {
  const d = deployment(review);
  const input = review.guardedMarkets;
  const { owner, marketOperator, meter, oracle1, oracle2, oracle3 } = review.roles;
  const oracles = [oracle1, oracle2, oracle3];
  const roles = Object.values(review.roles);
  check(roles.every(isAccount) && unique(roles) && isHash(review.wasmHash) &&
    review.protocol === 30 && review.rpc === 'https://soroban-testnet.stellar.org', 'invalid roles, candidate or Testnet source');
  const expectedPins = expectedSourcePins(review);
  check(input.sourceSha256 && Object.keys(input.sourceSha256).length === Object.keys(expectedPins).length &&
    Object.entries(expectedPins).every(([path, hash]) => input.sourceSha256[path] === hash), 'source pins differ');
  const cap = positive(input.projectCap);
  const steps = [];
  const plans = [];
  const target = name => d.targets[name].contract;
  const mk = (id, to, signer, fn, args, extra = {}) => {
    const row = { id, to, signer, fn, args, kind: 'market-call', ...extra };
    const cells = args.map(wire);
    row.intent = { function: fn, arguments: cells };
    steps.push(row);
    return row;
  };
  steps.push({ id: 'upload', to: target('journal'), signer: owner, kind: 'market-upload', intent: { wasmHash: review.wasmHash }, expected: bytes(review.wasmHash) });
  const policies = new Map();
  for (const lane of ['journal', 'compute', 'qualified']) {
    const p = { ...input.policies?.[lane], scope: d.scope, network: d.networkId, owner, operator: marketOperator, meter, oracles };
    const cell = policy(p);
    check(int(p.opens) < int(p.closes) && int(p.closes) < int(p.service.from) && int(p.service.from) < int(p.service.until) &&
      positive(p.service.rate, maxU32) && positive(p.max_age) && int(p.tolerance_bps) <= 10000n &&
      positive(p.market_cap) <= cap && (lane !== 'journal' || int(p.market_cap) === cap) &&
      (lane === 'journal' || positive(p.ends_ledger, maxU32) <= int(policies.get('journal').ends_ledger)), 'invalid auction policy');
    policies.set(lane, p);
    const { salt, contract } = d.targets[lane];
    steps.push({ id: `deploy-${lane}`, to: contract, signer: owner, lane, kind: 'market-deploy', args: [cell],
      intent: { salt, wasmHash: review.wasmHash, constructorArguments: [wire(cell)] }, expected: addr(contract) });
  }
  for (const lane of ['compute', 'qualified']) mk(`approve-${lane}`, target('journal'), owner, 'project_approve', [addr(target(lane))], { expected: nil(), lane });
  const rights = new Set();
  const intents = new Set();
  let projectHeadroom = cap;
  const dispatches = [];
  for (const lane of ['compute', 'qualified']) {
    const to = target(lane);
    const p = policies.get(lane);
    const terms = input.auctions?.[lane];
    check(terms?.direct && terms.offers?.length === 2 && terms.orders?.length === (lane === 'compute' ? 1 : 2), 'bounded auction inputs missing');
    const { offers, direct, prices } = terms;
    const orders = terms.orders.slice();
    const participants = [direct.provider, ...offers.map(o => o.seller), ...orders.map(o => o.buyer)];
    check(unique(participants) && participants.every(actor => roles.includes(actor) &&
      ![owner, marketOperator, meter, ...oracles].includes(actor)), 'participant roles overlap or are unreviewed');
    check(unique([direct.origin, ...offers.map(o => o.origin), ...orders.map(o => o.origin)]), 'participant origins overlap');
    const add = (id, signer, fn, args, extra) => mk(`${lane}-${id}`, to, signer, fn, args, { lane, ...extra });
    const enroll = (id, actor, role, origin, limit = '0') => add(id, owner, 'enroll',
      [account(actor), map({ role: vec(sym(role)), origin: bytes(origin), cap: u64(limit) })], { expected: nil() });
    enroll('direct-role', direct.provider, 'Direct', direct.origin);
    offers.forEach((o, i) => {
      const id = o.id;
      check(!rights.has(o.rights) && positive(id) && positive(o.ask) && positive(o.units, maxU32) &&
        int(o.expires) > int(p.service.from) && int(o.expires) <= int(p.service.until) &&
        (lane !== 'qualified' || o.units === '1'), 'invalid or reused inventory');
      rights.add(o.rights);
      enroll(`seller-${i}`, o.seller, 'Seller', o.origin);
      add(`stock-${i}`, owner, 'register_inventory', [u64(id), account(o.seller), bytes(o.rights), u32(o.units)], { expected: nil() });
      add(`offer-${i}`, o.seller, 'offer', [u64(id), map({ ask: u64(o.ask), expires: u64(o.expires) })], { expected: nil(), window: 'offer' });
    });
    check(unique(offers.map(o => o.id)) && unique(orders.map(o => o.id)) &&
      int(direct.expires) > int(p.service.from) && int(direct.expires) <= int(p.service.until) &&
      positive(direct.price) * positive(direct.units, maxU32) <= maxU64, 'invalid direct or ID terms');
    add('direct', direct.provider, 'direct', [u64(direct.id), map({ provider: account(direct.provider), service: service(p.service),
      units: u32(direct.units), price: u64(direct.price), expires: u64(direct.expires) })], { expected: nil(), window: 'offer' });
    const orderRows = [];
    orders.forEach((order, i) => {
      const workCapacity = minimum(int(p.service.until) - int(p.service.from), 32n) * int(p.service.rate);
      check(has(order, { id: null, buyer: null, origin: null, cap: null, units: null, maxPrice: null, expires: null, intent: null }) &&
        positive(order.id) && positive(order.cap) && positive(order.maxPrice) && !intents.has(order.intent) &&
        positive(order.units, maxU32) <= workCapacity && order.units === direct.units && (lane !== 'qualified' || order.units === '1') &&
        int(order.expires) > int(p.service.from) && int(order.expires) <= int(p.service.until), 'invalid work fields, service capacity or reused intent');
      intents.add(order.intent);
      enroll(`buyer-${i}`, order.buyer, 'Buyer', order.origin, order.cap);
      const argument = { buyer: order.buyer, units: order.units, bundled_in: null, intent: order.intent };
      add(`work-${i}`, owner, 'register_work', [u64(order.id), work(argument)], { expected: nil() });
      orderRows.push(argument);
    });
    if (lane === 'qualified') {
      const wrong = { ...orderRows[0], intent: plans[0].orders[0].intent };
      add('wrong-intent', owner, 'register_work', [u64(terms.wrongWorkId), work(wrong)], { denial: 2 });
      check(!orders.some(o => o.id === terms.wrongWorkId), 'wrong-intent probe is a duplicate ID');
    }
    check(prices?.length === 3 && prices.every(row => positive(row.value)), 'three exact price observations required');
    add('stale-price', oracle1, 'publish_price', [account(oracle1), price(terms.stalePrice)], { denial: 8, staleAt: terms.stalePrice.at });
    prices.forEach((row, i) => add(`price-${i}`, oracles[i], 'publish_price', [account(oracles[i]), price(row)],
      { expected: nil(), prices: [row] }));
    const median = prices.map(p => int(p.value)).sort(compare)[1];
    check(prices.every(row => abs(int(row.value) - median) * 10000n <= median * int(p.tolerance_bps)), 'oracle deviation exceeds reviewed policy');
    const plan = { lane, to, p, offers, orders, direct, median, terms };
    plans.push(plan);
    const available = new Map(offers.map(o => [o.id, int(o.units)]));
    const previewBudget = minimum(int(p.market_cap), projectHeadroom);
    orders.forEach((o, i) => {
      o = { ...o, ...orderRows[i] };
      orders[i] = o;
      const preview = select(plan, o, available, previewBudget);
      o.preview = preview;
      add(`quote-${i}`, o.buyer, 'quote', [u64(o.id), u64(direct.id), u64(o.maxPrice), u64(o.expires)],
        { expected: quote(preview), window: 'offer', prices });
      add(`bid-${i}`, o.buyer, 'bid', [u64(o.id), quote(preview), u64(o.maxPrice), u64(o.expires)],
        { order: o, orderStatus: 'Pending', window: 'offer', prices });
    });
    let marketHeld = 0n;
    const ranked = [...orders].sort((a, b) => compare(int(b.maxPrice), int(a.maxPrice)) || compare(int(a.id), int(b.id)));
    for (const o of ranked) {
      const allocation = select(plan, o, available, minimum(int(p.market_cap) - marketHeld, projectHeadroom));
      const units = int(allocation.units);
      check(lane !== 'compute' || units >= 2n, 'compute allocation cannot support a positive partial settlement');
      o.allocation = allocation;
      const liability = units * int(allocation.unit_price);
      marketHeld += liability;
      projectHeadroom -= liability;
      available.set(allocation.inventory, available.get(allocation.inventory) - int(allocation.units));
    }
    add('clear', marketOperator, 'clear', [], { expected: vec(...ranked.map(o => u64(o.id))), window: 'clear', prices, awards: ranked });
    orders.forEach((o, i) => dispatches.push(() =>
      add(`dispatch-${i}`, marketOperator, 'dispatch', [u64(o.id)], { order: o, orderStatus: 'Dispatched', window: 'dispatch' })));
  }
  for (const dispatch of dispatches) dispatch();
  return { stage: 'admission', steps, plans, policies, d };
}

const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const abs = n => n < 0n ? -n : n;
const minimum = (...values) => values.reduce((a, b) => a < b ? a : b);

function select(plan, order, available, budget) {
  const offers = plan.offers.map(o => ({ ...o, cost: (int(o.ask) * plan.median + 9999n) / 10000n }))
    .sort((a, b) => compare(a.cost, b.cost) || compare(int(a.id), int(b.id)));
  for (const offer of offers) {
    if (offer.cost > int(order.maxPrice)) continue;
    const units = minimum(int(order.units), available.get(offer.id), int(order.cap) / offer.cost, budget / offer.cost);
    if (units > 0n) return { inventory: offer.id, units: String(units), unit_price: String(offer.cost), median: String(plan.median),
      direct: plan.direct.id, expires: String(minimum(int(order.expires), int(offer.expires), int(plan.direct.expires))) };
  }
  throw new Error('Guarded markets: insufficient compatible supply or exposure for reviewed booking');
}

function admissionBinding(review) {
  const linked = review.guardedMarkets.admission;
  const admission = linked?.review;
  check(admission?.guardedMarkets?.stage === 'admission' && linked.reviewDigest === pin(admission) &&
    isHash(linked.archiveDigest), 'previous reviewed admission or independent archive pin missing');
  for (const field of ['exercise', 'revision', 'projectId', 'operator', 'network', 'rpc', 'protocol', 'resetAnchor', 'roles', 'contract', 'wasmHash']) {
    check(same(review[field], admission[field]), 'settlement scope differs from original admission');
  }
  const missing = inputsRequired(admission);
  check(missing.length === 0, `original admission prerequisites missing: ${missing.join(', ')}`);
  const admitted = reviewed(admission);
  const originals = originalRecords(admission, linked.records);
  check(originals.length === admitted.steps.length && Array.isArray(linked.dispatches) && linked.dispatches.length === 3,
    'original admission obligations or dispatch identifiers missing');
  const state = new Map();
  const steps = admitted.steps.filter(row => row.fn === 'dispatch');
  for (const [i, step] of steps.entries()) {
    const dispatch = linked.dispatches[i];
    const original = originals.find(o => o.obligation === step.id);
    const a = admission.actions.find(a => a.obligation === step.id);
    check(dispatch?.obligation === original.obligation && dispatch.hash === original.hash && isHash(dispatch.ledgerHash) &&
      Number.isSafeInteger(dispatch.order) && dispatch.order > 0, 'settlement is not linked to the exact original dispatch');
    const close = int(dispatch.closeTime);
    const ledger = positive(dispatch.ledger, maxU32);
    check(close >= int(a.minTime) && close <= int(a.maxTime) && ledger >= int(a.minLedger) && ledger < int(a.maxLedger),
      'original dispatch is outside its admission bounds');
    const key = storageKey(step.to, 'Order', u64(step.order.id));
    state.set(wire(key), { dispatch: close, dispatchHash: dispatch.hash });
  }
  const last = linked.dispatches.at(-1);
  const cut = linked.closing;
  check(Number.isSafeInteger(cut?.ledger) && cut.ledger >= Number(last.ledger) && isHash(cut.hash) && isHash(cut.digest) &&
    int(cut.closeTime) >= int(last.closeTime) && (String(cut.ledger) !== last.ledger || cut.hash === last.ledgerHash),
  'original booking checkpoint missing or precedes dispatch');
  return { admitted, admission, originals, state, linked };
}

function settlementRecipe(review) {
  const link = admissionBinding(review);
  const { admitted, admission, state } = link;
  const issuedMs = typeof review.issuedAt === 'string' ? Date.parse(review.issuedAt) : NaN;
  check(Number.isSafeInteger(issuedMs) && new Date(issuedMs).toISOString() === review.issuedAt,
    'settlement review issuance must be canonical UTC');
  const issuedAt = BigInt(issuedMs);
  const closingTime = int(link.linked.closing.closeTime);
  // The pinned ledger close is reported in UTC seconds; the whole second must have elapsed.
  check((closingTime + 1n) * 1000n <= issuedAt, 'settlement review precedes the admission checkpoint');
  const capture = review.guardedMarkets.service;
  check(capture && review.guardedMarkets.serviceDigest === pin(capture), 'measured service capture or reviewed pin missing');
  const { plans, policies, d } = admitted;
  const steps = [];
  const confirmations = new Set();
  const events = new Set();
  for (const plan of plans) {
    const { lane, to, p, offers, orders, direct } = plan;
    const add = (id, signer, fn, args, extra) => steps.push({
      id: `${lane}-${id}`, to, signer, fn, args, lane, kind: 'market-call',
      intent: { function: fn, arguments: args.map(wire) }, ...extra,
    });
    for (const [i, o] of orders.entries()) {
      const q = o.allocation;
      const booking = state.get(wire(storageKey(to, 'Order', u64(o.id))));
      const seller = offers.find(offer => offer.id === q.inventory).seller;
      if (lane === 'compute') {
        o.samples = computeSamples(plan, booking, capture.compute, review.roles.meter, admission.guardedMarkets.computeInstruments);
        o.confirmation = pin(['controlled compute reconciliation', booking.dispatchHash, capture.compute]);
      } else {
        const play = capture.qualified?.plays?.[i];
        const permit = capture.qualified?.permits?.find(row => String(row.offer.inventory) === q.inventory);
        check(permit && play?.dispatch === booking.dispatchHash && play.capture?.leg, 'measured Room play not bound to original booking');
        const finishedAtMs = positive(play.finishedAtMs);
        check(finishedAtMs < issuedAt, 'settlement review precedes completion of a Room observation');
        const final = play.capture.leg.effects?.findLast(effect => effect.seatId === 'L');
        if (i === 0) check(final?.status === 'applied' && play.capture.leg.handback?.reason === 'completed', 'completed Room effect missing');
        else check(play.capture.leg.handoffs?.[0]?.reason === 'timeout', 'observed Room timeout missing');
        o.samples = i === 0 ? [{ event: pin([to, o.id, play.dispatch, final.submissionId]),
          model: p.service.model, region: p.service.region, at: String(finishedAtMs / 1000n), units: '1' }] : [];
        o.confirmation = pin(['controlled Room meter', permit.id, play]);
      }
      check(!confirmations.has(o.confirmation), 'reused settlement confirmation');
      confirmations.add(o.confirmation);
      log(o.samples);
      let measured = 0n;
      let prior = -1n;
      for (const sample of o.samples) {
        const at = int(sample.at);
        check((at + 1n) * 1000n < issuedAt, 'settlement review precedes a closed service sample');
        check(!events.has(sample.event) && sample.model === p.service.model && sample.region === p.service.region &&
          at >= closingTime && at < int(p.service.until) && at > prior &&
          positive(sample.units) <= int(p.service.rate), 'invalid sample window, terms, rate or reused event');
        events.add(sample.event);
        prior = at;
        measured += int(sample.units);
      }
      const reserved = int(q.units);
      check(lane === 'compute' ? measured > 0n && measured < reserved : measured === (i === 0 ? 1n : 0n),
        'controlled exercise needs partial compute, one completed leg and one miss');
      o.charge = measured * int(q.unit_price);
      o.returned = (reserved - measured) * int(q.unit_price);
      o.directCost = measured * int(direct.price);
      o.outcome = measured === reserved ? 'Delivered' : measured === 0n ? 'Unavailable' : 'Interrupted';
      o.measured = measured;
      check(lane !== 'qualified' || i !== 0 || o.charge === o.directCost, 'qualified direct comparator must be price matched');
      if (o.outcome !== 'Delivered') add(`expire-${i}`, review.roles.marketOperator, 'expire', [u64(o.id)],
        { order: o, orderStatus: 'Unknown', window: 'cutoff' });
      if (measured > 0n) add(`report-${i}`, seller, 'report', [u64(o.id), log(o.samples)],
        { expected: u32(String(measured)), window: 'sample', order: o });
      const args = [u64(o.id), bytes(o.confirmation), outcome(o.outcome), log(o.samples)];
      add(`settle-${i}`, review.roles.meter, 'reconcile', args, { window: o.outcome === 'Delivered' ? 'sample' : 'cutoff', order: o });
      if (i === orders.length - 1) add('duplicate', review.roles.meter, 'reconcile', args, { denial: 11, order: o });
    }
  }
  return { stage: 'settlement', steps, plans, policies, d, link };
}

function recipe(review) {
  const stage = review.guardedMarkets?.stage;
  if (stage === 'admission') return admissionRecipe(review);
  check(stage === 'settlement', 'explicit admission or settlement stage required');
  return settlementRecipe(review);
}

function reviewed(review) {
  const run = recipe(review);
  check(Array.isArray(review.actions) && review.actions.length === run.steps.length, 'reviewed action count differs');
  let prior = 0n;
  const earliest = positive(review.actions[0].minTime);
  for (const [index, step] of run.steps.entries()) {
    const a = review.actions[index];
    check(a.obligation === step.id && a.kind === step.kind && a.signer === step.signer && a.feePayer === step.signer &&
      a.recipient === step.to && a.asset === 'XLM' && a.amount === '0' && same(a.intent, step.intent), 'action, signer or exact XDR differs');
    const from = positive(a.minTime);
    const until = positive(a.maxTime);
    const first = positive(a.minLedger, maxU32);
    const last = positive(a.maxLedger, maxU32);
    check(positive(review.resetAnchor.ledger, maxU32) <= first && last > first && last - first <= 720n &&
      until > from && until - earliest <= 3600n && from >= prior && positive(a.maxInclusionFee, maxU32) >= 100n &&
      positive(a.maxResourceFee, maxU32) + int(a.maxInclusionFee) <= maxU32, 'unbounded or out-of-order action');
    if (run.stage === 'settlement') {
      const closing = run.link.linked.closing;
      check(from > int(closing.closeTime) && first >= BigInt(closing.ledger), 'settlement may not precede original admissions');
    }
    prior = from;
    bound(run, step, from, first);
    bound(run, step, until, last);
  }
  return run;
}

function bound(run, step, time, ledger) {
  if (!step.lane) return;
  const p = run.policies.get(step.lane);
  if (step.kind === 'market-deploy') check(time <= int(p.opens) && ledger < int(p.ends_ledger), 'deployment misses policy opening');
  if (['offer', 'direct', 'quote', 'bid'].includes(step.fn) || step.window === 'offer') {
    check(time >= int(p.opens) && time < int(p.closes) && ledger < int(p.ends_ledger), 'auction outside reviewed opening');
  }
  if (step.window === 'clear') check(time >= int(p.closes) && time < int(p.service.from) && ledger < int(p.ends_ledger), 'clear outside reviewed window');
  if (step.window === 'dispatch') check(time >= int(p.service.from) && time < int(step.order.allocation.expires) &&
    ledger < int(p.ends_ledger), 'dispatch outside reviewed window');
  if (step.window === 'cutoff') check(time >= int(p.service.until), 'partial or absent service before cutoff');
  if (step.window === 'sample') check(step.order.samples.every(s => int(s.at) < time), 'service second not closed');
  if (step.prices) check(step.prices.every(p0 => int(p0.at) <= time && time - int(p0.at) <= int(p.max_age)), 'price outside reviewed age');
  if (step.staleAt !== undefined) check(time > int(step.staleAt) + int(p.max_age), 'stale-price probe is not stale');
}

/** Exact unsigned intent descriptors for assembling the separately reviewed actions. */
export function marketIntents(review) {
  return recipe(review).steps.map(({ id, to, signer, kind, intent }) => ({ obligation: id, kind, recipient: to, signer,
    feePayer: signer, asset: 'XLM', amount: '0', intent }));
}

const inputsRequired = (review) => {
  const input = review.guardedMarkets;
  if (!input || !review.wasmHash) return ['reviewed market input and candidate Wasm required'];
  if (input.stage === 'settlement') {
    return input.admission?.review && input.service?.compute && input.service?.qualified && input.serviceDigest
      ? [] : ['immutable market admission and measured compute and Room evidence required'];
  }
  if (!input.sourceSha256 || !input.auctions) return ['reviewed market source and two auctions required'];
  const blockers = [];
  if (!Array.isArray(input.computeInstruments) || input.computeInstruments.length !== 2 ||
    !input.computeInstruments.every(label) || !unique(input.computeInstruments)) {
    blockers.push('reviewed supplier and meter instruments required');
  }
  if (!isHash(input.qualification?.rulesSha256)) blockers.push('reviewed qualified Room rules required');
  return blockers;
};

export async function prepare(review) {
  const intents = review.actions;
  const blockers = inputsRequired(review);
  if (blockers.length) return { intents, blockers };
  const run = reviewed(review);
  try {
    if (run.stage === 'admission') {
      await qualify(run.plans[1], review.guardedMarkets.qualification);
    } else {
      await verifyQualified(run.plans[1], run.link.state, run.link.admission.guardedMarkets.qualification,
        review.guardedMarkets.service.qualified, int(run.link.linked.closing.closeTime));
    }
  } catch (error) {
    blockers.push(error.message.startsWith('Guarded markets: ') ? error.message :
      'independent Room evidence or reviewed Room installation unavailable or inconsistent');
  }
  return { intents, blockers };
}

/** The actual Soroban operation, with no simulation, signing or send. */
export function marketOperation(review, action, wasm) {
  const run = reviewed(review);
  const i = review.actions.findIndex(row => same(row, action));
  check(i >= 0, 'unreviewed operation');
  return operation(run.steps[i], wasm);
}

function operation(step, wasm) {
  if (step.kind === 'market-upload') {
    check(wasm instanceof Uint8Array && wasm.length > 0 && wasm.length <= 512 * 1024 && sha256(wasm) === step.intent.wasmHash, 'upload bytes differ');
    return Operation.uploadContractWasm({ wasm });
  }
  if (step.kind === 'market-deploy') return Operation.createCustomContract({ address: Address.fromString(step.signer),
    salt: Buffer.from(step.intent.salt, 'hex'), wasmHash: Buffer.from(step.intent.wasmHash, 'hex'), constructorArgs: step.args });
  return new Contract(step.to).call(step.fn, ...step.args);
}

function canonical(Type, encoded) {
  check(typeof encoded === 'string' && encoded.length > 0 && encoded.length <= 2 ** 20, 'missing or oversized XDR');
  const value = Type.fromXDR(encoded, 'base64');
  check(wire(value) === encoded, 'noncanonical XDR');
  return value;
}

function reply(raw) {
  check(raw?.jsonrpc === '2.0' && (typeof raw.id === 'string' || Number.isSafeInteger(raw.id)) &&
    !Object.hasOwn(raw, 'error') && raw.result && !Array.isArray(raw.result) && typeof raw.result === 'object',
  'raw readback unavailable');
  return raw.result;
}

function chain(review, independent, boundary = review.resetAnchor) {
  check(reply(independent.network).passphrase === testnet && reply(independent.network).protocolVersion === 30, 'wrong readback network');
  const ledgers = independent.ledgers;
  check(Array.isArray(ledgers) && ledgers.length > 0 && ledgers.length <= 1024, 'missing contiguous reset-anchored ledger headers');
  const byLedger = new Map();
  let seq = Number(boundary.ledger);
  let prior = null;
  for (const raw of ledgers) {
    const rows = reply(raw).ledgers;
    check(Array.isArray(rows) && rows.length === 1, 'expected a single ledger header');
    const row = rows[0];
    const { header, hash } = canonical(xdr.LedgerHeaderHistoryEntry, row.headerXdr);
    const anchor = sha256(header.toXDR());
    const close = header.scpValue.closeTime;
    check(seq === row.sequence && seq === header.ledgerSeq && anchor === row.hash && anchor === Buffer.from(hash.toBytes()).toString('hex') &&
      String(close) === row.ledgerCloseTime && header.ledgerVersion === 30 &&
      (prior === null ? anchor === boundary.ledgerHash : header.previousLedgerHash.toXDR('hex') === prior.hash && close >= prior.close),
    'ledger sequence, timestamp, epoch or hash differs');
    prior = { hash: anchor, close };
    byLedger.set(seq++, prior);
  }
  return byLedger;
}

const scKey = (contract, key) => xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
  contract: Address.fromString(contract).toScAddress(), key, durability: xdr.ContractDataDurability.persistent,
}));
const storageKey = (contract, kind, ...cells) => scKey(contract, vec(sym(kind), ...cells));
const instanceKey = contract => scKey(contract, xdr.ScVal.scvLedgerKeyContractInstance());
const codeKey = hash => xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: Buffer.from(hash, 'hex') }));
const truth = () => xdr.ScVal.scvBool(true);

function dataKey(data) {
  if (data.type === 'contractData') return xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData(data.value));
  if (data.type === 'contractCode') return xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode(data.value));
  return null;
}

function instance(value, policyCell, wasmHash) {
  check(value?.type === 'scvContractInstance' && value.value.executable.type === 'contractExecutableWasm' &&
    Buffer.from(value.value.executable.value.toBytes()).toString('hex') === wasmHash && value.value.storage?.length === 1 &&
    wire(value.value.storage[0].key) === wire(vec(sym('Policy'))) && wire(value.value.storage[0].val) === wire(policyCell), 'deployed policy or executable differs');
}

function code(data, wasmHash) {
  check(data?.type === 'contractCode' && sha256(data.value.code) === wasmHash &&
    Buffer.from(data.value.hash.toBytes()).toString('hex') === wasmHash, 'retained executable bytes differ');
}

function effects(meta, targets, wasmHash) {
  const changes = new Map();
  for (const change of meta.operations[0].changes) {
    const data = change.value?.data;
    if (data?.type === 'ttl' || change.value?.type === 'ttl') continue;
    const key = data ? dataKey(data) : null;
    check(key && (data.type === 'contractData' ?
      targets.some(target => wire(data.value.contract) === wire(Address.fromString(target).toScAddress())) :
      wire(key) === wire(codeKey(wasmHash))), 'unexpected nonmarket operation effect');
    if (['ledgerEntryCreated', 'ledgerEntryUpdated', 'ledgerEntryRestored'].includes(change.type)) {
      check(!changes.has(wire(key)), 'duplicate applied entry');
      changes.set(wire(key), change.value);
    }
  }
  return changes;
}

function appliedEntry(changes, key, ledger) {
  const entry = changes.get(wire(key));
  check(entry?.lastModifiedLedgerSeq === ledger, 'expected applied storage entry is missing');
  return entry.data;
}

function match(actual, expected, reason) {
  check(actual && wire(actual) === wire(expected), reason);
}

function receiptFor(order, close) {
  return map({ completion: vec(sym('Metered'), outcome(order.outcome), bytes(order.confirmation)),
    measured: u32(String(order.measured)), released: u32(String(int(order.allocation.units) - order.measured)),
    charged: u64(String(order.charge)), returned: u64(String(order.returned)), direct_cost: u64(String(order.directCost)), at: u64(String(close)) });
}

function orderFor(order, status, dispatch, expiry, settle) {
  return map({ quote: quote(order.preview), max_price: u64(order.maxPrice), expires: u64(order.expires),
    status: vec(sym(status)), allocation: status === 'Pending' ? vec(sym('Unassigned')) : vec(sym('Assigned'), quote(order.allocation)),
    dispatched: dispatch === undefined ? nil() : u64(String(dispatch)), interrupted: expiry === undefined ? nil() : u64(String(expiry)),
    receipt: settle === undefined ? vec(sym('NotRecorded')) : vec(sym('Recorded'), receiptFor(order, settle)) });
}

function expectedAuth(step, host) {
  if (step.kind === 'market-upload' || ['quote', 'expire'].includes(step.fn)) return [];
  const fn = step.kind === 'market-deploy' ?
    xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeCreateContractV2HostFn(host.value) :
    xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(host.value);
  return [new xdr.SorobanAuthorizationEntry({ credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({ function: fn, subInvocations: [] }) })];
}

function verifyEnvelope(review, step, a, original, tx) {
  const envelope = canonical(xdr.TransactionEnvelope, tx.envelopeXdr);
  check(envelope.type === 'envelopeTypeTx' && envelope.value.signatures.length === 1, 'unexpected signed transaction type');
  const body = envelope.value.tx;
  check(body.ext.type === 'sorobanData' && body.seqNum === int(original.sequence) + 1n, 'different original sequence or Soroban data');
  const upload = body.operations[0]?.body?.value?.hostFunction;
  const op = operation(step, step.kind === 'market-upload' && upload?.type === 'hostFunctionTypeUploadContractWasm' ? upload.value : undefined);
  const host = op.body.value.hostFunction;
  const full = Operation.invokeHostFunction({ func: host, auth: expectedAuth(step, host) });
  const data = body.ext.value;
  check(data.ext.type === 'v0' && data.resourceFee > 0n && data.resourceFee <= int(a.maxResourceFee) &&
    data.resources.instructions > 0, 'resource budget or restoration differs');
  const expected = new TransactionBuilder(new Account(a.signer, original.sequence), {
    fee: a.maxInclusionFee, networkPassphrase: testnet, sorobanData: data,
  }).setLedgerbounds(Number(a.minLedger), Number(a.maxLedger)).setTimebounds(Number(a.minTime), Number(a.maxTime))
    .addOperation(full).build();
  match(body, expected.toEnvelope().value.tx, 'envelope contract, arguments, auth, fee or bounds differ');
  const hash = new Transaction(envelope, testnet).hash();
  const signer = Keypair.fromPublicKey(a.signer);
  const { hint, signature } = envelope.value.signatures[0];
  check(Buffer.from(hash).toString('hex') === original.hash && Buffer.from(hint.toBytes()).equals(signer.signatureHint()) &&
    signer.verify(hash, signature), 'transaction hash or role signature differs');
  return body;
}

function contractDenial(meta, step) {
  const expected = xdr.ScVal.scvError(xdr.ScError.sceContract(step.denial));
  const id = wire(Address.fromString(step.to).toScAddress().value);
  return meta.diagnosticEvents.some(({ inSuccessfulContractCall, event }) => !inSuccessfulContractCall &&
    event.type.name === 'diagnostic' && event.contractId && wire(event.contractId) === id &&
    event.body.value.topics[0] && wire(event.body.value.topics[0]) === wire(sym('error')) &&
    event.body.value.topics.some(topic => wire(topic) === wire(expected)));
}

function includesOnlyFeeChanges(meta) {
  return [...meta.txChangesBefore, ...meta.txChangesAfter].every(change =>
    ['account', 'ttl'].includes(change.value?.data?.type ?? change.value?.type));
}

function transaction(review, run, step, a, original, raw, byLedger) {
  const tx = reply(raw);
  const header = byLedger.get(tx.ledger);
  check(header && tx.txHash === original.hash && tx.feeBump === false &&
    (tx.status === 'SUCCESS' || tx.status === 'FAILED') && Number.isSafeInteger(tx.applicationOrder) && tx.applicationOrder > 0 &&
    Number.isSafeInteger(tx.ledger) && tx.ledger >= Number(a.minLedger) && tx.ledger < Number(a.maxLedger) &&
    header.close >= int(a.minTime) && header.close <= int(a.maxTime), 'receipt identity, order or bounds differ');
  bound(run, step, header.close, BigInt(tx.ledger));
  const body = verifyEnvelope(review, step, a, original, tx);
  const { feeCharged, result } = canonical(xdr.TransactionResult, tx.resultXdr);
  const meta = canonical(xdr.TransactionMeta, tx.resultMetaXdr);
  check(feeCharged > 0n && feeCharged <= BigInt(body.fee) && meta.type === 'v4' && includesOnlyFeeChanges(meta.value),
    'fee or transaction effects differ');
  const info = { hash: original.hash, obligation: step.id, ledger: tx.ledger, ledgerHash: header.hash,
    close: header.close, order: tx.applicationOrder, fee: String(feeCharged) };
  const op = result.value?.[0];
  if (step.denial) {
    check(tx.status === 'FAILED' && result.type === 'txFailed' && result.value.length === 1 &&
      op?.type === 'opInner' && op.value.type === 'invokeHostFunction' &&
      op.value.value.type === 'invokeHostFunctionTrapped' && meta.value.operations.length === 0 &&
      contractDenial(meta.value, step), 'refusal is not the reviewed contract denial without market effects');
    return { ...info, status: 'denied' };
  }
  const r = meta.value.sorobanMeta?.returnValue;
  const entries = meta.value.operations;
  check(tx.status === 'SUCCESS' && result.type === 'txSuccess' && result.value.length === 1 &&
    op?.type === 'opInner' && op.value.type === 'invokeHostFunction' && op.value.value.type === 'invokeHostFunctionSuccess' &&
    r && entries.length === 1 && entries[0].events.length === 0 &&
    sha256(new xdr.InvokeHostFunctionSuccessPreImage({ returnValue: r, events: entries[0].events }).toXDR()) ===
      Buffer.from(op.value.value.value.toBytes()).toString('hex'), 'retained result, return value or events differ');
  if (step.expected) match(r, step.expected, 'public invocation returned another value');
  return { ...info, status: 'applied', returned: r,
    changes: effects(meta.value, Object.values(run.d.targets).map(o => o.contract), review.wasmHash) };
}

function originalRecords(review, records) {
  check(Array.isArray(records) && records.length <= review.actions.length, 'original records differ');
  const original = records.map((row, i) => {
    check(row?.obligation === review.actions[i].obligation && isHash(row.hash), 'original record identity or order differs');
    int(row.sequence);
    return { obligation: row.obligation, hash: row.hash, sequence: row.sequence };
  });
  check(unique(original.map(r => r.hash)), 'original transaction reused');
  return original;
}

/** The operator's bounded private records identify only original obligations and hashes. */
export function observe(review, records) {
  const blockers = inputsRequired(review);
  if (blockers.length) return { original: [], missing: blockers };
  reviewed(review);
  const original = originalRecords(review, records);
  return { original, missing: review.actions.slice(original.length).map(a => a.obligation) };
}

function applyEvidence(run, review, rows, prior) {
  const state = prior?.state ?? new Map();
  const values = prior?.values ?? new Map();
  let paid = prior?.paid ?? 0n;
  let held = prior?.held ?? 0n;
  const totals = (held, paid) => money({ held: String(held), paid: String(paid), earned: String(paid) });
  const journal = run.d.targets.journal.contract;
  function storage(row, key, value) {
    match(appliedEntry(row.changes, key, row.ledger).value.val, value, 'market state transition differs');
    values.set(wire(key), value);
  }
  for (const [i, step] of run.steps.entries()) {
    const row = rows[i];
    if (row.status === 'denied') continue;
    if (step.kind === 'market-upload') code(appliedEntry(row.changes, codeKey(review.wasmHash), row.ledger), review.wasmHash);
    if (step.kind === 'market-deploy') {
      instance(appliedEntry(row.changes, instanceKey(step.to), row.ledger).value.val, step.args[0], review.wasmHash);
    }
    if (step.fn === 'project_approve') storage(row, storageKey(journal, 'ProjectMarket', step.args[0]), truth());
    if (step.fn === 'quote') check(row.changes.size === 0, 'quote wrote market state');
    if (step.fn === 'clear') {
      for (const order of step.awards) {
        held += int(order.allocation.unit_price) * int(order.allocation.units);
        storage(row, storageKey(step.to, 'Order', u64(order.id)), orderFor(order, 'Reserved'));
      }
      check(held + paid <= int(review.guardedMarkets.projectCap), 'shared project cap exceeded');
      storage(row, storageKey(journal, 'Totals'), totals(held, paid));
    }
    const o = step.order;
    if (!o) continue;
    const key = storageKey(step.to, 'Order', u64(o.id));
    const id = wire(key);
    const times = state.get(id) ?? {};
    if (step.fn === 'dispatch') {
      times.dispatch = row.close;
      times.dispatchHash = row.hash;
      check(!times.settle, 'booking was already settled');
      storage(row, storageKey(journal, 'ProjectClaim', bytes(o.intent)), map({ market: addr(step.to), order: u64(o.id) }));
    }
    if (step.fn === 'expire') times.expiry = int(run.policies.get(step.lane).service.until);
    if (step.fn === 'report') {
      storage(row, storageKey(step.to, 'Report', u64(o.id)), log(o.samples));
      for (const sample of o.samples) storage(row, storageKey(journal, 'ProjectEvent', bytes(sample.event)), truth());
    }
    if (step.orderStatus) {
      const expected = orderFor(o, step.orderStatus, times.dispatch, times.expiry);
      match(row.returned, expected, 'returned order state differs from reviewed allocation');
      storage(row, key, expected);
    } else if (step.fn === 'reconcile') {
      times.settle = row.close;
      match(row.returned, receiptFor(o, row.close), 'reconcile charge or direct counterfactual differs');
      storage(row, key, orderFor(o, 'Settled', times.dispatch, times.expiry, times.settle));
      storage(row, storageKey(journal, 'ProjectConfirmation', bytes(o.confirmation)), truth());
      held -= o.charge + o.returned;
      paid += o.charge;
      storage(row, storageKey(journal, 'Totals'), totals(held, paid));
    }
    state.set(id, times);
  }
  const admission = run.stage === 'admission';
  if (!admission) check(held === 0n, 'outstanding controlled reservations');
  const liability = o => admission ? int(o.allocation.units) * int(o.allocation.unit_price) : 0n;
  const charged = o => admission ? 0n : o.charge;
  for (const plan of run.plans) {
    const marketHeld = plan.orders.reduce((sum, o) => sum + liability(o), 0n);
    const charge = plan.orders.reduce((sum, o) => sum + charged(o), 0n);
    for (const contract of [plan.to, journal]) {
      const key = contract === journal ? storageKey(journal, 'Account', addr(plan.to)) : storageKey(plan.to, 'Totals');
      values.set(wire(key), totals(marketHeld, charge));
    }
    for (const o of plan.orders) {
      values.set(wire(storageKey(plan.to, 'Account', addr(o.buyer))), money({ held: String(liability(o)), paid: String(charged(o)), earned: '0' }));
    }
    for (const offer of plan.offers) {
      const uses = plan.orders.filter(o => o.allocation.inventory === offer.id);
      const sold = uses.reduce((sum, o) => sum + charged(o), 0n);
      const reserved = admission ? uses.reduce((sum, o) => sum + int(o.allocation.units), 0n) : 0n;
      const measured = admission ? 0n : uses.reduce((sum, o) => sum + o.measured, 0n);
      if (!admission && uses.length) {
        values.set(wire(storageKey(plan.to, 'Account', addr(offer.seller))), money({ held: '0', paid: '0', earned: String(sold) }));
      }
      values.set(wire(storageKey(plan.to, 'Inventory', u64(offer.id))), inventory({
        seller: offer.seller, rights: offer.rights, units: offer.units,
        available: String(int(offer.units) - measured - reserved), held: String(reserved), used: String(measured),
      }));
    }
  }
  return { state, values, held, paid };
}

function verifyClosingCut(review, run, values, raw, headers, last) {
  const cut = reply(raw);
  const codeId = wire(codeKey(review.wasmHash));
  const deployments = (run.link?.admitted ?? run).steps.filter(step => step.kind === 'market-deploy');
  const instances = new Map(deployments.map(step => [wire(instanceKey(step.to)), step]));
  check(Number.isSafeInteger(cut.latestLedger) && cut.latestLedger >= last.ledger && headers.has(cut.latestLedger) &&
    Array.isArray(cut.entries) && cut.entries.length === values.size + instances.size + 1, 'closing cut missing or incomplete');
  const seen = new Set();
  for (const row of cut.entries) {
    check(!seen.has(row.key) && Number.isSafeInteger(row.lastModifiedLedgerSeq) &&
      row.lastModifiedLedgerSeq >= Number(review.resetAnchor.ledger) && row.lastModifiedLedgerSeq <= cut.latestLedger &&
      Number.isSafeInteger(row.liveUntilLedgerSeq) && row.liveUntilLedgerSeq >= cut.latestLedger, 'duplicated, pruned or unanchored state entry');
    seen.add(row.key);
    const data = canonical(xdr.LedgerEntryData, row.xdr);
    const key = dataKey(data);
    check(key && wire(key) === row.key, 'ledger entry identity differs');
    if (row.key === codeId) code(data, review.wasmHash);
    else if (instances.has(row.key)) instance(data.value.val, instances.get(row.key).args[0], review.wasmHash);
    else {
      check(values.has(row.key), 'unreviewed entry in closing cut');
      match(data.value.val, values.get(row.key), 'independent closing ledger state differs');
    }
  }
  const header = headers.get(cut.latestLedger);
  return { ledger: cut.latestLedger, hash: header.hash, closeTime: String(header.close), digest: pin(raw) };
}

function computeSamples(plan, booking, observed, meter, instruments) {
  const [order] = plan.orders;
  const seller = plan.offers.find(o => o.id === order.allocation.inventory).seller;
  check(Array.isArray(observed) && observed.length === 2 && observed[0]?.principal === seller &&
    observed[1]?.principal === meter, 'separate supplier and meter observations required');
  const [supplier, observer] = observed;
  check(same([supplier.instrument, observer.instrument], instruments), 'independent compute instruments differ from review');
  let approved;
  for (const stream of observed) {
    check(stream.market === plan.to && stream.intent === order.intent && stream.dispatch === booking.dispatchHash &&
      stream.model === plan.p.service.model && stream.region === plan.p.service.region && stream.from === plan.p.service.from &&
      stream.until === plan.p.service.until && stream.rate === plan.p.service.rate && stream.finished === 'partial' &&
      Array.isArray(stream.readings) && stream.readings.length > 0 && stream.readings.length <= 32,
    'metered compute is not the reserved service');
    let prior = null;
    const samples = stream.readings.map(row => {
      const { at, fromCounter, toCounter } = row;
      const units = positive(toCounter) - int(fromCounter);
      check(units > 0n && (prior === null || fromCounter === prior), 'nonmonotonic measured compute counters');
      prior = toCounter;
      return { at, units: String(units), model: stream.model, region: stream.region,
        event: pin([plan.to, order.intent, booking.dispatchHash, at, fromCounter, toCounter]) };
    });
    if (approved) check(same(samples, approved), 'independent compute counters differ from supplier samples');
    approved = samples;
  }
  return approved;
}

async function qualify(plan, input) {
  check(input?.standings && input.permits?.length === 2 && isHash(input.rulesSha256),
    'pre-service Room standings and two exact service permits required');
  const verifier = await import('../tournament/verify.mjs');
  const report = input.standings;
  verifier.verifyStandings(report);
  check(pin(report.rules) === input.rulesSha256 && report.qualifications?.length === 2 &&
    unique(input.permits.map(permit => permit.id)), 'reviewed rules or qualification roster differs');
  for (const [i, permit] of input.permits.entries()) {
    const offer = plan.offers[i];
    const terms = permit.offer;
    check(permit.kind === 'service' && label(permit.id) && same(permit.qualification, report.qualifications[i]) &&
      same(permit.rules, report.rules) && pin(permit) === offer.rights && terms.marketId === plan.to &&
      String(terms.inventory) === offer.id && String(terms.ask) === offer.ask && String(terms.from) === plan.p.service.from &&
      String(terms.until) === plan.p.service.until && String(terms.expires) === offer.expires &&
      permit.scope === 'one local Beacon seat for one leg; no spend', 'permit is not the reviewed inventory commitment');
  }
  check(input.permits[0].qualification.entry.pin.digest !== input.permits[1].qualification.entry.pin.digest,
    'qualified policies are not distinct reviewed implementations');
  const expectedPool = pin(['Beacon qualified leg', report.rules, 'L', 'free-hold', plan.p.service.from, plan.p.service.until]);
  check(plan.p.service.model === expectedPool && plan.p.service.rate === '1', 'qualified rules, role, window or opponent differ');
  return verifier.verifyServicePlay;
}

async function verifyQualified(plan, states, input, observed, closingTime) {
  check(observed?.standings && observed.permits?.length === 2 && observed.plays?.length === 2 &&
    observed.refusal && isHash(input?.rulesSha256), 'Room competition, permits, plays and refusal required');
  check(same(observed.standings, input.standings) && same(observed.permits, input.permits),
    'Room competition or permits differ from the admission review');
  const verifyServicePlay = await qualify(plan, input);
  const roomIds = new Set(observed.standings.legs.map(leg => leg.roomId));
  const metrics = plan.orders.map((order, i) => {
    const play = observed.plays[i];
    const key = storageKey(plan.to, 'Order', u64(order.id));
    const booking = states.get(wire(key));
    const permit = observed.permits.find(row => String(row.offer.inventory) === order.allocation.inventory);
    check(permit && play?.dispatch === booking.dispatchHash && !roomIds.has(play.capture.leg.roomId), 'Room result is not the unique dispatched booking');
    roomIds.add(play.capture.leg.roomId);
    const { service, leg } = play.capture;
    const started = positive(play.startedAtMs);
    const finished = positive(play.finishedAtMs);
    check(started >= closingTime * 1000n && started < finished && Number(finished - started) >= leg.elapsedMs &&
      finished < minimum(int(plan.p.service.until), int(order.allocation.expires)) * 1000n,
    'Room observation falls outside the dispatched service window');
    check(String(service.order) === order.id && String(service.at) === String(booking.dispatch) &&
      String(service.expires) === order.allocation.expires && String(service.price) === order.allocation.unit_price &&
      service.marketId === plan.to && service.permit === permit.id, 'Room booking, price or allocation differs');
    const metric = verifyServicePlay(permit, play.capture);
    check(metric.status === (i === 0 ? 'completed' : 'timeout') && String(metric.measured) === String(order.measured) &&
      order.confirmation === pin(['controlled Room meter', permit.id, play]), 'observed completion or miss differs from settlement');
    if (i === 0) {
      const final = leg.effects.findLast(effect => effect.seatId === 'L');
      check(leg.handback?.reason === 'completed' && plan.p.service.region === pin(permit) &&
        order.samples[0].event === pin([plan.to, order.id, play.dispatch, final.submissionId]) &&
        int(order.samples[0].at) === int(play.finishedAtMs) / 1000n, 'measured effect, handback or equivalent direct right differs');
    } else check(leg.handoffs[0]?.reason === 'timeout' && order.samples.length === 0, 'miss without observed free fallback');
    return { status: metric.status, attempts: metric.attempts, responseMs: metric.responseMs, handbackMs: metric.handbackMs,
      returned: String(order.returned), charged: String(order.charge), direct: String(order.directCost) };
  });
  const refusal = observed.refusal;
  const [play] = observed.plays;
  const unchanged = { public: play.capture.leg.start, revision: 1, effectIds: [], serviceGeneration: null };
  check(refusal.market === plan.to && refusal.order === plan.orders[0].id && refusal.dispatch === play.dispatch &&
    refusal.layer === 'Room' && refusal.code === 'ineligible' && same(refusal.before, unchanged) && same(refusal.after, unchanged) &&
    refusal.effects?.length === 0 && refusal.permit && !observed.permits.some(p => p.id === refusal.permit.id),
  'ineligible Room permit refusal or unchanged state missing');
  let denied = false;
  try { verifyServicePlay(refusal.permit, play.capture); } catch { denied = true; }
  check(denied, 'substituted permit replay did not refuse');
  return metrics;
}

function held(claim, expected, missing) {
  return { claim, expected, status: 'held', missing };
}

function replayStage(review, run, original, archive, prior) {
  check(archive?.reviewDigest === pin(review), 'independent capture reviewed a different package');
  const boundary = prior && { ledger: prior.closing.ledger, ledgerHash: prior.closing.hash };
  const headers = chain(review, archive, boundary);
  const raw = archive.transactions;
  check(Array.isArray(raw) && raw.length === run.steps.length, 'missing independent transaction receipts');
  const rows = raw.map((entry, i) => transaction(review, run, run.steps[i], review.actions[i], original[i], entry, headers));
  check(rows.every((row, i) => {
    if (i === 0) return !prior || row.ledger > prior.closing.ledger;
    return row.ledger > rows[i - 1].ledger || (row.ledger === rows[i - 1].ledger && row.order > rows[i - 1].order);
  }), 'transactions do not follow reviewed order and checkpoint');
  const replay = applyEvidence(run, review, rows, prior?.replay);
  const closing = verifyClosingCut(review, run, replay.values, archive.closing, headers, rows.at(-1));
  const transactions = rows.map(({ obligation, hash, ledger, ledgerHash, order, fee, status }) =>
    ({ obligation, hash, ledger, ledgerHash, order, fee, status }));
  const dispatches = rows.filter((_, i) => run.steps[i].fn === 'dispatch').map(({ obligation, hash, ledger, ledgerHash, order, close }) =>
    ({ obligation, hash, ledger: String(ledger), ledgerHash, order, closeTime: String(close) }));
  return { replay, closing, dispatches, transactions };
}

const failure = error => error.message.startsWith('Guarded markets: ') ? error.message :
  'independent raw evidence unavailable or inconsistent';

/** Adoption requires the private operator's separate trusted digest over the entire independent archive. */
export async function audit(review, observations, independent) {
  const independentDemand = held('independent-demand', 'consenting independent suppliers, authors and buyer demand',
    'controlled nonredeemable evidence never qualifies as independent demand');
  const scope = 'controlled-nonredeemable';
  const stage = review.guardedMarkets?.stage;
  const claims = [];
  const bookingExpected = 'exact admission and held nonredeemable exposure on the shared journal without principal transfers';
  const settlementExpected = 'exact settlement, bounded fees and no duplicate service or charge';
  const expected = stage === 'admission' ? bookingExpected : settlementExpected;
  if (!independent || observations.missing.length) {
    return { verified: false, scope, stage, claims: [held('market-inclusion', expected,
      observations.missing.length ? observations.missing : 'independent archive missing'), independentDemand] };
  }
  const run = reviewed(review);
  let booking, settlement;
  try {
    if (stage === 'admission') {
      booking = replayStage(review, run, observations.original, independent);
      await qualify(run.plans[1], review.guardedMarkets.qualification);
    } else {
      const { admission, admitted, originals, linked } = run.link;
      check(independent.admission && pin(independent.admission) === linked.archiveDigest, 'original independent admission archive pin differs');
      booking = replayStage(admission, admitted, originals, independent.admission);
      await qualify(admitted.plans[1], admission.guardedMarkets.qualification);
      check(same(booking.dispatches, linked.dispatches) && same(booking.closing, linked.closing),
        'independent dispatch receipts or closing checkpoint differ from the reviewed settlement binding');
    }
  } catch (error) {
    return { verified: false, scope, stage, claims: [held('market-admission', bookingExpected, failure(error)), independentDemand] };
  }
  claims.push({ claim: 'market-admission', expected: bookingExpected, status: 'verified',
    actual: { closing: booking.closing, transactions: booking.transactions, dispatches: booking.dispatches, held: String(booking.replay.held) },
    source: stage === 'admission' ? pin(independent) : run.link.linked.archiveDigest });
  if (stage === 'admission') return { verified: false, scope, stage, claims: [...claims,
    held('market-settlement', settlementExpected, 'admission is not delivery; measured service and separate settlement review required'),
    independentDemand] };
  try {
    settlement = replayStage(review, run, observations.original, independent, booking);
    claims.push({ claim: 'market-settlement', expected: settlementExpected, status: 'verified',
      actual: { closing: settlement.closing, transactions: settlement.transactions }, source: pin(independent) });
  } catch (error) {
    return { verified: false, scope, stage, claims: [...claims, held('market-settlement', settlementExpected, failure(error)), independentDemand] };
  }
  const [compute, qualified] = run.plans;
  const state = settlement.replay.state;
  const { service } = review.guardedMarkets;
  const serviceClaims = [
    ['compute-service', 'measured partial service, released capacity and equal direct terms', () => {
      const order = compute.orders[0];
      const booking = state.get(wire(storageKey(compute.to, 'Order', u64(order.id))));
      const actual = computeSamples(compute, booking, independent.compute, review.roles.meter, run.link.admission.guardedMarkets.computeInstruments);
      check(same(actual, order.samples), 'independent compute readings differ from settled samples');
      return { measured: String(order.measured), reserved: order.allocation.units, charged: String(order.charge),
        returned: String(order.returned), direct: String(order.directCost) };
    }, independent.compute, service.compute],
    ['qualified-service', 'two eligible controlled policy commitments, one completion, one timeout and free fallback',
      () => verifyQualified(qualified, state, run.link.admission.guardedMarkets.qualification, independent.qualified,
        int(booking.closing.closeTime)), independent.qualified, service.qualified],
  ];
  for (const [claim, expectedService, verify, source, reviewedSource] of serviceClaims) {
    try {
      check(source && pin(source) === pin(reviewedSource), 'independent service artifacts differ from the settlement review');
      claims.push({ claim, expected: expectedService, status: 'verified', actual: await verify(), source: pin(source) });
    } catch (error) {
      claims.push(held(claim, expectedService, failure(error)));
    }
  }
  return { verified: claims.every(claim => claim.status === 'verified'), scope, stage, claims: [...claims, independentDemand] };
}
