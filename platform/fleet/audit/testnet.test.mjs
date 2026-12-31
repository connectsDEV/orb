import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { fleetTestnetKeys, observeFleetTestnetCut, verifyFleetTestnetState } from './testnet.mjs';

const { Address, Networks, StrKey, xdr } = createRequire(new URL('../../../kit/package.json', import.meta.url))('@stellar/stellar-sdk/base');
const sha256 = input => createHash('sha256').update(input).digest('hex');
const numberHash = n => Buffer.alloc(32, n).toString('hex');
const id = n => StrKey.encodeContract(Buffer.alloc(32, n));
const account = n => StrKey.encodeEd25519PublicKey(Buffer.alloc(32, n));
const addr = value => Address.fromString(value).toScVal();
const { scvSymbol: symbol, scvVec: vec, scvU32: u32, scvBool: bool } = xdr.ScVal;
const tuple = (...items) => vec(items);
const storageKey = (name, ...fields) => tuple(symbol(name), ...fields);
const bytes = hex => xdr.ScVal.scvBytes(Buffer.from(hex, 'hex'));
const mapEntry = (key, val) => new xdr.ScMapEntry({ key, val });
const struct = fields => xdr.ScVal.scvMap(Object.keys(fields).sort().map(name => mapEntry(symbol(name), fields[name])));
const wasm = n => Buffer.from([0, 97, 115, 109, 1, 0, 0, 0, 0, 2, 1, n]); // tiny Wasm with one named custom section
const ext = xdr.ExtensionPoint.v0();
const persistent = xdr.ContractDataDurability.persistent;
const phases = ['reviewed', 'activated', 'rolledBack'];
const instanceKey = xdr.ScVal.scvLedgerKeyContractInstance();
const tag = xdr.ScVal.scvExecutableTag('seasonal-badges');

// Nonempty cells are the actual award/selection ledgers of this exercise, not values derived from the reader's rules.
const inventoryCuts = {
  reviewed: {
    a: { spring: 95, equipped: ['spring', 96] },
    b: { spring: 95, other: 94, equipped: ['spring', 96] },
    pinned: { spring: 95, equipped: ['spring', 96] },
    late: null,
  },
  activated: {
    a: { spring: 95, summer: 102, equipped: ['summer', 103] },
    b: { spring: 95, summer: 103, other: 94, equipped: ['summer', 103] },
    pinned: { spring: 95, equipped: ['spring', 96] },
    late: { summer: 103, equipped: ['summer', 104] },
  },
  rolledBack: {
    a: { spring: 95, summer: 102, equipped: ['summer', 103] },
    b: { spring: 95, summer: 103, other: 94, equipped: ['summer', 103] },
    pinned: { spring: 95, equipped: ['spring', 96] },
    late: { summer: 103, equipped: ['summer', 104] },
  },
};

