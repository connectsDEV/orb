import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import { CampaignBook } from './campaign.mjs';

const account = letter => `G${letter.repeat(55)}`;
const contract = letter => `C${letter.repeat(55)}`;
const hash = n => n.toString(16).padStart(64, '0');
const resetAnchor = { ledger: '10', ledgerHash: hash(100) };
const routes = [
  { campaignId: 'first', routeId: '0', treasury: account('D') },
  { campaignId: 'second', routeId: '18446744073709551615', treasury: account('E') },
];
const config = {
  networkPassphrase: 'Test SDF Network ; September 2015', resetAnchor, xlmSac: contract('A'),
  receivingContract: contract('B'), allowedSources: [account('C')], routes,
};
const channel = contract('F');
const large = '170141183460469231731687303715884105727';
const releaseId = '00000000000000000000000000000001';

// Precisely the operator-side decoder output, not campaign assertions or evidence input records.
function transfer(overrides = {}) {
  return {
    transactionHash: hash(1), eventId: '100-0', scope: 'operation', operationIndex: 0, eventIndex: 0,
    ledger: '21', from: config.allowedSources[0], to: config.receivingContract, asset: config.xlmSac,
    amountStroops: '1000', routeId: '0', networkPassphrase: config.networkPassphrase,
    resetAnchor, successful: true, ...overrides,
  };
}

function secondDeposit() {
  return transfer({ eventId: '100-1', eventIndex: 1, routeId: routes[1].routeId });
}

function release(overrides = {}) {
  return transfer({
    transactionHash: hash(2), eventId: '200-0', ledger: '22', from: config.receivingContract,
    to: routes[0].treasury, routeId: null, amountStroops: '100', ...overrides,
  });
}

function refund(overrides = {}) {
  return transfer({
    transactionHash: hash(3), eventId: '300-0', ledger: '23', from: channel,
    to: routes[0].treasury, routeId: null, amountStroops: '63', ...overrides,
  });
}

function releaseRequest(overrides = {}) {
  return { releaseId, campaignId: 'first', amountStroops: '100', ...overrides };
}

