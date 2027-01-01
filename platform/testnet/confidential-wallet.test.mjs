import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { closeTime, closedAt, ledgerAnchor } from '../routes/rpc-fixture.mjs';
import { CIRCUIT_DIGESTS, OZ_COMMIT, SDK_COMMIT } from '../wallet/policy.mjs';
import { digest, pin } from './authorization.mjs';
import { audit, comparePrivateWalletViews, observe, openReviewedInspection, prepare } from './confidential-wallet.mjs';

const { Address, Networks, StrKey, nativeToScVal, xdr } =
  createRequire(new URL('../../tools/stellar/package.json', import.meta.url))('@stellar/stellar-sdk');
const bytes = n => Buffer.alloc(32, n);
const hash = n => bytes(n).toString('hex');
const address = n => StrKey.encodeContract(bytes(n));
const profiles = Object.fromEntries(['a', 'b', 'auditor', 'reviewer', 'feePayer'].map((role, i) =>
  [role, StrKey.encodeEd25519PublicKey(bytes(i + 1))]));
const reply = result => ({ jsonrpc: '2.0', id: 1, result });
const b64 = value => value.toXDR('base64');
const symbol = xdr.ScVal.scvSymbol;
const opaque = length => xdr.ScVal.scvBytes(Buffer.alloc(length, 91));
const i128 = n => nativeToScVal(BigInt(n), { type: 'i128' });
const payload = members => b64(xdr.ScVal.scvMap(Object.keys(members).sort().map(key =>
  new xdr.ScMapEntry({ key: symbol(key), val: members[key] }))));
const toid = (ledger, tx) => (BigInt(ledger) << 32n) | (BigInt(tx) << 12n);
const cursor = (number, suffix) => `${String(number).padStart(19, '0')}-${String(suffix).padStart(10, '0')}`;

