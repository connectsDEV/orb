import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import test from 'node:test';
import { audit, checkActivation, fleetSteps, observe, prepare } from './shared-fleet.mjs';

const { Address, Networks, StrKey, xdr } =
  createRequire(new URL('../../tools/stellar/package.json', import.meta.url))('@stellar/stellar-sdk');
const { scvBytes, scvMap, scvSymbol, scvU32, scvVec } = xdr.ScVal;
const digest = value => createHash('sha256').update(value).digest('hex');
const pin = value => digest(JSON.stringify(value));
const hash = n => Buffer.alloc(32, n).toString('hex');
const account = n => StrKey.encodeEd25519PublicKey(Buffer.alloc(32, n));
const bytes = n => scvBytes(Buffer.alloc(32, n));
const wire = value => value.toXDR('base64');
const result = data => ({ jsonrpc: '2.0', id: 1, result: data });

function contract(owner, salt) {
  const preimage = xdr.ContractIdPreimage.contractIdPreimageFromAddress(new xdr.ContractIdPreimageFromAddress({
    address: Address.fromString(owner).toScAddress(), salt,
  }));
  const id = createHash('sha256').update(Buffer.from('00000008', 'hex'))
    .update(Buffer.from(digest(Networks.TESTNET), 'hex')).update(preimage.toXDR()).digest();
  return StrKey.encodeContract(id);
}
const mapped = (factory, ...args) => contract(factory, Buffer.from(digest(scvVec(args).toXDR()), 'hex'));

function ledger(sequence = 11, previousLedgerHash = hash(1)) {
  const header = new xdr.LedgerHeader({ ledgerVersion: 30, ledgerSeq: sequence, previousLedgerHash,
    txSetResultHash: hash(2), bucketListHash: hash(3), scpValue: new xdr.StellarValue({ txSetHash: hash(4),
      closeTime: 1010n + BigInt(sequence), upgrades: [], ext: xdr.StellarValueExt.stellarValueBasic() }),
    totalCoins: 0n, feePool: 0n, inflationSeq: 0, idPool: 0n, baseFee: 100, baseReserve: 5000000, maxTxSetSize: 1000,
    skipList: Array(4).fill(hash(0)), ext: xdr.LedgerHeaderExt.v0() });
  const id = digest(header.toXDR());
  return { id, raw: result({ oldestLedger: 11, latestLedger: sequence, cursor: String(sequence), ledgers: [{ sequence, hash: id,
    ledgerCloseTime: String(header.scpValue.closeTime), headerXdr: wire(new xdr.LedgerHeaderHistoryEntry({ hash: id, header,
      ext: xdr.LedgerHeaderHistoryEntryExt.v0() })) }] }) };
}

