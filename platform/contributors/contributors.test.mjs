import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import { contributorRoles, EXERCISE, openContributors } from '@bagle/contributors';

const project = 'contributor-fixture', artifact = 'a'.repeat(64);
const participant = 'fixture-artist', payee = 'fixture-payee', obligation = 'cover-art';
const fees = { 'arc-approval': '0', 'arc-execution': '9000', 'stellar-execution': '120' };
const stellar = { network: 'stellar', epoch: 'fixture-stellar-1', account: 'fixture-artist-stellar',
  asset: 'fixture-stellar-native-usdc' };
const arc = { network: 'arc', epoch: 'fixture-arc-1', account: 'fixture-artist-arc',
  asset: 'fixture-arc-native-usdc' };
const payer = { ...arc, account: 'fixture-arc-payer' };

function fixture(t, feeCaps = { arc: '18000', stellar: '240', sepolia: '0' }) {
  let now = 1_000_000;
  const dir = mkdtempSync(join(tmpdir(), 'bagle-contributors-'));
  const a = Object.fromEntries(contributorRoles.map(role => [role, {}]));
  const scope = { project, artifact, exercise: EXERCISE };
  const options = { path: join(dir, 'journal.db'), principals: a, clock: () => now,
    policy: { project, artifact, participant, payee, fixtureEndsAt: now + 900_000, feeCaps } };
  const handles = new Set();
  const open = () => { const book = openContributors(options); handles.add(book); return book; };
  const close = book => { book.close(); handles.delete(book); };
  t.after(() => { for (const book of handles) book.close(); rmSync(dir, { recursive: true, force: true }); });
  const time = () => ({ at: now, expiresAt: now + 60_000 });
  const entitlement = (id = obligation) => ({ ...scope, obligation: id, participant,
    work: `fixture-work-${id}`, lane: 'cctp', sharedAmount: '1000000', eligible: true, ...time() });
  const destination = (account = stellar, id = obligation) => ({ ...scope, obligation: id,
    payee, destination: account, eligible: true, ...time() });
  const quote = (account = stellar, id = obligation, max = fees) => ({ ...scope, obligation: id, lane: 'cctp',
    destination: account, source: account === arc ? 'fixture-stellar-payer' : 'fixture-arc-payer', fees: max, ...time() });
  const preview = (book, account = stellar, id = obligation) => book.preview(a.participant, id, account);
  const approve = (book, p, grant = `grant-${p.obligation}`, { signer = true } = {}) => {
    book.approve(a.owner, { ...scope, id: grant, preview: p.id, issuedAt: now, expiresAt: now + 10_000 });
    for (const role of ['participant', 'payee', 'fee-payer']) book.consent(a[role], p.id);
    if (signer) book.consent(a.signer, p.id);
    return grant;
  };
  function prepare(book, id = obligation) {
    book.recordEntitlement(a['entitlement-observer'], entitlement(id));
    book.recordPayee(a['payee-observer'], destination(stellar, id));
    book.recordQuote(a['quote-observer'], quote(stellar, id));
    return preview(book, stellar, id);
  }
  const observation = (attempt, outcome, details = {}) => ({ ...scope, attempt, outcome, at: now, ...details });
  const received = (attempt, p, details = {}, receipt = 'fixture-credit-1') => observation(attempt, 'received', {
    preview: p.id, source: payer, destination: stellar, sourceBefore: '3000000', sourceAfter: '2000000', before: '9', after: '10000009',
    final: true, spendable: true, receipt, fees: { ...fees, 'arc-execution': '8000' }, ...details,
  });
  return { a, open, close, advance: (ms = 1) => { now += ms; }, options, scope, entitlement,
    destination, quote, preview, prepare, approve, observation, received };
}

