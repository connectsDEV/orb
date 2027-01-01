import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { closeTime, closedAt, ledgerAnchor } from '../routes/rpc-fixture.mjs';
import { auditWalletExport } from './audit.mjs';
import { OZ_COMMIT, SDK_COMMIT } from './policy.mjs';

const { Address, Networks, StrKey, nativeToScVal, xdr } =
  createRequire(new URL('../../tools/stellar/package.json', import.meta.url))('@stellar/stellar-sdk');
const command = fileURLToPath(new URL('./audit.mjs', import.meta.url));
const [a, b] = [1, 2].map(n => StrKey.encodeEd25519PublicKey(Buffer.alloc(32, n)));
const token = StrKey.encodeContract(Buffer.alloc(32, 3));
const registry = StrKey.encodeContract(Buffer.alloc(32, 4));
const auditorId = 7;
const fixtureRef = 'synthetic-wallet-history';
const review = 'offline-wallet-review-marker';
const auditorPublicKey = 'aa'.repeat(64);
const fromLedger = 40;
const throughLedger = 44;
const bytes = document => Buffer.from(JSON.stringify(document));
const digest = raw => createHash('sha256').update(raw).digest('hex');
const reply = result => ({ jsonrpc: '2.0', id: 1, result });
const symbol = xdr.ScVal.scvSymbol;
const address = value => Address.fromString(value).toScVal();
const i128 = n => nativeToScVal(BigInt(n), { type: 'i128' });
const b64 = value => value.toXDR('base64');
const scMap = fields => b64(xdr.ScVal.scvMap(Object.keys(fields).sort().map(key =>
  new xdr.ScMapEntry({ key: symbol(key), val: fields[key] }))));
const opaque = (length, fill) => xdr.ScVal.scvBytes(Buffer.alloc(length, fill));
const registerValue = id => scMap({ auditor_id: xdr.ScVal.scvU32(id) });
const depositValue = amount => scMap({ amount: i128(amount) });

// These are only public ScVal byte shapes: no valid ciphertexts, credentials, proofs or transactions.
function spendFields() {
  return { b_tilde: opaque(32, 1), b_tilde_aud_s: opaque(32, 2), r_e_point: opaque(64, 3),
    r_tilde_aud_s: opaque(32, 4), sigma: opaque(32, 5) };
}
const withdrawalFields = amount => ({ ...spendFields(), amount: i128(amount) });
function transferFields() {
  return { ...spendFields(), r_tilde_aud_r: opaque(32, 6), v_tilde: opaque(32, 7),
    v_tilde_aud_r: opaque(32, 8), v_tilde_aud_s: opaque(32, 9) };
}

const txHash = n => n.toString(16).padStart(64, '0');
const toid = (ledger, transaction, operation) => (BigInt(ledger) << 32n) | (BigInt(transaction) << 12n) | BigInt(operation);
const cursor = (position, suffix) => `${String(position).padStart(19, '0')}-${String(suffix).padStart(10, '0')}`;
function event(ledger, transactionIndex, transaction, name, accounts, value, clock) {
  const operationIndex = 0;
  return { id: cursor(toid(ledger, transactionIndex, operationIndex), 0), type: 'contract', contractId: token,
    txHash: txHash(transaction), ledger, transactionIndex, operationIndex, ledgerClosedAt: closedAt(clock(ledger)),
    inSuccessfulContractCall: true, topic: [symbol(name), ...accounts.map(address)].map(b64), value };
}

function historyWindow(oldestLedger, latestLedger, seconds) {
  return { oldestLedger, latestLedger, oldestLedgerCloseTime: seconds(closeTime(oldestLedger)),
    latestLedgerCloseTime: seconds(closeTime(latestLedger)) };
}