function fixture() {
  const roles = { deployer: account(1), issuer: account(2), reviewer: account(3), operator: account(4), creatorA: account(5),
    creatorB: account(6), player: account(7) };
  const factory = { id: contract(roles.deployer, Buffer.alloc(32, 30)), wasmHash: hash(20) };
  const issuers = Object.fromEntries([['a', 31, 35, roles.creatorA], ['b', 32, 36, roles.creatorB],
    ['pinned', 33, 35, roles.creatorA], ['late', 34, 36, roles.creatorB]].map(([role, salt, project, creator]) => [role,
    { id: mapped(factory.id, scvSymbol('issuer'), bytes(project), bytes(salt)), project: hash(project), creator }]));
  const plan = { format: 'bagle/fleet-testnet-pins/v1', factory, baselineHash: hash(21), candidateHash: hash(22), baseEpoch: 0,
    releaseId: 1, review: { expiresAt: 85, probe: mapped(factory.id, scvSymbol('probe'), scvU32(1)) }, issuers,
    inventory: { player: roles.player, prior: 'spring', next: 'summer', other: 'other' } };
  const signals = wire(scvVec(Array.from({ length: 10 }, () => bytes(0))));
  const proof = wire(scvMap(['a', 'b', 'c'].map((field, i) => new xdr.ScMapEntry({ key: scvSymbol(field),
    val: scvBytes(Buffer.alloc(i === 1 ? 128 : 64)) }))));
  const controls = { verifier: { contract: StrKey.encodeContract(Buffer.alloc(32, 45)), wasmHash: hash(46), instanceHash: hash(47),
    context: hash(0), meetingHash: hash(48), signals, proof }, payments: { payer: account(51), author: account(52), artist: account(53) },
  room: { projectId: 'beacon-example', buildId: 'beacon-2.1', roomId: 'fleet-proof', buildHash: hash(50) } };
  const review = { exercise: 'shared-fleet', operator: 'Shipyard', revision: '1'.repeat(40), network: Networks.TESTNET, protocol: 30,
    rpc: 'https://soroban-testnet.stellar.org', roles, contract: factory.id, wasmHash: factory.wasmHash,
    resetAnchor: { ledger: '11', ledgerHash: ledger().id }, limits: { runs: 1, usdMicros: '0', assets: { XLM: '0' }, fees: '9999' },
    sharedFleet: { plan, factorySalt: hash(30), issuerSalts: { a: hash(31), b: hash(32), pinned: hash(33), late: hash(34) },
      controls, controlsDigest: pin(controls) } };
  const { steps } = fleetSteps(review);
  review.actions = steps.map(({ id, action }) => ({ obligation: id, ...action, minLedger: '11',
    maxLedger: id === 'rollback' ? '95' : '80', minTime: '1020', maxTime: id === 'rollback' ? '1440' : '1400',
    maxResourceFee: '100', maxInclusionFee: '100' }));
  review.limits.fees = String(review.actions.length * 200);
  return review;
}
const action = (review, id) => review.actions.find(item => item.obligation === id);
const scArgs = intent => intent.args.map(encoded => xdr.ScVal.fromXDR(encoded, 'base64'));

test('prepares real factory calls, late enrollment at the new epoch and the separately authorized rollback', () => {
  const review = fixture();
  const { intents, blockers, keys, controlKeys } = prepare(review);
  assert.deepEqual(blockers, []);
  assert.equal(new Set([...keys, ...controlKeys]).size, keys.length + controlKeys.length);
  const methods = intents.map(entry => entry.intent.method);
  const start = methods.indexOf('propose');
  assert.deepEqual(methods.slice(start, start + 8), ['propose', 'rehearse_forward', 'rehearse_backward', 'review',
    'verify', 'verify', 'activate', 'activate']);
  assert.equal(scArgs(action(review, 'create-a').intent)[2].value, 0);
  assert.equal(scArgs(action(review, 'create-late').intent)[2].value, 1);
  const denied = action(review, 'denied-activate');
  const activation = action(review, 'activate');
  const rollback = action(review, 'rollback');
  assert.equal(denied.signer, review.roles.creatorA);
  assert.equal(denied.intent.outcome, 'failed');
  assert.equal(denied.intent.sourceAuth, false);
  assert.deepEqual(denied.intent.args, activation.intent.args);
  assert.equal(rollback.signer, review.roles.operator);
  assert.deepEqual(rollback.intent.coauthorizers, [review.roles.issuer]);
  assert.deepEqual(rollback.intent.args, activation.intent.args);
  assert.ok(intents.indexOf(activation) < intents.indexOf(action(review, 'create-late')));
  assert.ok(intents.indexOf(action(review, 'equip-active-late')) < intents.indexOf(rollback));
  assert.ok(intents.indexOf(rollback) < intents.indexOf(action(review, 'equip-restored-next-late')));
});