test('a participant chooses only an independently verified payee destination and sees exact fees and units', t => {
  const f = fixture(t), { a } = f, book = f.open();
  assert.throws(() => book.recordEntitlement(a.owner, f.entitlement()), /role/);
  assert.throws(() => book.recordEntitlement(a['entitlement-observer'], { ...f.entitlement(), exercise: 'sponsor-treasury' }), /scope/);
  book.recordEntitlement(a['entitlement-observer'], f.entitlement());
  assert.throws(() => f.preview(book), /payee/);
  assert.throws(() => book.recordPayee(a.payee, f.destination()), /role/);
  book.recordPayee(a['payee-observer'], f.destination());
  assert.throws(() => f.preview(book), /quote/);
  book.recordQuote(a['quote-observer'], f.quote());
  assert.throws(() => f.preview(book, { ...stellar, account: 'fixture-attacker' }), /destination/);
  assert.throws(() => f.preview(book, { ...stellar, asset: 'fixture-stellar-xlm' }), /destination/);
  const p = f.preview(book);
  assert.deepEqual(p.delivery, { status: 'held', reason: 'no-qualified-rail' });
  assert.deepEqual(p.destination, stellar);
  assert.equal(p.amount, '10000000');
  assert.equal(p.sourceAmount, '1000000');
  assert.deepEqual(p.fees, [
    { kind: 'arc-approval', network: 'arc', denomination: 'arc-native-usdc-18', max: '0' },
    { kind: 'arc-execution', network: 'arc', denomination: 'arc-native-usdc-18', max: '9000' },
    { kind: 'stellar-execution', network: 'stellar', denomination: 'xlm-stroops', max: '120' },
  ]);
  const reverseFees = { 'arc-execution': '700', 'stellar-approval': '0', 'stellar-execution': '51' };
  book.recordPayee(a['payee-observer'], f.destination(arc));
  book.recordQuote(a['quote-observer'], f.quote(arc, obligation, reverseFees));
  const p2 = f.preview(book, arc);
  assert.equal(p2.destination.network, 'arc');
  assert.equal(p2.amount, '1000000');
  assert.equal(p2.sourceAmount, '10000000');
  assert.equal(p2.fees.find(x => x.kind === 'arc-execution').max, '700');
  assert.throws(() => book.consent(a.payee, p.id), /current preview/);
  const reselected = f.preview(book);
  assert.notEqual(reselected.id, p.id);
  assert.equal(f.preview(book).id, reselected.id);
  assert.throws(() => book.consent(a.payee, p.id), /current preview/);
});

test('both participant and payee may withdraw after reservation, durably fencing the exact preview', t => {
  const f = fixture(t), { a } = f, book = f.open();
  for (const role of ['participant', 'payee']) {
    const p = f.prepare(book, `work-${role}`), grant = f.approve(book, p);
    const reserved = book.reserve(a.operator, p.id, grant);
    book.withdraw(a[role], p.id);
    const recovered = f.open();
    assert.throws(() => recovered.begin(a.operator, reserved.attempt), /withdrawn/);
    assert.throws(() => recovered.consent(a[role], p.id), /withdrawn/);
    assert.equal(recovered.cancel(a.operator, reserved.attempt).state, 'cancelled');
    f.close(recovered);
  }
});

test('competing grants, superseded evidence and changed artifact do not authorize another attempt', t => {
  const f = fixture(t), { a } = f, book = f.open();
  const p = f.prepare(book), other = f.prepare(book, 'other-work');
  const otherGrant = f.approve(book, other);
  assert.throws(() => book.reserve(a.operator, p.id, otherGrant), /grant/);
  assert.throws(() => book.approve(a.owner, { ...f.scope, id: 'other-artifact', artifact: 'b'.repeat(64),
    preview: p.id, issuedAt: f.entitlement().at, expiresAt: f.entitlement().expiresAt }), /scope/);
  const grant = f.approve(book, p), alternateGrant = f.approve(book, p, 'alternate-grant');
  const reserved = book.reserve(a.operator, p.id, grant);
  const reopened = f.open();
  assert.throws(() => reopened.reserve(a.operator, p.id, alternateGrant), /already/);
  f.advance();
  book.recordQuote(a['quote-observer'], f.quote(stellar, obligation, { ...fees, 'stellar-execution': '121' }));
  assert.throws(() => reopened.begin(a.operator, reserved.attempt), /superseded/);
  assert.equal(reopened.cancel(a.operator, reserved.attempt).state, 'cancelled');
  assert.throws(() => reopened.reserve(a.operator, p.id, grant), /superseded|already/);
});