function fixture(clock = closeTime) {
  const make = (ledger, position, tx, name, accounts, value) => event(ledger, position, tx, name, accounts, value, clock);
  const events = [
    make(40, 1, 1, 'register', [a], registerValue(auditorId)),
    make(40, 2, 2, 'register', [b], registerValue(auditorId)),
    make(41, 1, 3, 'deposit', [a, a], depositValue(100)),
    make(41, 2, 4, 'merge', [a], scMap({})),
    make(42, 1, 5, 'transfer', [a, b], scMap(transferFields())),
    make(43, 1, 6, 'merge', [b], scMap({})),
    make(43, 2, 7, 'withdraw', [b, b], scMap(withdrawalFields(12))),
  ];
  const accounts = [a, b].map((address, n) => ({ address, auditorId,
    spendingKey: (n ? '12' : '11').repeat(64), viewingPublicKey: (n ? '22' : '21').repeat(64),
    spendableBalance: '33'.repeat(64), receivingBalance: '00'.repeat(64) }));
  const scope = { format: 'bagle-wallet-scope/1', fixture: fixtureRef, review, sdkCommit: SDK_COMMIT, protocolCommit: OZ_COMMIT,
    role: 'auditor', holders: [{ address: a, consent: 'holder-a-consent' }, { address: b, consent: 'holder-b-consent' }],
    token, auditor: { registry, id: auditorId, publicKey: auditorPublicKey }, fromLedger, throughLedger,
    expiresAt: Date.now() + 60 * 60 * 1000, captureSha256: '' };
  const capture = { format: 'bagle-wallet-capture/1', fixture: fixtureRef, token, registry, auditorId,
    auditorPublicKey, fromLedger, throughLedger, accounts, events: [] };
  const ledgerPages = [], eventPages = [];
  let previousHash = Buffer.alloc(32);
  for (let ledger = fromLedger; ledger <= throughLedger; ledger++) {
    const anchor = ledgerAnchor(ledger, clock(ledger), 100, 30, previousHash);
    previousHash = Buffer.from(anchor.hash, 'hex');
    ledgerPages.push(reply({ ...historyWindow(38, 45, Number), cursor: String(ledger), ledgers: [anchor] }));
    eventPages.push(reply({ ...historyWindow(39, 46, String), cursor: cursor(toid(ledger + 1, 0, 0) - 1n, 0xffff_ffff),
      events: events.filter(row => row.ledger === ledger) }));
  }
  const documents = { scope, capture, archive: { source: 'local-fixture', network: reply({ passphrase: Networks.TESTNET }),
    ledgerPages, eventPages } };
  copyEventRecords(documents);
  return documents;
}

function copyEventRecords({ capture, archive }) {
  capture.events = archive.eventPages.flatMap(page => page.result.events.map(({ id, type, contractId, ledger, txHash, topic, value }) =>
    ({ id, type, contractId, ledger, txHash, topic, value })));
}

function pin({ scope, capture, archive }) {
  const captureBytes = bytes(capture);
  const scopeBytes = bytes({ ...scope, captureSha256: digest(captureBytes) });
  const archiveBytes = bytes(archive);
  return { inputs: { scopeBytes, captureBytes, archiveBytes }, pins: { scopeSha256: digest(scopeBytes), archiveSha256: digest(archiveBytes) } };
}

function publicReceipt({ inputs, pins }, source = 'local-fixture') {
  return { status: 'public-history-matched', source, token, fromLedger, throughLedger, ...pins,
    captureSha256: digest(inputs.captureBytes), ledgerInclusion: 'not-established', auditPass: false,
    publicActivity: [
      { type: 'register', ledger: 40, txHash: txHash(1), account: a },
      { type: 'register', ledger: 40, txHash: txHash(2), account: b },
      { type: 'deposit', ledger: 41, txHash: txHash(3), from: a, to: a, amount: '100' },
      { type: 'merge', ledger: 41, txHash: txHash(4), account: a },
      { type: 'transfer', ledger: 42, txHash: txHash(5), from: a, to: b },
      { type: 'merge', ledger: 43, txHash: txHash(6), account: b },
      { type: 'withdraw', ledger: 43, txHash: txHash(7), from: b, to: b, amount: '12' },
    ] };
}

test('exact local pins yield only public activity and do not establish ledger inclusion or pass the audit', async () => {
  const pinned = pin(fixture());
  assert.deepEqual(await auditWalletExport(pinned.inputs, pinned.pins), publicReceipt(pinned));
});

