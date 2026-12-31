import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { openWalletPreflight } from './operator.mjs';
import { OZ_COMMIT, SDK_COMMIT } from './policy.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
const start = Date.UTC(2100, 0, 1);
const scopeExpiry = start + 1000;
// Structural policy vectors only: no usable addresses, keys, or ledger data.
const holderAddress = 'G' + 'A'.repeat(54) + 'B';
const otherHolder = 'G' + 'B'.repeat(55);
const holderScope = {
  format: 'bagle-wallet-scope/1', fixture: 'operator-vector', review: 'synthetic-review',
  sdkCommit: SDK_COMMIT, protocolCommit: OZ_COMMIT, captureSha256: digest('synthetic capture reference'),
  role: 'holder', holder: holderAddress,
  holders: [{ address: holderAddress, consent: 'consent-a' }, { address: otherHolder, consent: 'consent-b' }],
  token: 'C' + 'C'.repeat(55), auditor: { registry: 'C' + 'D'.repeat(55), id: 7, publicKey: 'ab'.repeat(64) },
  fromLedger: 18, throughLedger: 20, expiresAt: scopeExpiry,
};

function approved(scope) {
  const scopeBytes = Buffer.from(JSON.stringify(scope));
  return { scopeBytes, approvedScopeDigest: digest(scopeBytes) };
}

function request(id, overrides = {}) {
  return {
    grantId: `grant:${id}`, obligation: `obligation:${id}`, operation: digest(`synthetic terms ${id}`),
    artifact: digest(`synthetic artifact ${id}`), recipient: otherHolder, units: '3', fees: '1',
    expiresAt: start + 500, ...overrides,
  };
}