test('interrupted and pending local observations survive restart without resend, and reconcile once', t => {
  const f = fixture(t, { arc: '9000', stellar: '120', sepolia: '0' }), { a } = f;
  let book = f.open();
  const p = f.prepare(book), grant = f.approve(book, p);
  const { attempt } = book.reserve(a.operator, p.id, grant);
  f.close(book);
  book = f.open();
  assert.equal(book.inspect(a.auditor, obligation).state, 'reserved');
  assert.equal(book.begin(a.operator, attempt).state, 'interrupted');
  f.close(book);
  book = f.open();
  assert.equal(book.inspect(a.auditor, obligation).state, 'interrupted');
  assert.throws(() => book.begin(a.operator, attempt), /reserved/);
  assert.throws(() => book.cancel(a.operator, attempt), /reserved/);
  const second = f.prepare(book, 'second-work'), secondGrant = f.approve(book, second);
  assert.throws(() => book.reserve(a.operator, second.id, secondGrant), /fee cap/);
  const pending = book.recordOutcome(a['settlement-observer'], f.observation(attempt, 'pending'));
  assert.equal(book.reconcile(a.operator, attempt, pending).state, 'pending');
  f.close(book);
  book = f.open();
  assert.equal(book.inspect(a.auditor, obligation).state, 'pending');
  f.advance();
  assert.throws(() => book.recordOutcome(a['settlement-observer'], f.received(attempt, p,
    { destination: { ...stellar, account: 'fixture-attack' } })), /destination/);
  assert.throws(() => book.recordOutcome(a['settlement-observer'], f.received(attempt, p, { after: '10000008' })), /credit/);
  assert.throws(() => book.recordOutcome(a['settlement-observer'], f.received(attempt, p,
    { fees: { ...fees, 'stellar-execution': '121' } })), /fee/);
  const receipt = book.recordOutcome(a['settlement-observer'], f.received(attempt, p));
  assert.throws(() => book.reconcile(a.operator, attempt, pending), /latest/);
  assert.throws(() => book.reconcile(a.auditor, attempt, receipt), /role/);
  assert.equal(book.inspect(a.auditor, obligation).state, 'pending');
  const result = book.reconcile(a.operator, attempt, receipt);
  assert.equal(result.state, 'fixture-received');
  assert.equal(result.delivery.reason, 'no-qualified-rail');
  assert.throws(() => book.reconcile(a.operator, attempt, receipt), /unresolved/);
  assert.throws(() => book.reserve(a.operator, second.id, secondGrant), /fee cap/);
  assert.throws(() => book.recordEntitlement(a['entitlement-observer'], { ...f.entitlement('alias'),
    work: 'fixture-work-cover-art' }), /work/);
});

test('an otherwise valid over-cap quote supersedes the approved quote durably', t => {
  const f = fixture(t), { a } = f, book = f.open();
  const p = f.prepare(book), second = f.prepare(book, 'other-work');
  const { attempt } = book.reserve(a.operator, p.id, f.approve(book, p));
  f.advance();
  assert.throws(() => book.recordQuote(a['quote-observer'], f.quote(stellar, obligation,
    { ...fees, 'stellar-execution': '1000001' })), /action cap/);
  const recovered = f.open();
  assert.throws(() => recovered.begin(a.operator, attempt), /superseded/);
  const unrelated = recovered.reserve(a.operator, second.id, f.approve(recovered, second));
  assert.equal(recovered.begin(a.operator, unrelated.attempt).state, 'interrupted');
  recovered.cancel(a.operator, attempt);
  assert.throws(() => f.preview(recovered), /action cap/);
  f.advance();
  recovered.recordQuote(a['quote-observer'], f.quote());
  const current = f.preview(recovered);
  const retry = recovered.reserve(a.operator, current.id, f.approve(recovered, current, 'replacement-quote-grant'));
  assert.equal(recovered.begin(a.operator, retry.attempt).state, 'interrupted');
});