test('an unverified RPC export receives the same hold, not verified provenance', async () => {
  const documents = fixture();
  documents.archive.source = 'unverified-rpc-export';
  const pinned = pin(documents);
  assert.deepEqual(await auditWalletExport(pinned.inputs, pinned.pins), publicReceipt(pinned, 'unverified-rpc-export'));
});

test('otherwise valid scope, capture and archive documents cannot change under their exact pins', async () => {
  const documents = fixture();
  const { inputs, pins } = pin(documents);
  documents.scope.review = 'another-review';
  documents.capture.accounts[0].spendableBalance = '34'.repeat(64);
  documents.archive.source = 'unverified-rpc-export';
  const scopeBytes = bytes({ ...documents.scope, captureSha256: digest(inputs.captureBytes) });
  await assert.rejects(auditWalletExport({ ...inputs, scopeBytes }, pins), 'substituted scope');
  await assert.rejects(auditWalletExport({ ...inputs, captureBytes: bytes(documents.capture) }, pins), 'substituted capture');
  await assert.rejects(auditWalletExport({ ...inputs, archiveBytes: bytes(documents.archive) }, pins), 'substituted archive');
});

test('independently pinning non-compact archive bytes does not make them valid', async () => {
  const { inputs, pins } = pin(fixture());
  const archiveBytes = Buffer.concat([inputs.archiveBytes, Buffer.from('\n')]);
  await assert.rejects(auditWalletExport({ ...inputs, archiveBytes }, { ...pins, archiveSha256: digest(archiveBytes) }));
});

const page = (archive, ledger) => archive.eventPages[ledger - fromLedger].result;
const transfer = archive => page(archive, 42).events[0];
const registerA = archive => page(archive, 40).events[0];
for (const [reason, mutate] of [
  ['an expired scope', ({ scope }) => { scope.expiresAt = 1; }],
  ['a holder profile instead of the auditor', ({ scope }) => { scope.role = 'holder'; scope.holder = a; }],
  ['the wrong scoped auditor in the capture', ({ capture }) => { capture.auditorId = auditorId + 1; }],
  ['the wrong order of scoped holders', ({ scope }) => scope.holders.reverse()],
  ['an unrecognized source', ({ archive }) => { archive.source = 'verified-export'; }],
  ['a mainnet reply', ({ archive }) => { archive.network.result.passphrase = Networks.PUBLIC; }],
  ['a stale history window missing the final ledger', ({ archive }) => {
    Object.assign(page(archive, throughLedger), { latestLedger: throughLedger - 1,
      latestLedgerCloseTime: String(closeTime(throughLedger - 1)) });
  }],
  ['a nonterminal event cursor on the empty trailing ledger', ({ archive }) => {
    page(archive, throughLedger).cursor = cursor(toid(throughLedger + 1, 0, 0) - 1n, 0xffff_fffe);
  }],
  ['an omitted empty trailing event page', ({ archive }) => archive.eventPages.pop()],
  ['a mutated event high-water timestamp', ({ archive }) => {
    page(archive, throughLedger).latestLedgerCloseTime = String(closeTime(46) + 1);
  }],
  ['a mutated ledger high-water timestamp', ({ archive }) => { archive.ledgerPages.at(-1).result.latestLedgerCloseTime++; }],
  ['a valid trailing header detached from the previous hash', ({ archive }) => {
    archive.ledgerPages.at(-1).result.ledgers[0] = ledgerAnchor(throughLedger);
  }],
  ['a registered transaction slot that differs from its cursor', ({ archive }) => { registerA(archive).transactionIndex++; }],
  ['the synthetic lab operation index even with a matching cursor', ({ archive }) => {
    const row = registerA(archive);
    row.operationIndex = 1;
    row.id = cursor(toid(40, 1, 1), 0);
  }],
  ['a zero transaction position even with a matching cursor', ({ archive }) => {
    const row = registerA(archive);
    row.transactionIndex = 0;
    row.id = cursor(toid(40, 0, 0), 0);
  }],
  ['a malformed event hash', ({ archive }) => { transfer(archive).txHash = 'x'.repeat(64); }],
  ['one transaction hash used for two events in different ledgers', ({ archive }) => {
    transfer(archive).txHash = registerA(archive).txHash;
  }],
  ['an unsuccessful token event', ({ archive }) => { transfer(archive).inSuccessfulContractCall = false; }],
  ['an unexpected event after the last expected event', ({ archive }) => {
    page(archive, throughLedger).events.push(event(throughLedger, 1, 8, 'merge', [b], scMap({}), closeTime));
  }],
  ['a missing event even with all pages present', ({ archive }) => { page(archive, 42).events.pop(); }],
  ['a wrong deposit amount', ({ archive }) => { page(archive, 41).events[0].value = depositValue(99); }],
  ['a wrong withdrawal amount', ({ archive }) => { page(archive, 43).events[1].value = scMap(withdrawalFields(13)); }],
  ['an extra opaque field in transfer data', ({ archive }) => {
    transfer(archive).value = scMap({ ...transferFields(), unexplained: opaque(32, 10) });
  }],
  ['a registration under the wrong auditor ID', ({ archive }) => { registerA(archive).value = registerValue(auditorId + 1); }],
  ['a different registration address', ({ archive }) => { registerA(archive).topic[1] = b64(address(b)); }],
  ['a merge before the deposit despite increasing transaction positions', ({ archive }) => {
    const [deposit, merge] = page(archive, 41).events;
    [deposit.topic, merge.topic] = [merge.topic, deposit.topic];
    [deposit.value, merge.value] = [merge.value, deposit.value];
  }],
  ['an event close time different from its ledger', ({ archive }) => { transfer(archive).ledgerClosedAt = closedAt(closeTime(43)); }],
]) {
  test(`a freshly pinned export refuses ${reason}`, async () => {
    const documents = fixture();
    mutate(documents);
    copyEventRecords(documents);
    const { inputs, pins } = pin(documents);
    await assert.rejects(auditWalletExport(inputs, pins));
  });
}