// Public byte shapes only: no signing, proving, live browser or network work.
function fixture(source = 'local-fixture') {
  const fromLedger = 40, throughLedger = 42;
  const p = { fixture: 'wallet-test', fromLedger, throughLedger, profiles,
    consents: { a: 'holder-a', b: 'holder-b', auditor: 'auditor-only' },
    auditorId: 3, auditorPublicKey: 'ab'.repeat(64), asset: address(6),
    contracts: Object.fromEntries(['token', 'registry', 'verifier'].map((role, i) =>
      [role, { address: address(7 + i), wasmSha256: hash(7 + i) }])),
    sdkCommit: SDK_COMMIT, protocolCommit: OZ_COMMIT, circuits: CIRCUIT_DIGESTS,
    browserBundleSha256: hash(10), browserProtocolSha256: hash(11), compatibilityReviewSha256: hash(12), provisioningReviewSha256: hash(13) };
  const token = p.contracts.token.address, registry = p.contracts.registry.address;
  const spent = { b_tilde: opaque(32), b_tilde_aud_s: opaque(32), r_e_point: opaque(64), r_tilde_aud_s: opaque(32), sigma: opaque(32) };
  const register = { auditor_id: xdr.ScVal.scvU32(p.auditorId) };
  const specifications = [
    ['register-a', 'register', 'a', null, '0', register, 40, 1],
    ['register-b', 'register', 'b', null, '0', register, 40, 2],
    ['deposit', 'deposit', 'a', 'a', '100', { amount: i128(100) }, 40, 3],
    ['merge-a', 'merge', 'a', null, '0', {}, 41, 1],
    ['transfer', 'confidential_transfer', 'a', 'b', '37', { ...spent, r_tilde_aud_r: opaque(32), v_tilde: opaque(32),
      v_tilde_aud_r: opaque(32), v_tilde_aud_s: opaque(32) }, 41, 2],
    ['merge-b', 'merge', 'b', null, '0', {}, 42, 1],
    ['withdraw', 'withdraw', 'b', 'b', '12', { ...spent, amount: i128(12) }, 42, 2],
  ];
  const actions = specifications.map(([kind, fn, from, to, amount], i) => ({ kind, obligation: `wallet-${i}`, signer: profiles[from],
    feePayer: profiles.feePayer, recipient: profiles[to ?? from], asset: p.asset, amount,
    maxResourceFee: '10000', maxInclusionFee: '500', minLedger: '40', maxLedger: '42',
    minTime: String(closeTime(40)), maxTime: String(closeTime(42)),
    intent: { contract: token, function: fn, argsSha256: hash(20 + i), authorizationSha256: hash(30 + i) } }));
  const wireEvents = specifications.map(([kind, fn, from, to, , data, ledger, transactionIndex], i) => ({
    id: cursor(toid(ledger, transactionIndex), 0), type: 'contract', contractId: token, ledger, txHash: hash(50 + i),
    topic: [symbol(kind === 'transfer' ? 'transfer' : fn), ...[from, to].filter(Boolean).map(role =>
      Address.fromString(profiles[role]).toScVal())].map(b64), value: payload(data), transactionIndex, operationIndex: 0,
    ledgerClosedAt: closedAt(closeTime(ledger)), inSuccessfulContractCall: true,
  }));
  const events = wireEvents.map(({ id, type, contractId, ledger, txHash, topic, value }) => ({ id, type, contractId, ledger, txHash, topic, value }));
  const ledgerPages = [], eventPages = [];
  let previous = Buffer.alloc(32);
  const window = convert => ({ oldestLedger: 39, latestLedger: 43, oldestLedgerCloseTime: convert(closeTime(39)), latestLedgerCloseTime: convert(closeTime(43)) });
  for (let ledger = fromLedger; ledger <= throughLedger; ledger++) {
    const anchor = ledgerAnchor(ledger, closeTime(ledger), 100, 30, previous);
    previous = Buffer.from(anchor.hash, 'hex');
    ledgerPages.push(reply({ ...window(Number), cursor: String(ledger), ledgers: [anchor] }));
    eventPages.push(reply({ ...window(String), cursor: cursor(toid(ledger + 1, 0) - 1n, 0xffffffff), events: wireEvents.filter(row => row.ledger === ledger) }));
  }
  p.firstLedgerHash = ledgerPages[0].result.ledgers[0].hash;
  const review = { exercise: 'confidential-wallet', revision: 'a'.repeat(40), operator: 'Shipyard', network: Networks.TESTNET, protocol: 30,
    resetAnchor: { ledger: String(fromLedger), ledgerHash: ledgerPages[0].result.ledgers[0].hash }, confidentialWallet: p, actions };
  const capture = { format: 'bagle-wallet-capture/1', fixture: p.fixture, token, registry, auditorId: p.auditorId, auditorPublicKey: p.auditorPublicKey,
    fromLedger, throughLedger, accounts: ['a', 'b'].map((role, i) => ({ address: profiles[role], auditorId: p.auditorId,
      spendingKey: hash(60 + i).repeat(2), viewingPublicKey: hash(62 + i).repeat(2),
      receivingBalance: '00'.repeat(64), spendableBalance: hash(64 + i).repeat(2) })), events };
  const captureText = JSON.stringify(capture);
  const scope = { format: 'bagle-wallet-scope/1', fixture: p.fixture, review: pin(review), sdkCommit: SDK_COMMIT, protocolCommit: OZ_COMMIT,
    role: 'auditor', holders: ['a', 'b'].map(role => ({ address: profiles[role], consent: p.consents[role] })), token,
    auditor: { registry, id: p.auditorId, publicKey: p.auditorPublicKey }, fromLedger, throughLedger,
    expiresAt: Date.now() + 60_000, captureSha256: digest(captureText) };
  const scopeText = JSON.stringify(scope);
  const archive = JSON.stringify({ source, network: reply({ passphrase: Networks.TESTNET }), ledgerPages, eventPages });
  const records = events.map(({ txHash }, i) => ({ obligation: actions[i].obligation, hash: txHash }));
  return { review, records, scope, independent: { review, reviewDigest: pin(review), confidentialWallet: {
    scope: scopeText, scopeSha256: digest(scopeText), archive, archiveSha256: digest(archive), capture: captureText,
  } } };
}

test('the exact wallet review holds dispatch, and swapping an equally shaped holder or invoking the wrong function blocks the scope', () => {
  const { review } = fixture();
  assert.match(prepare(review).blockers[0], /Dispatch held/);
  review.actions[4].recipient = profiles.a;
  assert.match(prepare(review).blockers[0], /reviewed wallet action/);
  review.actions[4].recipient = profiles.b;
  review.actions[4].intent.function = 'transfer';
  assert.match(prepare(review).blockers[0], /reviewed wallet action/);
});