test('neither the owner grant nor fee-payer consent substitutes for the exact simulated signer consent', t => {
  const f = fixture(t), { a } = f, book = f.open();
  const p = f.prepare(book), grant = f.approve(book, p, 'signer-required', { signer: false });
  const other = f.prepare(book, 'other-work');
  book.consent(a.signer, other.id);
  assert.throws(() => book.reserve(a.operator, p.id, grant), /signer consent/);
  book.consent(a.signer, p.id);
  const { attempt } = book.reserve(a.operator, p.id, grant);
  assert.throws(() => book.begin(a.signer, attempt), /role/);
  book.withdraw(a.signer, p.id);
  assert.throws(() => f.open().begin(a.operator, attempt), /withdrawn signer consent/);
});

test('a receipt cannot be rebound to another approved obligation or replayed with a new attempt', t => {
  const f = fixture(t), { a } = f, book = f.open();
  const first = f.prepare(book), second = f.prepare(book, 'second-work');
  const one = book.reserve(a.operator, first.id, f.approve(book, first)).attempt;
  const two = book.reserve(a.operator, second.id, f.approve(book, second)).attempt;
  book.begin(a.operator, one);
  book.begin(a.operator, two);
  const receipt = book.recordOutcome(a['settlement-observer'], f.received(one, first));
  assert.throws(() => book.reconcile(a.operator, two, receipt), /latest/);
  assert.throws(() => book.recordOutcome(a['settlement-observer'], f.received(two, first)), /approved preview/);
  assert.throws(() => book.recordOutcome(a['settlement-observer'], f.received(two, second)), /receipt/);
  assert.equal(book.reconcile(a.operator, one, receipt).state, 'fixture-received');
  assert.equal(book.inspect(a.auditor, second.obligation).state, 'interrupted');
});

test('Creator Stop fences a current reservation across restart but does not grant operational authority', t => {
  const f = fixture(t), { a } = f, book = f.open();
  const p = f.prepare(book), second = f.prepare(book, 'second-work');
  const firstTry = book.reserve(a.operator, p.id, f.approve(book, p)).attempt;
  const reserved = book.reserve(a.operator, second.id, f.approve(book, second)).attempt;
  book.begin(a.operator, firstTry);
  assert.throws(() => book.approve(a.creator, {}), /role/);
  assert.throws(() => book.reserve(a.creator, p.id, 'grant-cover-art'), /role/);
  book.stop(a.creator);
  const recovered = f.open();
  assert.throws(() => recovered.begin(a.operator, reserved), /stopped or expired/);
  f.advance(70_000);
  const noEffect = f.observation(firstTry, 'not-applied', { preview: p.id, source: payer, destination: stellar, receipt: 'fixture-no-effect',
    final: true, spendable: false, sourceBefore: '3000000', sourceAfter: '3000000',
    before: '9', after: '9', fees: { 'arc-approval': '0', 'arc-execution': '5', 'stellar-execution': '0' } });
  const evidence = recovered.recordOutcome(a['settlement-observer'], noEffect);
  assert.equal(recovered.inspect(a.auditor, obligation).latestObservation.evidence.fees['arc-execution'], '5');
  assert.throws(() => recovered.reconcile(a.creator, firstTry, evidence), /role/);
  assert.equal(recovered.reconcile(a.operator, firstTry, evidence).state, 'fixture-not-applied');
  assert.equal(recovered.cancel(a.operator, reserved).state, 'cancelled');
});