test('even internally consistent event times cannot accompany a chronologically regressing linked header', async () => {
  const { inputs, pins } = pin(fixture(ledger => ledger === 42 ? closeTime(41) - 1 : closeTime(ledger)));
  await assert.rejects(auditWalletExport(inputs, pins));
});

test('a separately pinned archive cannot substitute opaque data for the exact scoped event bytes', async () => {
  const documents = fixture();
  transfer(documents.archive).value = scMap({ ...transferFields(), sigma: opaque(32, 11) });
  const { inputs, pins } = pin(documents);
  await assert.rejects(auditWalletExport(inputs, pins));
});

test('the CLI succeeds only for matching local files and keeps rejection diagnostics redacted', t => {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'wallet-audit-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const files = ['scope', 'capture', 'archive'].map(name => join(directory, `wallet-${name}-path-marker.json`));
  const pinned = pin(fixture());
  const { scopeBytes, captureBytes, archiveBytes } = pinned.inputs;
  [scopeBytes, captureBytes, archiveBytes].forEach((raw, i) => writeFileSync(files[i], raw));
  const run = (paths, pins = pinned.pins) => {
    const result = spawnSync(process.execPath, [command, ...paths, pins.scopeSha256, pins.archiveSha256],
      { encoding: 'utf8', timeout: 15_000 });
    if (result.error) throw result.error;
    return result;
  };
  const ok = run(files);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stderr, '');
  assert.deepEqual(JSON.parse(ok.stdout), publicReceipt(pinned));

  const missing = join(directory, 'missing-archive-path-marker.json');
  const bad = fixture();
  bad.archive.network.result.passphrase = 'wrong-network-payload-marker';
  const repinned = pin(bad);
  writeFileSync(files[2], repinned.inputs.archiveBytes);
  for (const result of [run(files), run(files, repinned.pins), run([files[0], files[1], missing])]) {
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.ok(result.stderr.trim(), 'expected an error diagnostic');
    for (const detail of [directory, ...files.map(file => basename(file)), basename(missing), review, auditorPublicKey,
      'wrong-network-payload-marker', pinned.pins.scopeSha256, pinned.pins.archiveSha256, repinned.pins.archiveSha256]) {
      assert.ok(!result.stderr.includes(detail), 'expected a redacted rejection');
    }
  }
});