function fixture() {
  const codes = [wasm(65), wasm(66), wasm(67)];
  const [wasmHash, baselineHash, candidateHash] = codes.map(sha256);
  const prior = { hash: bytes(baselineHash), version: u32(1) };
  const candidate = { hash: bytes(candidateHash), version: u32(2) };
  const inventory = { player: account(5), prior: 'spring', next: 'summer', other: 'other' };
  const factory = { id: id(10), wasmHash };
  const a = { id: id(11), project: numberHash(1), creator: account(6) };
  const b = { id: id(12), project: numberHash(2), creator: account(7) };
  const issuers = { a, b, pinned: { ...a, id: id(13) }, late: { ...b, id: id(14) } };
  const review = { expiresAt: 108, probe: id(15) };
  const pins = { format: 'bagle/fleet-testnet-pins/v1', factory, baselineHash, candidateHash, releaseId: 7,
    baseEpoch: 0, review, issuers, inventory, cuts: {} };
  const captures = {}, keys = {};
  for (const [phaseIndex, phase] of phases.entries()) {
    const sequence = [100, 104, 109][phaseIndex];
    const activated = phase === 'activated';
    const reviewed = phase === 'reviewed';
    const release = activated ? candidate : prior;
    const header = new xdr.LedgerHeader({ ledgerVersion: 30, ledgerSeq: sequence,
      previousLedgerHash: numberHash(sequence - 1), txSetResultHash: numberHash(30), bucketListHash: numberHash(31),
      scpValue: new xdr.StellarValue({ txSetHash: numberHash(32), closeTime: 1000n + BigInt(sequence), upgrades: [],
        ext: xdr.StellarValueExt.stellarValueBasic() }),
      totalCoins: 0n, feePool: 0n, inflationSeq: 0, idPool: 0n, baseFee: 100, baseReserve: 5000000, maxTxSetSize: 1000,
      skipList: Array(4).fill(numberHash(0)), ext: xdr.LedgerHeaderExt.v0() });
    const hash = sha256(header.toXDR());
    pins.cuts[phase] = { sequence, hash };
    const entries = [], requested = [];
    const record = (label, key, data, lastModifiedLedgerSeq) => {
      const encodedKey = key.toXDR('base64');
      requested.push(encodedKey);
      keys[label] = encodedKey;
      if (data) entries.push({ key: encodedKey, xdr: data.toXDR('base64'), lastModifiedLedgerSeq, liveUntilLedgerSeq: 200 });
    };
    const contractData = (label, contract, key, val, modified) => {
      const identity = { contract: Address.fromString(contract).toScAddress(), key, durability: persistent };
      record(label, xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData(identity)), val &&
        xdr.LedgerEntryData.contractData(new xdr.ContractDataEntry({ ...identity, ext, val })), modified);
    };
    const instance = (label, contract, executable, fields, modified) => contractData(label, contract, instanceKey,
      executable && xdr.ScVal.scvContractInstance(new xdr.ScContractInstance({ executable,
        storage: Object.keys(fields).sort().map(name => mapEntry(storageKey(name), fields[name])) })), modified);
    const direct = hash => xdr.ContractExecutable.contractExecutableWasm(hash);
    const ref = xdr.ContractExecutable.contractExecutableExternalRef(new xdr.ContractExecutableExternalRef({
      executableOwner: Address.fromString(factory.id).toScAddress(), tag: 'seasonal-badges',
    }));
    for (const [index, name] of ['factoryCode', 'baselineCode', 'candidateCode'].entries()) {
      const code = codes[index], hash = sha256(code);
      record(name, xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash })),
        xdr.LedgerEntryData.contractCode(new xdr.ContractCodeEntry({ hash, code, ext: xdr.ContractCodeEntryExt.v0() })), 90);
    }
    const fields = { Active: struct({ epoch: u32(phaseIndex), release: struct(release) }), Baseline: struct(prior),
      LastId: u32(7), Roles: struct({ issuer: addr(account(31)), reviewer: addr(account(32)), operator: addr(account(33)) }) };
    if (reviewed) fields.Review = struct({ id: u32(7), candidate: struct(candidate), expires_at: u32(review.expiresAt),
      probe: addr(review.probe), phase: storageKey('Reviewed') });
    if (activated) fields.Rollback = struct({ id: u32(7), prior: struct(prior) });
    if (phase === 'rolledBack') fields.Stopped = bool(true);
    const transition = [90, 102, 108][phaseIndex];
    instance('factory', factory.id, direct(wasmHash), fields, reviewed ? 99 : transition);
    contractData('resolver', factory.id, tag, release.hash, transition);
    for (const [role, project] of [['a', a], ['b', b]]) {
      contractData(`${role}:project`, factory.id, storageKey('Project', bytes(project.project)),
        struct({ creator: addr(project.creator), enrolled: bool(true), open: bool(true) }), 93);
    }
    for (const [role, issuer] of Object.entries(issuers)) {
      const { id, creator, project } = issuer;
      const inventoryAtCut = inventoryCuts[phase][role];
      instance(role, id, !inventoryAtCut ? null : role === 'pinned' ? direct(baselineHash) : ref,
        { Factory: addr(factory.id), Issuer: struct({ creator: addr(creator), project: bytes(project) }) }, role === 'late' ? 103 : 93);
      for (const badge of ['spring', 'summer', 'other']) {
        const awardLedger = inventoryAtCut?.[badge];
        contractData(`${role}:${badge}`, id, storageKey('Badge', addr(inventory.player), symbol(badge)),
          awardLedger ? xdr.ScVal.scvVoid() : null, awardLedger);
      }
      const equipped = inventoryAtCut?.equipped;
      contractData(`${role}:equipped`, id, storageKey('Equipped', addr(inventory.player)),
        equipped ? symbol(equipped[0]) : null, equipped?.[1]);
    }
    captures[phase] = { format: 'bagle/fleet-testnet-state/v1', network: { passphrase: Networks.TESTNET },
      ledger: { id: hash, sequence, headerXdr: header.toXDR('base64') }, request: { keys: requested },
      snapshot: { latestLedger: sequence, entries } };
  }
  return { pins, captures, keys };
}

const serialize = captures => Object.fromEntries(Object.entries(captures).map(([phase, capture]) => [phase, JSON.stringify(capture)]));
const row = (cut, key) => cut.snapshot.entries.find(entry => entry.key === key);
function changeValue(record, val) {
  const original = xdr.LedgerEntryData.fromXDR(record.xdr, 'base64').value;
  record.xdr = xdr.LedgerEntryData.contractData(new xdr.ContractDataEntry({ ...original, val })).toXDR('base64');
}