test('re-observing the same final receipt corroborates it without permitting different fees', t => {
  const f = fixture(t), { a } = f, book = f.open();
  const first = f.prepare(book), second = f.prepare(book, 'other-work');
  const one = book.reserve(a.operator, first.id, f.approve(book, first)).attempt;
  const two = book.reserve(a.operator, second.id, f.approve(book, second)).attempt;
  book.begin(a.operator, one);
  book.begin(a.operator, two);
  const receipt = book.recordOutcome(a['settlement-observer'], f.received(one, first));
  const competing = book.recordOutcome(a['settlement-observer'], f.received(two, second, {}, 'fixture-credit-2'));
  f.advance();
  assert.equal(book.recordOutcome(a['settlement-observer'], f.received(one, first)), receipt);
  book.recordOutcome(a['settlement-observer'], f.received(two, second, { fees }, 'fixture-credit-2'));
  const recovered = f.open();
  assert.equal(recovered.inspect(a.auditor, obligation).latestObservation.checkedAt, f.options.clock());
  assert.equal(recovered.reconcile(a.operator, one, receipt).state, 'fixture-received');
  assert.throws(() => recovered.reconcile(a.operator, two, competing), /Conflicting outcome/);
});

test('contradictory current observations cannot silently restore dispatch eligibility or clear exposure', t => {
  const f = fixture(t), { a } = f, book = f.open();
  const p = f.prepare(book), grant = f.approve(book, p);
  book.recordPayee(a['payee-observer'], { ...f.destination(), eligible: false });
  assert.throws(() => book.reserve(a.operator, p.id, grant), /conflicting payee/);
  book.recordPayee(a['payee-observer'], f.destination());
  assert.throws(() => f.preview(book), /conflicting payee/);
  f.advance();
  book.recordPayee(a['payee-observer'], f.destination());
  const current = f.preview(book);
  const { attempt } = book.reserve(a.operator, current.id, f.approve(book, current, 'fresh-grant'));
  book.begin(a.operator, attempt);
  const one = book.recordOutcome(a['settlement-observer'], f.received(attempt, current));
  f.advance();
  book.recordOutcome(a['settlement-observer'], f.observation(attempt, 'pending'));
  const recovered = f.open();
  assert.equal(recovered.inspect(a.auditor, obligation).latestObservation.conflicting, true);
  assert.throws(() => recovered.reconcile(a.operator, attempt, one), /Conflicting outcome/);
  assert.equal(recovered.inspect(a.auditor, obligation).state, 'interrupted');
});

test('simultaneous operators cannot reserve the last fee allowance twice', { timeout: 10_000 }, async t => {
  const f = fixture(t, { arc: '9000', stellar: '120', sepolia: '0' }), book = f.open();
  const previews = [f.prepare(book), f.prepare(book, 'second-work')];
  const grants = previews.map(p => f.approve(book, p));
  const gate = new SharedArrayBuffer(4);
  let ready = 0;
  const workers = previews.map((p, i) => new Worker(new URL('./reserve-worker.mjs', import.meta.url), { workerData: {
    path: f.options.path, policy: f.options.policy, now: f.options.clock(), preview: p.id, grant: grants[i], gate,
  } }));
  try {
    const results = await Promise.all(workers.map(worker => new Promise((resolve, reject) => {
      worker.once('error', reject);
      worker.once('exit', code => reject(new Error(`Reservation worker exited before responding (${code})`)));
      worker.on('message', result => {
        if (!result.ready) resolve(result);
        else if (++ready === workers.length) {
          const flag = new Int32Array(gate);
          Atomics.store(flag, 0, 1);
          Atomics.notify(flag, 0);
        }
      });
    })));
    assert.equal(results.filter(result => result.state === 'reserved').length, 1);
    assert.match(results.find(result => result.denied).denied, /fee cap/);
  } finally {
    await Promise.all(workers.map(worker => worker.terminate()));
  }
});