test('original capture observations reject a substituted obligation or duplicate transaction', () => {
  const { review, records } = fixture();
  assert.deepEqual(observe(review, records.slice(0, 6)).missing, [review.actions[6].obligation]);
  records[1].hash = records[0].hash;
  assert.throws(() => observe(review, records), /evidence refused/);
  records[1].hash = hash(51);
  records[1].obligation = records[0].obligation;
  assert.throws(() => observe(review, records), /evidence refused/);
});

test('matching public activity is partial only, with no confidential transfer amount, balances, commitments, or raw proof in the report', async () => {
  for (const label of ['local-fixture', 'unverified-rpc-export']) {
    const { review, records, independent } = fixture(label);
    const result = await audit(review, observe(review, records), independent);
    assert.equal(result.verified, false);
    const publicHistory = result.claims['browser-public-history'];
    assert.equal(publicHistory.status, 'matched');
    assert.equal(result.claims['testnet-invocations'].status, 'missing');
    assert.equal(result.claims['private-reconciliation-and-refusals'].status, 'missing');
    assert.deepEqual(publicHistory.publicActivity.filter(row => 'amount' in row).map(row => [row.type, row.amount]),
      [['deposit', '100'], ['withdraw', '12']]);
    assert.doesNotMatch(JSON.stringify(result), /spendableBalance|receivingBalance|b_tilde|private-view-secret/);
  }
});

test('a valid independently pinned but different holder consent refuses the report and cross-role profile opening', async () => {
  const { review, records, scope, independent } = fixture();
  const evidence = independent.confidentialWallet;
  await assert.rejects(openReviewedInspection(review, 'a', { scopeBytes: Buffer.from(evidence.scope), approvedScopeDigest: evidence.scopeSha256 }),
    /evidence refused/);
  scope.holders[1].consent = 'another-holder-consent';
  evidence.scope = JSON.stringify(scope);
  evidence.scopeSha256 = digest(evidence.scope);
  const result = await audit(review, observe(review, records), independent);
  assert.equal(result.claims['browser-public-history'].status, 'mismatch');
  assert.equal(result.verified, false);
});

test('private reconciliation distinguishes receiving from spendable and rejects a changed reload without exposing the private views', () => {
  const { review } = fixture();
  const checkpoints = [
    ['opening', 40, 2, 0, 0, 0, 0], ['deposit', 40, 3, 100, 0, 0, 0], ['merge-a', 41, 4, 0, 100, 0, 0],
    ['transfer', 41, 5, 0, 63, 37, 0], ['merge-b', 42, 6, 0, 63, 0, 37], ['reload-b', 42, 6, 0, 63, 0, 37],
    ['closing', 42, 7, 0, 63, 0, 25],
  ];
  const rows = ['register', 'register', 'deposit', 'merge', 'transfer', 'merge', 'withdraw'].map((type, i) => ({
    type, txHash: hash(50 + i), ...(type === 'transfer' ? { amount: '37' } : {}),
  }));
  const views = Object.fromEntries(checkpoints.map(([name, throughLedger, count, ra, sa, rb, sb]) => {
    const a = { address: profiles.a, receiving: String(ra), spendable: String(sa) };
    const b = { address: profiles.b, receiving: String(rb), spendable: String(sb) };
    return [name, { a: { ...a, role: 'holder', throughLedger }, b: { ...b, role: 'holder', throughLedger },
      auditor: { role: 'auditor', throughLedger, balances: [a, b], activity: rows.slice(0, count) } }];
  }));
  const publicActivity = rows.map(row => row.type === 'transfer' ? { type: row.type, txHash: row.txHash } : row);
  const matched = comparePrivateWalletViews(review, views, publicActivity);
  assert.equal(matched.status, 'private-views-matched');
  assert.doesNotMatch(JSON.stringify(matched), /receiving|spendable|txHash/);
  const advanced = structuredClone(views);
  advanced['reload-b'].b.receiving = '37';
  advanced['reload-b'].b.spendable = '0';
  assert.throws(() => comparePrivateWalletViews(review, advanced, publicActivity), /evidence refused/);
  views.transfer.auditor.activity[4] = { ...views.transfer.auditor.activity[4], txHash: hash(90) };
  assert.throws(() => comparePrivateWalletViews(review, views, publicActivity), /evidence refused/);
});

test('a matched browser capture with original transaction substitution does not verify', async () => {
  const { review, records, independent } = fixture();
  records[4].hash = hash(99);
  const result = await audit(review, observe(review, records), independent);
  assert.equal(result.claims['browser-public-history'].status, 'mismatch');
  assert.equal(result.verified, false);
});