function fixture(t, limits = { units: '30', fees: '12' }) {
  const directory = mkdtempSync(join(tmpdir(), 'wallet-preflight-'));
  const principals = Object.fromEntries(['owner', 'holder', 'operator', 'observer'].map(role => [role, { role }]));
  const config = { path: join(directory, 'preflight.sqlite'), ...approved(holderScope), principals, limits };
  let book;
  let now = start;
  const open = overrides => openWalletPreflight({ ...config, clock: () => now, ...overrides });
  t.after(() => {
    book?.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    config, principals, open,
    advanceTo: time => { now = time; },
    reopen: async () => {
      book?.close();
      book = undefined;
      book = await open();
      return book;
    },
  };
}

function inspect(book, actor, changes = {}) {
  assert.deepEqual(book.inspect(actor), {
    activation: 'held', stopped: false, reserved: 0, unknown: 0, units: '0', fees: '0', ...changes,
  });
}

function reserve(book, { owner, holder }, terms) {
  const { binding } = book.grant(owner, terms);
  assert.deepEqual(book.reserve(holder, terms), { binding, phase: 'reserved' });
  return binding;
}

function evidence(terms, binding, outcome = 'not-applied') {
  return { obligation: terms.obligation, binding, outcome, evidence: digest(`independent observation of ${terms.obligation}`) };
}

async function raceReservations(config, candidates) {
  const gate = new Int32Array(new SharedArrayBuffer(4));
  const workers = [];
  try {
    for (const terms of candidates) {
      workers.push(new Worker(new URL(import.meta.url), { workerData: { config, terms, gate } }));
    }
    assert.deepEqual(await Promise.all(workers.map(worker => once(worker, 'message'))), [['ready'], ['ready']]);
    const replies = workers.map(worker => once(worker, 'message'));
    const exits = workers.map(worker => once(worker, 'exit'));
    Atomics.store(gate, 0, 1);
    Atomics.notify(gate, 0);
    const results = (await Promise.all(replies)).map(([result]) => result);
    assert.deepEqual(await Promise.all(exits), [[0], [0]]);
    return results;
  } finally {
    await Promise.all(workers.map(worker => worker.terminate()));
  }
}

if (!isMainThread) {
  const { config, terms, gate } = workerData;
  const book = await openWalletPreflight({ ...config, clock: () => start });
  try {
    parentPort.postMessage('ready');
    if (Atomics.wait(gate, 0, 0, 5000) === 'timed-out') throw new Error('Reservation writers did not reach the barrier');
    let receipt;
    try {
      receipt = book.reserve(config.principals.holder, terms);
    } catch {
      receipt = null;
    }
    parentPort.postMessage(receipt);
  } finally {
    book.close();
  }
} else {
  test('only a digest-approved holder scope and its original ceilings can open the same journal', async t => {
    const f = fixture(t);
    const { principals, open } = f;
    const { holder, ...auditor } = holderScope;
    const swapped = approved({ ...holderScope, holder: otherHolder });
    await assert.rejects(() => open({ scopeBytes: swapped.scopeBytes }));
    await assert.rejects(() => open(approved({ ...auditor, role: 'auditor' })));
    await assert.rejects(() => open({
      ...approved({ ...holderScope, expiresAt: Date.UTC(2000, 0, 1) }),
      clock: () => Date.UTC(1999, 0, 1),
    }));
    await assert.rejects(() => open({ path: ':memory:' }));
    await assert.rejects(() => open({ principals: { ...principals, observer: principals.operator } }));
    await assert.rejects(() => open({ principals: { ...principals, delegate: {} } }));
    await assert.rejects(() => open({ principals: { ...principals, owner: 'owner' } }));
    for (const limits of [
      { units: '0', fees: '12' }, { units: '30', fees: '012' }, { units: '9223372036854775808', fees: '12' },
      { units: '30', fees: '12', override: true },
    ]) {
      await assert.rejects(() => open({ limits }));
    }
    const book = await f.reopen();
    reserve(book, principals, request('bound'));
    await assert.rejects(() => open(swapped));
    await assert.rejects(() => open({ limits: { units: '31', fees: '12' } }));
    await assert.rejects(() => open({ limits: { units: '30', fees: '11' } }));
    inspect(await f.reopen(), principals.operator, { reserved: 1, units: '3', fees: '1' });
  });

  test('copying a principal or acting in another role cannot advance or observe a handoff', async t => {
    const f = fixture(t);
    const { owner, holder, operator, observer } = f.principals;
    const book = await f.reopen();
    const terms = request('roles');
    assert.throws(() => book.grant({ ...owner }, terms));
    assert.throws(() => book.grant(holder, terms));
    const { binding } = book.grant(owner, terms);
    assert.throws(() => book.reserve(owner, terms));
    assert.throws(() => book.reserve({ ...holder }, terms));
    assert.deepEqual(book.reserve(holder, terms), { binding, phase: 'reserved' });
    assert.throws(() => book.begin(holder, terms));
    assert.throws(() => book.begin({ ...operator }, terms));
    assert.deepEqual(book.begin(operator, terms), { binding, phase: 'unknown' });
    const report = evidence(terms, binding);
    assert.throws(() => book.reconcile(operator, report));
    assert.throws(() => book.reconcile({ ...observer }, report));
    assert.throws(() => book.stop(operator));
    assert.throws(() => book.stop(observer));
    assert.throws(() => book.inspect(holder));
    assert.throws(() => book.inspect({ ...observer }));
    inspect(book, observer, { unknown: 1, units: '3', fees: '1' });
    book.reconcile(observer, report);
    inspect(book, operator, { units: '3', fees: '1' });
  });

  test('a handoff binds the same exact authorized terms at proposal, reservation, and issuance', async t => {
    const f = fixture(t);
    const { owner, holder, operator, observer } = f.principals;
    const book = await f.reopen();
    const terms = request('exact');
    const inheritedFee = { ...terms };
    delete inheritedFee.fees;
    Object.setPrototypeOf(inheritedFee, { fees: terms.fees });
    for (const invalid of [
      { ...terms, grantId: 'grant / invalid' }, { ...terms, obligation: 'x'.repeat(101) },
      { ...terms, operation: 'synthetic transfer terms' }, { ...terms, artifact: 'A'.repeat(64) },
      { ...terms, artifact: terms.operation }, { ...terms, recipient: holderAddress },
      { ...terms, recipient: 'G' + 'E'.repeat(55) }, { ...terms, units: '0' }, { ...terms, units: '03' },
      { ...terms, units: 3 }, { ...terms, units: '9223372036854775808' }, { ...terms, fees: '-1' },
      { ...terms, fees: '01' }, { ...terms, expiresAt: `${terms.expiresAt}` },
      { ...terms, expiresAt: scopeExpiry + 1 }, { ...terms, activation: 'live' }, inheritedFee,
    ]) {
      assert.throws(() => book.grant(owner, invalid));
    }
    assert.throws(() => book.reserve(holder, terms));
    const proposal = book.grant(owner, terms);
    assert.match(proposal.binding, /^[a-f0-9]{64}$/);
    assert.deepEqual(proposal, { binding: proposal.binding, phase: 'proposed' });
    assert.throws(() => book.begin(operator, terms));
    inspect(book, observer);
    const changes = {
      grantId: 'grant:other', obligation: 'obligation:other', operation: digest('other terms'),
      artifact: digest('other artifact'), recipient: holderAddress, units: '4', fees: '2', expiresAt: terms.expiresAt + 1,
    };
    assert.throws(() => book.grant(owner, { ...terms, operation: changes.operation }));
    const reordered = Object.fromEntries(Object.entries(terms).reverse());
    for (const [key, value] of Object.entries(changes)) {
      assert.throws(() => book.reserve(holder, { ...terms, [key]: value }));
    }
    assert.deepEqual(book.reserve(holder, reordered), { binding: proposal.binding, phase: 'reserved' });
    for (const [key, value] of Object.entries(changes)) {
      assert.throws(() => book.begin(operator, { ...terms, [key]: value }));
    }
    assert.deepEqual(book.begin(operator, reordered), { binding: proposal.binding, phase: 'unknown' });
    inspect(book, observer, { unknown: 1, units: '3', fees: '1' });
  });

  test('reservations and both reconciled outcomes count against exact cumulative unit and fee ceilings', async t => {
    const f = fixture(t, { units: '9223372036854775807', fees: '5' });
    const { owner, holder, operator, observer } = f.principals;
    let book = await f.reopen();
    const first = request('large', { units: '9223372036854775805', fees: '3' });
    const overUnits = request('over-units', { units: '3', fees: '0' });
    const overFees = request('over-fees', { units: '1', fees: '3' });
    const exact = request('exact-remainder', { units: '2', fees: '2' });
    const binding = reserve(book, f.principals, first);
    book.grant(owner, overUnits);
    book.grant(owner, overFees);
    assert.throws(() => book.reserve(holder, overUnits));
    assert.throws(() => book.reserve(holder, overFees));
    inspect(book, observer, { reserved: 1, units: '9223372036854775805', fees: '3' });
    book.begin(operator, first);
    book.reconcile(observer, evidence(first, binding));
    book = await f.reopen();
    assert.throws(() => book.reserve(holder, overUnits));
    assert.throws(() => book.reserve(holder, overFees));
    const lastBinding = reserve(book, f.principals, exact);
    book.begin(operator, exact);
    book.reconcile(observer, evidence(exact, lastBinding, 'applied'));
    inspect(book, observer, { units: '9223372036854775807', fees: '5' });
    assert.throws(() => book.reserve(holder, overUnits));
  });

  test('Stop is terminal across reopen, voids unused authority, and preserves unknown exposure', async t => {
    const f = fixture(t);
    const { owner, holder, operator, observer } = f.principals;
    let book = await f.reopen();
    const proposed = request('proposed');
    const reserved = request('reserved');
    const issued = request('issued');
    book.grant(owner, proposed);
    reserve(book, f.principals, reserved);
    const binding = reserve(book, f.principals, issued);
    book.begin(operator, issued);
    book.stop(holder);
    book = await f.reopen();
    inspect(book, observer, { stopped: true, unknown: 1, units: '3', fees: '1' });
    assert.throws(() => book.grant(owner, request('after-stop')));
    assert.throws(() => book.reserve(holder, proposed));
    assert.throws(() => book.begin(operator, reserved));
    book.reconcile(observer, evidence(issued, binding, 'applied'));
    book = await f.reopen();
    inspect(book, observer, { stopped: true, units: '3', fees: '1' });
    assert.throws(() => book.grant(owner, request('after-reconcile')));
  });

  test('two real writers racing for one obligation can reserve only one grant, permanently', async t => {
    const f = fixture(t);
    const { owner, holder, operator, observer } = f.principals;
    const book = await f.reopen();
    const first = request('first');
    const candidates = [first, request('second', { obligation: first.obligation })];
    const proposals = candidates.map(terms => book.grant(owner, terms));
    assert.notEqual(proposals[0].binding, proposals[1].binding);
    const results = await raceReservations(f.config, candidates);
    assert.equal(results.filter(Boolean).length, 1);
    const winner = results.findIndex(Boolean);
    const loser = 1 - winner;
    const { binding } = proposals[winner];
    assert.deepEqual(results[winner], { binding, phase: 'reserved' });
    inspect(book, observer, { reserved: 1, units: '3', fees: '1' });
    book.begin(operator, candidates[winner]);
    book.reconcile(observer, evidence(candidates[winner], binding));
    const recovered = await f.reopen();
    assert.throws(() => recovered.reserve(holder, candidates[loser]));
    inspect(recovered, observer, { units: '3', fees: '1' });
  });

  test('an unknown handoff survives reopen and only exact independent, unreplayed evidence clears it', async t => {
    const f = fixture(t);
    const { owner, holder, operator, observer } = f.principals;
    let book = await f.reopen();
    const first = request('first');
    const second = request('second');
    const third = request('third');
    const { binding: thirdBinding } = book.grant(owner, third);
    const firstBinding = reserve(book, f.principals, first);
    const secondBinding = reserve(book, f.principals, second);
    book.begin(operator, first);
    book = await f.reopen();
    inspect(book, observer, { reserved: 1, unknown: 1, units: '6', fees: '2' });
    assert.throws(() => book.grant(owner, request('blocked-grant')));
    assert.throws(() => book.reserve(holder, third));
    assert.throws(() => book.begin(operator, first));
    assert.throws(() => book.begin(operator, second));
    const report = evidence(first, firstBinding);
    for (const invalid of [
      { ...report, obligation: second.obligation }, { ...report, binding: secondBinding },
      { ...report, evidence: 'external evidence text' }, { ...report, outcome: 'pending' },
    ]) {
      assert.throws(() => book.reconcile(observer, invalid));
    }
    book.reconcile(observer, report);
    assert.throws(() => book.reconcile(observer, { ...report, evidence: digest('different evidence about the same handoff') }));
    assert.throws(() => book.begin(operator, first));
    assert.deepEqual(book.begin(operator, second), { binding: secondBinding, phase: 'unknown' });
    book = await f.reopen();
    const secondReport = evidence(second, secondBinding, 'applied');
    assert.throws(() => book.reconcile(observer, { ...secondReport, evidence: report.evidence }));
    inspect(book, observer, { unknown: 1, units: '6', fees: '2' });
    book.reconcile(observer, secondReport);
    assert.deepEqual(book.reserve(holder, third), { binding: thirdBinding, phase: 'reserved' });
    inspect(book, observer, { reserved: 1, units: '9', fees: '3' });
  });

  test('expired unused grants cease counting and a restarted clock cannot revive them', async t => {
    const f = fixture(t, { units: '3', fees: '1' });
    const { owner, holder, operator, observer } = f.principals;
    let book = await f.reopen();
    const expired = request('expiring');
    const unreserved = request('unreserved');
    f.advanceTo(start + 0.5);
    assert.throws(() => book.grant(owner, unreserved));
    f.advanceTo(start);
    book.grant(owner, unreserved);
    reserve(book, f.principals, expired);
    f.advanceTo(expired.expiresAt);
    assert.throws(() => book.grant(owner, request('already-expired')));
    assert.throws(() => book.reserve(holder, unreserved));
    assert.throws(() => book.begin(operator, expired));
    f.advanceTo(start);
    book = await f.reopen();
    assert.throws(() => book.begin(operator, expired));
    assert.throws(() => book.reserve(holder, unreserved));
    inspect(book, observer);
    reserve(book, f.principals, request('replacement', { expiresAt: scopeExpiry, fees: '0' }));
    inspect(book, observer, { reserved: 1, units: '3' });
  });

  test('expired scope permits inspection, Stop, and reconciliation of an outstanding handoff', async t => {
    const f = fixture(t);
    const { owner, holder, operator, observer } = f.principals;
    let book = await f.reopen();
    const proposed = request('proposed', { expiresAt: scopeExpiry });
    const reserved = request('reserved', { expiresAt: scopeExpiry });
    const issued = request('issued', { expiresAt: scopeExpiry });
    book.grant(owner, proposed);
    reserve(book, f.principals, reserved);
    const binding = reserve(book, f.principals, issued);
    book.begin(operator, issued);
    f.advanceTo(scopeExpiry);
    book = await f.reopen();
    inspect(book, observer, { unknown: 1, units: '3', fees: '1' });
    book.reconcile(observer, evidence(issued, binding));
    assert.throws(() => book.grant(owner, request('after-expiry', { expiresAt: scopeExpiry })));
    assert.throws(() => book.reserve(holder, proposed));
    assert.throws(() => book.begin(operator, reserved));
    book.stop(owner);
    inspect(book, operator, { stopped: true, units: '3', fees: '1' });
  });
}