for (const [label, mutate, error] of [
  ['changed enrollment epoch', r => { action(r, 'create-late').intent.args[2] = wire(scvU32(0)); }, /create-late/],
  ['pin substituted for an enrolled issuer', r => { action(r, 'show-active-b').recipient = r.sharedFleet.plan.issuers.pinned.id; }, /show-active-b/],
  ['reused issuer salt', r => { r.sharedFleet.issuerSalts.pinned = r.sharedFleet.issuerSalts.a; }, /salt/],
  ['wrong release reviewer', r => { action(r, 'review').signer = r.roles.operator; }, /review/],
  ['rollback without issuer assent', r => { action(r, 'rollback').intent.coauthorizers.pop(); }, /rollback/],
  ['rollback expires before activation', r => { action(r, 'rollback').maxTime = '1399'; }, /rollback window/],
  ['activation at the proposal expiry', r => { action(r, 'activate').maxLedger = '85'; }, /proposal expiry/],
  ['aggregate fee one stroop over the cap', r => { r.limits.fees = String(Number(r.limits.fees) - 1); }, /exposure/],
  ['unapproved network', r => { r.network = Networks.PUBLIC; }, /network/],
]) test(`refuses ${label}`, () => {
  const review = fixture();
  mutate(review);
  assert.throws(() => prepare(review), error);
});

test('missing reviewed controls hold the release without discarding the reviewed intents', () => {
  const review = fixture();
  delete review.sharedFleet.controls;
  const prepared = prepare(review);
  assert.deepEqual(prepared.intents, review.actions);
  assert.match(prepared.blockers.join('; '), /controls required/);
  assert.throws(() => checkActivation(review, {}, hash(81), 1021000), { code: 'held' });
});

test('readiness cannot be supplied by an unpinned or substituted rollback', () => {
  const review = fixture();
  const evidence = { reviewHash: pin(review), rollbackHash: pin(action(review, 'rollback')), source: review.rpc,
    grantHash: hash(83), rollbackReservationHash: hash(84), expiresAt: 1441000 };
  assert.throws(() => checkActivation(review, evidence, null, 1021000), { code: 'held' });
  assert.throws(() => checkActivation(review, { ...evidence, rollbackHash: hash(90) }, pin(evidence), 1021000), /independent pin/);
  assert.throws(() => checkActivation(review, evidence, pin(evidence), 1021000), { code: 'held' });
  const expired = { ...evidence, expiresAt: 1020000 };
  assert.throws(() => checkActivation(review, expired, pin(expired), 1021000), /rollback window/);
});

const record = (review, entry, index) => {
  const txHash = hash(index + 100);
  return { obligation: entry.obligation, hash: txHash, raw: { transaction: result({ status: entry.intent.outcome === 'failed' ? 'FAILED' : 'SUCCESS',
    txHash, feeBump: false, ledger: 12, oldestLedger: 11, latestLedger: 12, applicationOrder: index + 1 }) } };
};
function independent(review, archive) {
  const approved = { reviewHash: pin(review), source: review.rpc, archiveDigest: pin(archive) };
  return { ...archive, review: approved, reviewDigest: pin(approved) };
}

test('readback reports the planned denied attempt separately and holds missing transaction history', () => {
  const review = fixture();
  const rows = review.actions.map((entry, i) => record(review, entry, i));
  const refused = rows.find(row => row.obligation === 'denied-activate');
  const missing = rows.find(row => row.obligation === 'rollback');
  missing.raw.transaction = result({ status: 'NOT_FOUND' });
  const observations = observe(review, rows);
  assert.equal(observations.records.find(row => row.hash === refused.hash).status, 'failed');
  assert.deepEqual(observations.missing, ['rollback']);
  assert.equal(audit(review, observations, {}).verified, false);
  refused.raw.transaction.result.status = 'SUCCESS';
  assert.throws(() => observe(review, rows), /observation status/);
});

test('pinned but disconnected headers or hash-only receipts cannot verify fleet execution', () => {
  const review = fixture();
  const rows = review.actions.map((entry, i) => record(review, entry, i));
  const observations = observe(review, rows);
  const anchor = ledger();
  const archive = { actions: rows, cuts: {}, network: result({ passphrase: Networks.TESTNET }),
    ledgers: [anchor.raw, ledger(12, hash(99)).raw] };
  assert.throws(() => audit(review, observations, independent(review, archive)), /disconnected/);
  archive.ledgers[1] = ledger(12, anchor.id).raw;
  assert.throws(() => audit(review, observations, independent(review, archive)), /missing or oversized XDR/);
  const pinned = independent(review, archive);
  pinned.actions = [];
  assert.throws(() => audit(review, observations, pinned), /independent archive/);
});
