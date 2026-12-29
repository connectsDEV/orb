import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { xdr } from '@stellar/stellar-sdk';
import { assembleRun, captureStep, checkedLedger, replayFunding, validateDeposits, validateStage } from './capture.mjs';
import { makeCaptureRpc } from './fixtures/capture-rpc.mjs';
import { verifyCapture } from './verify.mjs';

const kinds = ['deposit-a', 'deposit-b', 'release', 'open', 'close'];

async function collect(options, stages = kinds) {
  const fixture = makeCaptureRpc(options);
  const captures = {};
  for (const kind of stages) {
    captures[kind] = await captureStep(fixture.requestFor(kind), fixture.config.pins, kind, fixture.hashes[kind]);
  }
  return {...fixture, captures};
}

test('live-shaped capture independently replays two routed credits and only A’s release', async () => {
  const {config, captures} = await collect(undefined, kinds.slice(0, 3));
  const deposits = validateDeposits(config, captures);
  assert.deepEqual(deposits.map(t => [t.routeId, t.amountStroops]), [['1', '1000'], ['18446744073709551615', '1000']]);
  assert.deepEqual(replayFunding(config, captures), {
    label: 'Funding only — no model, game or settlement proof.',
    campaigns: [
      {campaignId:config.routes[0].campaignId, routeId:'1', creditedStroops:'1000', releasedStroops:'100', releasableStroops:'900'},
      {campaignId:config.routes[1].campaignId, routeId:'18446744073709551615', creditedStroops:'1000', releasedStroops:'0', releasableStroops:'1000'},
    ],
  });
  assert.equal(captures.release.transaction.feeStroops, '1000100');
  assert.equal(captures.release.chain.evidenceLedger, '92');
  assert.equal(captures.release.entries.length, 3);
});

test('opening state is captured separately and XLM filtering leaves the refund at unfiltered index 3', async () => {
  const {config, captures, hashes, requestFor} = await collect();
  assert.equal(await checkedLedger(requestFor('close'), config.pins), 94);
  assert.equal(captures.open.entries.length, 6);
  assert.equal(captures.close.entries.length, 6);
  assert.deepEqual(captures.close.coordinates.map(({eventId, eventIndex}) => [eventId, eventIndex]), [
    ['0000000403726929920-0000000000', 0],
    ['0000000403726929920-0000000003', 3],
  ]);
  assert.throws(() => validateStage(config, 'close', {...captures.close, entries:captures.open.entries}), /snapshot|entry/i);
  await assert.rejects(captureStep(requestFor('close'), config.pins, 'open', hashes.open), /snapshot|entry/i);
});

test('deposits must be distinct, ordered by route, actually approved, and receiver storage must match both routes', async () => {
  const {config, captures} = await collect(undefined, kinds.slice(0, 3));
  const a = captures['deposit-a'], b = captures['deposit-b'];
  assert.throws(() => validateDeposits(config, {'deposit-a':b, 'deposit-b':a}), /deposit/i);
  assert.throws(() => validateDeposits(config, {'deposit-a':a, 'deposit-b':a}), /distinct/i);
  assert.throws(() => validateDeposits({...config, allowedSources:[config.pins.authority]}, captures), /deposit/i);
  assert.throws(() => validateDeposits({...config, depositStroops:'999'}, captures), /deposit/i);
  const routes = [config.routes[0], {...config.routes[1], treasury:config.pins.recipient}];
  assert.throws(() => validateDeposits({...config, routes}, captures), /treasury/i);
  assert.throws(() => validateStage({...config, routes}, 'release', captures.release), /treasury/i);
  assert.throws(() => replayFunding(config, {...captures, release:undefined}), /capture/i);
});