function changeFactory(cut, keys, field, replacement) {
  const record = row(cut, keys.factory);
  const current = xdr.LedgerEntryData.fromXDR(record.xdr, 'base64').value.val.value;
  const key = storageKey(field).toXDR('base64');
  const storage = current.storage.filter(entry => entry.key.toXDR('base64') !== key);
  if (replacement) storage.push(mapEntry(storageKey(field), replacement));
  changeValue(record, xdr.ScVal.scvContractInstance(new xdr.ScContractInstance({ executable: current.executable, storage })));
}

// Exercise the operator CLI from files as well as the library seam; this fixture is not evidence of Testnet origin.
test('compares actual serialized ledger entries across activation and rollback without a qualification verdict', t => {
  const { pins, captures } = fixture();
  const files = serialize(captures);
  assert.deepEqual(new Set(fleetTestnetKeys(pins)), new Set(captures.activated.request.keys));
  const dir = mkdtempSync(join(tmpdir(), 'bagle-fleet-observation-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, data] of Object.entries({ pins: JSON.stringify(pins), ...files })) writeFileSync(join(dir, `${name}.json`), data);
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('./testnet.mjs', import.meta.url)), 'compare',
    ...['pins', ...phases].map(name => join(dir, `${name}.json`))], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.operation, 'held');
  assert.equal(report.inclusion, 'not-verified');
  assert.deepEqual(report.cuts.map(({ sequence, epoch, releaseHash }) => [sequence, epoch, releaseHash]),
    [[100, 0, pins.baselineHash], [104, 1, pins.candidateHash], [109, 2, pins.baselineHash]]);
});

for (const [name, phase, mutate, error] of [
  ['missing enrolled issuer', 'activated', (c, k) => { c.snapshot.entries = c.snapshot.entries.filter(e => e.key !== k.b); }, /missing b instance/],
  ['omitted request for absent early late instance', 'reviewed', (c, k) => { c.request.keys = c.request.keys.filter(key => key !== k.late); }, /request keys/],
  ['unexpected entry disguised by its requested key', 'activated', (c, k) => { row(c, k.b).xdr = row(c, k.a).xdr; }, /b instance.*key/],
  ['outsider made enrolled', 'activated', (c, k) => {
    const pinned = row(c, k.pinned), data = xdr.LedgerEntryData.fromXDR(pinned.xdr, 'base64').value;
    const a = xdr.LedgerEntryData.fromXDR(row(c, k.a).xdr, 'base64').value;
    changeValue(pinned, xdr.ScVal.scvContractInstance(new xdr.ScContractInstance({ storage: data.val.value.storage,
      executable: a.val.value.executable })));
  }, /pinned executable/],
  ['stale resolver hash', 'activated', (c, k, p) => changeValue(row(c, k.resolver), bytes(p.baselineHash)), /resolver hash/],
  ['expired resolver', 'activated', (c, k) => { row(c, k.resolver).liveUntilLedgerSeq = 103; }, /resolver.*expired/],
  ['wrong ledger cut', 'activated', c => { c.snapshot.latestLedger--; }, /ledger cut/],
  ['wrong ledger header bytes', 'activated', (c, _k, _p, all) => { c.ledger.headerXdr = all.reviewed.ledger.headerXdr; }, /ledger header/],
  ['wrong executable under the correct key', 'activated', (c, k) => { row(c, k.candidateCode).xdr = row(c, k.baselineCode).xdr; }, /candidate code/],
  ['mutated bytes with same embedded executable hash', 'activated', (c, k, p) => {
    row(c, k.candidateCode).xdr = xdr.LedgerEntryData.contractCode(new xdr.ContractCodeEntry({
      hash: p.candidateHash, code: wasm(68), ext: xdr.ContractCodeEntryExt.v0(),
    })).toXDR('base64');
  }, /candidate code/],
  ['lost rollback write', 'rolledBack', (c, k) => { c.snapshot.entries = c.snapshot.entries.filter(e => e.key !== k['late:summer']); }, /late.*summer/],
  ['changed roster membership', 'activated', (c, k, p) => changeValue(row(c, k['b:project']),
    struct({ creator: addr(p.issuers.b.creator), enrolled: bool(false), open: bool(true) })), /project b.*membership/],
  ['changed pinned selection', 'rolledBack', (c, k) => changeValue(row(c, k['pinned:equipped']), symbol('summer')), /pinned.*equipped/],
  ['wrong factory epoch', 'activated', (c, k, p) => changeFactory(c, k, 'Active', struct({
    epoch: u32(2), release: struct({ hash: bytes(p.candidateHash), version: u32(2) }),
  })), /wrong active epoch/],
  ['wrong rollback release ID', 'activated', (c, k, p) => changeFactory(c, k, 'Rollback', struct({
    id: u32(8), prior: struct({ hash: bytes(p.baselineHash), version: u32(1) }),
  })), /rollback record.*release ID/],
  ['reviewed proposal with a higher release counter', 'reviewed', (c, k) => changeFactory(c, k, 'LastId', u32(8)), /release counter.*reviewed/],
  ['rollback record alongside a reviewed Classic proposal', 'reviewed', (c, k, p) => changeFactory(c, k, 'Rollback', struct({
    id: u32(6), prior: struct({ hash: bytes(p.baselineHash), version: u32(1) }),
  })), /reviewed.*rollback record/],
  ['rollback record still live after supposed rollback', 'rolledBack', (c, k, p) => changeFactory(c, k, 'Rollback', struct({
    id: u32(7), prior: struct({ hash: bytes(p.baselineHash), version: u32(1) }),
  })), /rollback record was not consumed/],
  ['existing award predating its issuer', 'reviewed', (c, k) => {
    row(c, k['b:other']).lastModifiedLedgerSeq = 92;
  }, /b badge other.*issuer creation/],
  ['new award predating activation', 'activated', (c, k) => {
    row(c, k['a:summer']).lastModifiedLedgerSeq = 101;
  }, /a badge summer.*activation window/],
  ['late award predating late instance creation', 'activated', (c, k) => {
    row(c, k['late:summer']).lastModifiedLedgerSeq = 102;
  }, /late badge summer.*issuer creation/],
  ['selection predating the selected award', 'activated', (c, k) => {
    row(c, k['b:equipped']).lastModifiedLedgerSeq = 102;
  }, /b equipped.*predates its award/],
  ['a new selection written after the activated cut', 'rolledBack', (c, k) => {
    row(c, k['late:equipped']).lastModifiedLedgerSeq = 108;
  }, /late equipped.*activation window/],
  ['malformed XDR', 'activated', (c, k) => { row(c, k.resolver).xdr = 'AAAAAA=='; }, /resolver.*invalid XDR/],
  ['duplicate row', 'activated', (c, k) => { c.snapshot.entries.push({ ...row(c, k.resolver) }); }, /duplicate/],
  ['non-Testnet source', 'activated', c => { c.network.passphrase = Networks.PUBLIC; }, /Testnet/],
]) {
  test(`rejects ${name} in serialized observation intake`, () => {
    const { pins, captures, keys } = fixture();
    mutate(captures[phase], keys, pins, captures);
    assert.throws(() => observeFleetTestnetCut(pins, phase, JSON.stringify(captures[phase])), error);
  });
}