function database(t) {
  const dir = mkdtempSync(join(tmpdir(), 'bagle-campaign-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'campaign.sqlite');
}

function totals(creditedStroops, availableStroops, reservedStroops = '0', releasedStroops = '0', spentStroops = '0', stopped = false,
  treasuryHeldStroops = '0', releasableStroops = availableStroops) {
  return {
    creditedStroops, availableStroops, releasableStroops, treasuryHeldStroops, reservedStroops, releasedStroops, spentStroops, stopped,
  };
}

test('equal, reordered deposits in one transaction remain isolated across restart and exact replay', t => {
  const path = database(t);
  const deposit = transfer({ amountStroops: large });
  const second = { ...secondDeposit(), amountStroops: large };
  {
    using book = new CampaignBook(path, config);
    assert.equal(book.credit(second).campaignId, 'second');
    assert.equal(book.credit({ ...deposit, campaignId: 'second' }).campaignId, 'first');
  }
  {
    using book = new CampaignBook(path, { ...config, routes: [...routes].reverse() });
    assert.equal(book.credit(deposit).applied, false);
    assert.equal(book.credit(second).applied, false);
    assert.throws(() => book.credit({ ...deposit, eventId: 'other-event-id' }), /coordinates/);
    assert.throws(() => book.credit({ ...second, transactionHash: hash(999) }), /event identity/);
    assert.equal(book.credit(transfer({ eventId: '100-2', scope: 'transaction', operationIndex: null, amountStroops: '1' })).applied, true);
    assert.throws(() => book.credit(transfer({ eventId: '100-3', scope: 'transaction', operationIndex: null })), /coordinates/);
    assert.deepEqual(book.balance('first'), totals('170141183460469231731687303715884105728', '170141183460469231731687303715884105728'));
    assert.deepEqual(book.balance('second'), totals(large, large));
  }
});

test('only successful testnet XLM SAC transfers with permitted senders, receiving contract and routes create credit', () => {
  using book = new CampaignBook(':memory:', config);
  for (const invalid of [
    { successful: false }, { networkPassphrase: 'Public Global Stellar Network ; September 2015' },
    { resetAnchor: { ...resetAnchor, ledger: '11' } }, { ledger: '9' },
    { asset: contract('Z') }, { from: account('Z') }, { to: contract('Z') },
    { routeId: '1' }, { routeId: null }, { routeId: 0 }, { routeId: '00' }, { routeId: '18446744073709551616' },
    { amountStroops: '0' }, { amountStroops: '-1000' }, { amountStroops: '1\n' }, { amountStroops: 1000 },
    { amountStroops: '170141183460469231731687303715884105728' },
    { operationIndex: null }, { scope: 'transaction' }, { eventIndex: -1 }, { transactionHash: 'not-a-hash' },
  ]) {
    assert.throws(() => book.credit(transfer(invalid)), Error, JSON.stringify(invalid));
  }
  assert.deepEqual(book.balance('first'), totals('0', '0'));
  assert.deepEqual(book.balance('second'), totals('0', '0'));
  assert.equal(book.credit(transfer()).applied, true);
});

test('a reset with the same network and anchor ledger cannot replay or inherit any prior credit', t => {
  const path = database(t);
  using first = new CampaignBook(path, config);
  first.credit(transfer());
  first.reserveRelease(releaseRequest());
  assert.throws(() => new CampaignBook(path, { ...config, allowedSources: [account('Z')] }), /pinned epoch/);
  const nextAnchor = { ...resetAnchor, ledgerHash: hash(101) };
  using next = new CampaignBook(path, { ...config, resetAnchor: nextAnchor });
  assert.deepEqual(next.balance('first'), totals('0', '0'));
  assert.throws(() => next.credit(transfer()), /different testnet reset/);
  assert.throws(() => next.confirmRelease(releaseId, release()), /Unknown release ID/);
  assert.equal(next.credit(transfer({ resetAnchor: nextAnchor })).applied, true);
  assert.deepEqual(next.balance('first'), totals('1000', '1000'));
  assert.deepEqual(first.balance('first'), totals('1000', '900', '100'));
});

test('competing SQLite writers cannot double-credit or over-reserve a campaign', async t => {
  const path = database(t);
  using book = new CampaignBook(path, config);
  const barrier = new Int32Array(new SharedArrayBuffer(4));
  const source = `
    import { parentPort, workerData } from 'node:worker_threads';
    import { CampaignBook } from ${JSON.stringify(new URL('./campaign.mjs', import.meta.url).href)};
    const { path, config, barrier, deposit, request } = workerData;
    using book = new CampaignBook(path, config);
    if (Atomics.add(barrier, 0, 1) === 0) {
      if (Atomics.wait(barrier, 0, 1, 5000) === 'timed-out') throw new Error('Other writer did not arrive');
    } else {
      Atomics.notify(barrier, 0);
    }
    const credit = book.credit(deposit);
    let reserved;
    try {
      reserved = book.reserveRelease(request).applied;
    } catch (error) {
      if (!error.message.includes('Insufficient campaign credit')) throw error;
      reserved = false;
    }
    parentPort.postMessage({ credited: credit.applied, reserved });
  `;
  const url = new URL(`data:text/javascript,${encodeURIComponent(source)}`);
  const run = id => new Promise((resolve, reject) => {
    const worker = new Worker(url, {
      workerData: { path, config, barrier, deposit: transfer(), request: releaseRequest({ releaseId: id, amountStroops: '700' }) },
    });
    let result;
    worker.once('message', message => { result = message; });
    worker.once('error', reject);
    worker.once('exit', code => {
      if (code === 0 && result) resolve(result);
      else reject(new Error(`Writer exited without a result: ${code}`));
    });
  });
  const results = await Promise.all([run('race-one'), run('race-two')]);
  assert.equal(results.filter(result => result.credited).length, 1);
  assert.equal(results.filter(result => result.reserved).length, 1);
  assert.deepEqual(book.balance('first'), totals('1000', '300', '700'));
});

test('reservation, release and positive return conserve credit exactly once across restart', t => {
  const path = database(t);
  const settlement = { channel, paidStroops: '37', returnedStroops: '63', transfer: refund() };
  {
    using book = new CampaignBook(path, config);
    book.credit(transfer());
    book.credit(secondDeposit());
    const reserved = book.reserveRelease(releaseRequest());
    assert.equal(reserved.applied, true);
    assert.equal(reserved.from, config.receivingContract);
    assert.equal(reserved.to, routes[0].treasury);
    assert.equal(reserved.asset, config.xlmSac);
    assert.deepEqual(book.balance('first'), totals('1000', '900', '100'));
    assert.equal(book.reserveRelease(releaseRequest()).applied, false);
    assert.throws(() => book.reserveRelease(releaseRequest({ campaignId: 'second' })), /different campaign/);
    assert.throws(() => book.reserveRelease(releaseRequest({ releaseId: 'overdraft', amountStroops: '901' })), /Insufficient/);
    assert.throws(() => book.reconcileReturn(releaseId, settlement), /confirmed/);
  }
  {
    using book = new CampaignBook(path, config);
    assert.equal(book.confirmRelease(releaseId, release()).state, 'released');
    assert.equal(book.confirmRelease(releaseId, release()).applied, false);
    assert.throws(() => book.reconcileReturn(releaseId, { ...settlement, transfer: null }), /pending/);
    assert.deepEqual(book.balance('first'), totals('1000', '900', '0', '100'));
    assert.equal(book.reconcileReturn(releaseId, settlement).state, 'reconciled');
  }
  {
    using book = new CampaignBook(path, config);
    assert.equal(book.confirmRelease(releaseId, release()).applied, false);
    assert.equal(book.reconcileReturn(releaseId, settlement).applied, false);
    assert.deepEqual(book.balance('first'), totals('1000', '963', '0', '0', '37', false, '63', '900'));
    assert.deepEqual(book.balance('second'), totals('1000', '1000'));
  }
});

test('treasury refunds do not fund receiver releases across restarts and separate allocations', t => {
  const path = database(t);
  const firstSettlement = { channel, paidStroops: '37', returnedStroops: '63', transfer: refund() };
  const secondSettlement = { channel, paidStroops: '12', returnedStroops: '8',
    transfer: refund({ eventId: '301-0', transactionHash: hash(6), ledger: '26', amountStroops: '8' }) };
  {
    using book = new CampaignBook(path, config);
    book.credit(transfer({ amountStroops: '100' }));
    book.credit({ ...secondDeposit(), amountStroops: '100' });
    book.reserveRelease(releaseRequest());
    book.confirmRelease(releaseId, release());
    book.reconcileReturn(releaseId, firstSettlement);
    assert.throws(() => book.reserveRelease(releaseRequest({ releaseId: 'try-refund', amountStroops: '63' })), /Insufficient/);
  }
  {
    using book = new CampaignBook(path, config);
    assert.throws(() => book.reserveRelease(releaseRequest({ releaseId: 'try-refund', amountStroops: '1' })), /Insufficient/);
    assert.deepEqual(book.balance('first'), totals('100', '63', '0', '0', '37', false, '63', '0'));
    assert.deepEqual(book.balance('second'), totals('100', '100'));

    book.credit(transfer({ eventId: '400-0', transactionHash: hash(4), ledger: '24', amountStroops: '50' }));
    assert.throws(() => book.reserveRelease(releaseRequest({ releaseId: 'try-refund', amountStroops: '51' })), /Insufficient/);
    book.reserveRelease(releaseRequest({ releaseId: 'next', amountStroops: '20' }));
    book.confirmRelease('next', release({ eventId: '500-0', transactionHash: hash(5), ledger: '25', amountStroops: '20' }));
    book.reconcileReturn('next', secondSettlement);
    assert.deepEqual(book.balance('first'), totals('150', '101', '0', '0', '49', false, '71', '30'));
    book.reserveRelease(releaseRequest({ releaseId: 'last', amountStroops: '30' }));
  }
  {
    using book = new CampaignBook(path, config);
    assert.equal(book.reconcileReturn('next', secondSettlement).applied, false);
    assert.deepEqual(book.balance('first'), totals('150', '71', '30', '0', '49', false, '71', '0'));
    assert.throws(() => book.reserveRelease(releaseRequest({ releaseId: 'try-refund', amountStroops: '1' })), /Insufficient/);
    assert.deepEqual(book.balance('second'), totals('100', '100'));
    const reserved = book.reserveRelease(releaseRequest({ releaseId: 'isolated', campaignId: 'second' }));
    assert.equal(reserved.amountStroops, '100');
    assert.equal(reserved.to, routes[1].treasury);
    assert.deepEqual(book.balance('second'), totals('100', '0', '100'));
  }
});

test('zero return is reconciled without a refund transfer and restores no credit', () => {
  using book = new CampaignBook(':memory:', config);
  book.credit(transfer());
  book.reserveRelease(releaseRequest());
  book.confirmRelease(releaseId, release());
  const settled = { channel, paidStroops: '100', returnedStroops: '0', transfer: null };
  assert.equal(book.reconcileReturn(releaseId, settled).applied, true);
  assert.equal(book.reconcileReturn(releaseId, settled).applied, false);
  assert.deepEqual(book.balance('first'), totals('1000', '900', '0', '0', '100'));
});

test('wrong release destination stops only the implicated campaign, durably', t => {
  const path = database(t);
  {
    using book = new CampaignBook(path, config);
    book.credit(transfer());
    book.credit(secondDeposit());
    book.reserveRelease(releaseRequest());
    assert.throws(() => book.confirmRelease(releaseId, release({ to: routes[1].treasury })), /Campaign stopped/);
  }
  {
    using book = new CampaignBook(path, config);
    assert.throws(() => book.confirmRelease(releaseId, release()), /Campaign stopped/);
    assert.throws(() => book.reserveRelease(releaseRequest({ releaseId: 'next' })), /Campaign stopped/);
    assert.deepEqual(book.balance('first'), totals('1000', '900', '100', '0', '0', true));
    assert.equal(book.reserveRelease(releaseRequest({ releaseId: 'isolated', campaignId: 'second' })).applied, true);
    assert.deepEqual(book.balance('second'), totals('1000', '900', '100'));
  }
});

test('a return event cannot restore credit to two allocations, even if the amount and treasury match', () => {
  using book = new CampaignBook(':memory:', config);
  book.credit(transfer());
  book.reserveRelease(releaseRequest());
  book.reserveRelease(releaseRequest({ releaseId: 'next' }));
  book.confirmRelease(releaseId, release());
  book.confirmRelease('next', release({ eventId: '200-1', eventIndex: 1 }));
  const settled = { channel, paidStroops: '37', returnedStroops: '63', transfer: refund() };
  book.reconcileReturn(releaseId, settled);
  assert.throws(() => book.reconcileReturn('next', settled), /Campaign stopped.*event identity/);
  assert.deepEqual(book.balance('first'), totals('1000', '863', '0', '100', '37', true, '63', '800'));
});