for (const [label, method, alter, reason] of [
  ['wrong network', 'getNetwork', r => ({...r, passphrase:'other'}), /network/i],
  ['unhealthy', 'getHealth', r => ({...r, status:'unhealthy'}), /health/i],
  ['changed reset anchor', 'getLedgers', r => ({...r, ledgers:r.ledgers.map(l => ({...l, hash:'00'.repeat(32)}))}), /reset/i],
  ['out of epoch', 'getTransaction', r => ({...r, ledger:0}), /ledger/i],
  ['failed transaction', 'getTransaction', r => ({...r, status:'FAILED'}), /transaction/i],
  ['fee bump', 'getTransaction', r => ({...r, feeBump:true}), /transaction/i],
  ['different transaction', 'getTransaction', r => ({...r, txHash:'00'.repeat(32)}), /transaction/i],
  ['wrong event index', 'getEvents', r => ({...r, events:r.events.map(e => ({...e, id:e.id.replace(/\d{10}$/, '0000000009')}))}), /event/i],
  ['wrong transaction position', 'getEvents', r => ({...r, events:r.events.map(e => ({...e, transactionIndex:2}))}), /event/i],
  ['wrong event ledger', 'getEvents', r => ({...r, events:r.events.map(e => ({...e, ledger:e.ledger + 1}))}), /event/i],
  ['wrong event contract', 'getEvents', r => ({...r, events:r.events.map(e => ({...e, contractId:'wrong'}))}), /event/i],
  ['wrong event topic', 'getEvents', r => ({...r, events:r.events.map(e => ({...e, topic:e.topic.slice(1)}))}), /event/i],
  ['wrong event value', 'getEvents', r => ({...r, events:r.events.map(e => ({...e, value:e.topic[0]}))}), /event/i],
  ['duplicate event', 'getEvents', r => ({...r, events:[...r.events, ...r.events]}), /event/i],
  ['additional unaccounted transfer', 'getEvents', r => ({...r, events:[...r.events,
    {...r.events[0], id:r.events[0].id.replace(/\d{10}$/, '0000000009')}]}), /event/i],
  ['saturated history', 'getEvents', r => ({...r, events:Array(10000).fill(r.events[0])}), /saturated/i],
  ['out-of-retention events', 'getEvents', (r, p) => ({...r, oldestLedger:p.startLedger + 1}), /event/i],
  ['missing ledger entry', 'getLedgerEntries', r => ({...r, entries:r.entries.slice(1)}), /entries|entry/i],
  ['duplicate ledger entry', 'getLedgerEntries', r => ({...r, entries:[r.entries[0], r.entries[0]]}), /entries|entry/i],
  ['extra ledger entry', 'getLedgerEntries', r => ({...r, entries:[...r.entries, {...r.entries[0], key:'AAAAAA=='}]}), /entries|entry/i],
  ['wrong Wasm bytes under the pinned ledger key', 'getLedgerEntries', r => ({
    ...r, entries:r.entries.map(row => {
      const data = xdr.LedgerEntryData.fromXDR(row.xdr, 'base64');
      if (data.type !== 'contractCode') return row;
      const {ext, hash, code} = data.value;
      const changed = Buffer.from(code);
      changed[changed.length - 1] ^= 1;
      const entry = xdr.LedgerEntryData.contractCode(new xdr.ContractCodeEntry({ext, hash, code:changed}));
      return {...row, xdr:entry.toXDR('base64')};
    }),
  }), /code bytes/i],
  ['stale ledger entries', 'getLedgerEntries', r => ({...r, latestLedger:r.latestLedger - 1}), /ledger/i],
  ['future entry modification', 'getLedgerEntries', r => ({...r, entries:r.entries.map(e => ({...e, lastModifiedLedgerSeq:r.latestLedger + 1}))}), /entry/i],
]) {
  test(`collector rejects ${label} before returning a capture`, async () => {
    await assert.rejects(collect({overrides:{[method]:alter}}, ['deposit-a']), reason);
  });
}

test('release snapshot must include the marker created by that invocation', async () => {
  const {config, captures} = await collect(undefined, ['release']);
  const release = captures.release;
  const entries = release.entries.map(e => e.lastModifiedLedger === '92' ? {...e, lastModifiedLedger:'91'} : e);
  assert.throws(() => validateStage(config, 'release', {...release, entries}), /snapshot|change/i);
});