test('intakes a reviewed cut without invented future ledger pins', () => {
  const { pins, captures } = fixture();
  const { cuts, ...plan } = pins;
  assert.deepEqual(new Set(fleetTestnetKeys(plan)), new Set(captures.reviewed.request.keys));
  const report = observeFleetTestnetCut({ ...plan, cuts: { reviewed: cuts.reviewed } }, 'reviewed', JSON.stringify(captures.reviewed));
  assert.equal(report.cut.ledgerHash, cuts.reviewed.hash);
  assert.equal(report.operation, 'held');
});

for (const [phase, entry, changedLedger, error] of [
  ['activated', 'b:other', 95, /b other award.*modified between cuts/],
  ['rolledBack', 'late:summer', 104, /late next award.*modified between cuts/],
  ['rolledBack', 'late:equipped', 103, /late selection.*modified between cuts/],
  ['activated', 'pinned:equipped', 97, /pinned selection.*modified between cuts/],
]) {
  test(`rejects a different ${entry} modification ledger at ${phase} even when the payload and cut window agree`, () => {
    const { pins, captures, keys } = fixture();
    row(captures[phase], keys[entry]).lastModifiedLedgerSeq = changedLedger;
    // The contradiction only appears when the separately valid cuts are compared.
    observeFleetTestnetCut(pins, phase, JSON.stringify(captures[phase]));
    assert.throws(() => verifyFleetTestnetState(pins, serialize(captures)), error);
  });
}

test('rejects a stale resolver even if its payload agrees with activated state', () => {
  const { pins, captures, keys } = fixture();
  row(captures.activated, keys.resolver).lastModifiedLedgerSeq = 100;
  assert.throws(() => verifyFleetTestnetState(pins, serialize(captures)), /activation.*ledger/);
});

test('cannot transplant unchanged payload bytes to a different independently pinned proposal', () => {
  const { pins, captures } = fixture();
  pins.releaseId = 8;
  assert.throws(() => verifyFleetTestnetState(pins, serialize(captures)), /reviewed proposal/);
});