test('delayed close holds the full pinned balance until an effective treasury refund', async () => {
  const {config, captures} = await collect({settlement:'delayed'}, ['open', 'close_start', 'refund']);
  assert.equal(captures.close_start.coordinates.length, 0);
  assert.equal(validateStage(config, 'close_start', captures.close_start).effectiveAt, 144);
  const refund = validateStage(config, 'refund', captures.refund).transfer;
  assert.equal(refund.to, config.pins.treasury);
  assert.equal(refund.amountStroops, '100');
  assert.throws(() => validateStage(config, 'close_start', {
    ...captures.close_start, entries:captures.refund.entries,
  }), /snapshot|balance|entry/i);
});

async function bundleInputs(settlement) {
  const {run, config, captures} = await collect({settlement}, settlement === 'separate-refund' ? [...kinds, 'refund'] : kinds);
  const {origin:gatewayOrigin, measurements} = run.gateway;
  const {origin:operatorOrigin, tariffVersion, actions, attempts, decisions, receipts, authorizations} = run.operator;
  return {
    config:{...config, purpose:'match', seatId:'ship-beacon', candidateRevision:run.manifest.candidateRevision},
    captures,
    meterEvidence:{gateway:{origin:gatewayOrigin, measurements},
      operator:{origin:operatorOrigin, tariffVersion, actions, attempts, decisions, receipts, authorizations}},
    source:'synthetic', capturedAt:run.manifest.capturedAt,
    inputs:{'crew-lock':'1'.repeat(64), 'game-harness':'2'.repeat(64), 'operator-config':'3'.repeat(64)},
  };
}

for (const settlement of ['immediate', 'separate-refund']) {
  test(`assemble and independently verify the same synthetic ballot with ${settlement} settlement`, async () => {
    const input = await bundleInputs(settlement);
    const run = assembleRun(input);
    const {run:verified, balance} = verifyCapture(Buffer.from(JSON.stringify(run)));
    assert.equal(verified.manifest.mode, 'synthetic');
    assert.deepEqual([verified.ledger.origin, verified.gateway.origin, verified.operator.origin],
      ['synthetic', 'synthetic', 'synthetic']);
    assert.equal(balance.authorized, 37n);
    assert.equal(balance.refund, 63n);
    assert.deepEqual(verified.operator.actions[0], input.meterEvidence.operator.actions[0]);
    assert.equal(verified.operator.decisions[0].seatId, input.meterEvidence.operator.decisions[0].seatId);
    assert.ok(!JSON.stringify(verified).includes(input.config.seatId));
    const digestOf = section => createHash('sha256').update(JSON.stringify(section)).digest('hex');
    const pins = Object.fromEntries(verified.manifest.inputs.map(({kind, sha256}) => [kind, sha256]));
    assert.deepEqual(pins, {...input.inputs, 'ledger-capture':digestOf(verified.ledger),
      'gateway-report':digestOf(verified.gateway), 'operator-record':digestOf(verified.operator)});
    const {accounting} = verified.operator;
    assert.equal(accounting.closeTransactionHash, input.captures.close.transaction.hash);
    assert.equal(accounting.movements[2].evidence.transactionHash,
      (input.captures.refund ?? input.captures.close).transaction.hash);
  });
}

test('a pending close snapshot cannot already include the separate refund ledger', async () => {
  const input = await bundleInputs('separate-refund');
  const {close,refund} = input.captures;
  close.chain.evidenceLedger = refund.chain.evidenceLedger;
  close.chain.evidenceLedgerHash = refund.chain.evidenceLedgerHash;
  assert.throws(() => assembleRun(input), /out of order/);
});

test('assembly refuses missing settlement, missing or swapped action, and mixed provenance', async () => {
  const input = await bundleInputs('separate-refund');
  assert.throws(() => assembleRun({...input, captures:{...input.captures, refund:undefined}}), /remainder|return/i);
  assert.throws(() => assembleRun({...input, config:{...input.config, purpose:'meter'}}), /match/i);
  assert.throws(() => assembleRun({...input, source:'stellar-rpc'}), /source/i);
  input.meterEvidence.operator.actions[0].receiptId = '9'.repeat(32);
  assert.throws(() => assembleRun(input), /action/i);
  input.meterEvidence.operator.actions.length = 0;
  assert.throws(() => assembleRun(input), /decision chain/i);
});
