import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// Resolve the existing kit lock, and use the SDK's base/XDR entrypoint rather than its RPC client.
const { Address, Networks, StrKey, xdr } = createRequire(new URL('../../../kit/package.json', import.meta.url))('@stellar/stellar-sdk/base');
const protocol = 30;
const phases = ['reviewed', 'activated', 'rolledBack'];
const roles = ['a', 'b', 'pinned', 'late'];
const liveTag = 'seasonal-badges';
const { scvSymbol: symbol, scvVec: vector } = xdr.ScVal;
const variant = (name, ...fields) => vector([symbol(name), ...fields]);
const base64 = value => value.toXDR('base64');
const sha256 = value => createHash('sha256').update(value).digest('hex');
const digest = value => typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value);
const u32 = value => Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
const sequence = value => u32(value) && value > 0;
const contract = value => typeof value === 'string' && StrKey.isValidContract(value);
const principal = value => contract(value) || (typeof value === 'string' && StrKey.isValidEd25519PublicKey(value));
const address = value => Address.fromString(value).toScAddress();
const same = (a, b) => a != null && b != null && base64(a) === base64(b);
const distinct = values => new Set(values).size === values.length;
const wasmMagic = Buffer.from('0061736d01000000', 'hex');
const utf8 = new TextDecoder('utf-8', { fatal: true });

function requireThat(condition, label) {
  if (!condition) throw new Error(`Fleet Testnet state: ${label}`);
}

function exact(value, keys, label) {
  requireThat(value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === keys.length &&
    keys.every(key => Object.hasOwn(value, key)), `${label}: unexpected or missing fields`);
}

function json(bytes, limit, label) {
  requireThat(typeof bytes === 'string' || bytes instanceof Uint8Array, `${label}: expected serialized UTF-8 JSON`);
  requireThat((typeof bytes === 'string' ? Buffer.byteLength(bytes) : bytes.length) <= limit, `${label}: input too large`);
  return JSON.parse(typeof bytes === 'string' ? bytes : utf8.decode(bytes));
}

function validatePlan(plan) {
  exact(plan, ['format', 'factory', 'baselineHash', 'candidateHash', 'releaseId', 'baseEpoch', 'review', 'issuers', 'inventory'], 'plan');
  const { factory, baselineHash, candidateHash, releaseId, baseEpoch, review, issuers, inventory } = plan;
  requireThat(plan.format === 'bagle/fleet-testnet-pins/v1', 'unexpected plan format');
  exact(factory, ['id', 'wasmHash'], 'factory pin');
  const hashes = [factory.wasmHash, baselineHash, candidateHash];
  requireThat(contract(factory.id) && hashes.every(digest) && distinct(hashes), 'invalid or aliased factory and executable pins');
  requireThat(sequence(releaseId) && u32(baseEpoch) && baseEpoch <= 0xfffffffd, 'invalid release ID or starting epoch');
  exact(review, ['expiresAt', 'probe'], 'proposal pin');
  requireThat(sequence(review.expiresAt) && contract(review.probe), 'invalid reviewed proposal expiration or probe');
  exact(issuers, roles, 'issuer pins');
  for (const role of roles) {
    const issuer = issuers[role];
    exact(issuer, ['id', 'project', 'creator'], `${role} issuer pin`);
    requireThat(contract(issuer.id) && digest(issuer.project) && principal(issuer.creator), `${role}: invalid issuer pin`);
  }
  const { a, b, pinned, late } = issuers;
  requireThat(a.project !== b.project && pinned.project === a.project && pinned.creator === a.creator &&
    late.project === b.project && late.creator === b.creator, 'expected two enrolled projects with their pinned and late controls');
  exact(inventory, ['player', 'prior', 'next', 'other'], 'inventory pin');
  const badges = [inventory.prior, inventory.next, inventory.other];
  requireThat(principal(inventory.player) && distinct(badges) && badges.every(name => typeof name === 'string' &&
    /^[a-zA-Z0-9_]{1,32}$/u.test(name)), 'invalid inventory subject or badge symbols');
  requireThat(distinct([factory.id, review.probe, a.id, b.id, pinned.id, late.id, a.creator, b.creator, inventory.player]),
    'aliased factory, probe, issuers, creators or inventory subject');
}

function validatePins(pins, through = 'reviewed') {
  requireThat(pins?.cuts && typeof pins.cuts === 'object', 'missing pinned ledger cuts');
  const { cuts, ...plan } = pins;
  validatePlan(plan);
  const available = phases.slice(0, Object.keys(cuts).length);
  exact(cuts, available, 'ledger cut pins');
  requireThat(available.includes(through), `${through}: missing pinned ledger cut`);
  let previous = 0;
  const hashes = new Set();
  for (const phase of available) {
    exact(cuts[phase], ['sequence', 'hash'], `${phase} ledger cut pin`);
    const { sequence: ledger, hash } = cuts[phase];
    requireThat(sequence(ledger) && ledger > previous && digest(hash) && !hashes.has(hash), `${phase}: invalid or unordered ledger cut pin`);
    previous = ledger;
    hashes.add(hash);
  }
  requireThat(cuts.reviewed.sequence < plan.review.expiresAt, 'reviewed cut is at or after proposal expiration');
  return plan;
}

function dataKey(contract, key) {
  return xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({ contract, key,
    durability: xdr.ContractDataDurability.persistent }));
}

function codePins({ factory, baselineHash, candidateHash }) {
  return [['factory code', factory.wasmHash], ['baseline code', baselineHash], ['candidate code', candidateHash]];
}

function observationKeys(plan) {
  const keys = new Map();
  const add = (label, key) => keys.set(label, base64(key));
  const { factory, issuers, inventory } = plan;
  for (const [label, hash] of codePins(plan))
    add(label, xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash })));
  const owner = address(factory.id), instanceKey = xdr.ScVal.scvLedgerKeyContractInstance();
  add('factory instance', dataKey(owner, instanceKey));
  add('resolver', dataKey(owner, xdr.ScVal.scvExecutableTag(liveTag)));
  for (const role of ['a', 'b']) {
    const { project } = issuers[role];
    add(`project ${role}`, dataKey(owner, variant('Project', xdr.ScVal.scvBytes(Buffer.from(project, 'hex')))));
  }
  const player = Address.fromString(inventory.player).toScVal();
  for (const role of roles) {
    const issuer = address(issuers[role].id);
    add(`${role} instance`, dataKey(issuer, instanceKey));
    add(`${role} equipped`, dataKey(issuer, variant('Equipped', player)));
    for (const badge of [inventory.prior, inventory.next, inventory.other])
      add(`${role} badge ${badge}`, dataKey(issuer, variant('Badge', player, symbol(badge))));
  }
  return keys;
}

/** Prepare the exact request keys offline; cut coordinates are not required for this step. */
export function fleetTestnetKeys(pins) {
  if (pins && Object.hasOwn(pins, 'cuts')) return [...observationKeys(validatePins(pins)).values()];
  validatePlan(pins);
  return [...observationKeys(pins).values()];
}

function decode(type, encoded, limit, label) {
  requireThat(typeof encoded === 'string' && encoded.length > 0 && encoded.length <= limit, `${label}: missing or oversized XDR`);
  let value;
  try {
    value = type.fromXDR(encoded, 'base64');
  } catch {
    throw new Error(`Fleet Testnet state: ${label}: invalid XDR`);
  }
  requireThat(base64(value) === encoded, `${label}: noncanonical XDR`);
  return value;
}

function snapshotEntries(capture, cut, keys) {
  exact(capture, ['format', 'network', 'ledger', 'request', 'snapshot'], 'capture');
  requireThat(capture.format === 'bagle/fleet-testnet-state/v1', 'unexpected capture format');
  const { network, ledger, request, snapshot } = capture;
  exact(network, ['passphrase'], 'network');
  requireThat(network.passphrase === Networks.TESTNET, 'expected the Stellar Testnet passphrase');
  exact(ledger, ['id', 'sequence', 'headerXdr'], 'ledger');
  exact(snapshot, ['latestLedger', 'entries'], 'snapshot');
  requireThat(ledger.id === cut.hash && ledger.sequence === cut.sequence && snapshot.latestLedger === cut.sequence, 'wrong ledger cut');
  const header = decode(xdr.LedgerHeader, ledger.headerXdr, 32 * 1024, 'ledger header');
  requireThat(header.ledgerSeq === cut.sequence && header.ledgerVersion === protocol && sha256(header.toXDR()) === cut.hash,
    'ledger header sequence, Protocol 30 or hash differs from pinned cut');
  exact(request, ['keys'], 'request');
  const expected = new Map([...keys].map(([label, key]) => [key, label]));
  requireThat(Array.isArray(request.keys) && request.keys.length === expected.size && distinct(request.keys) &&
    request.keys.every(key => expected.has(key)), 'unexpected or missing request keys');
  requireThat(Array.isArray(snapshot.entries) && snapshot.entries.length <= expected.size, 'invalid entries array');
  const entries = new Map();
  for (const record of snapshot.entries) {
    exact(record, ['key', 'xdr', 'lastModifiedLedgerSeq', 'liveUntilLedgerSeq'], 'ledger entry');
    const label = expected.get(record.key);
    requireThat(label && !entries.has(label), 'unexpected or duplicate ledger entry');
    const { lastModifiedLedgerSeq: modified, liveUntilLedgerSeq: live } = record;
    requireThat(sequence(modified) && modified <= cut.sequence && sequence(live) && live >= cut.sequence,
      `${label}: stale, expired or future entry coordinates`);
    const entry = decode(xdr.LedgerEntryData, record.xdr, 2 * 1024 * 1024, label);
    if (entry.type === 'contractCode') {
      const { hash } = entry.value;
      requireThat(base64(xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash }))) === record.key,
        `${label}: contract code disagrees with requested key`);
    } else {
      requireThat(entry.type === 'contractData' && base64(xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData(entry.value))) === record.key,
        `${label}: contract data disagrees with requested key`);
    }
    entries.set(label, { value: entry.value, modified });
  }
  return entries;
}

function arm(value, type, label) {
  requireThat(value?.type === type, `${label}: expected ${type}`);
  return value.value;
}

function required(entries, label) {
  const entry = entries.get(label);
  requireThat(entry, `missing ${label}`);
  return entry;
}

function fields(entries, fieldName, label) {
  requireThat(Array.isArray(entries), `${label}: missing storage`);
  const result = new Map();
  for (const { key, val } of entries) {
    const name = fieldName(key);
    requireThat(!result.has(name), `${label}: duplicate storage field ${name}`);
    result.set(name, val);
  }
  return result;
}

function struct(value, keys, label) {
  const result = fields(arm(value, 'scvMap', label), key => arm(key, 'scvSymbol', label), label);
  requireThat(result.size === keys.length && keys.every(key => result.has(key)), `${label}: unexpected or missing fields`);
  return result;
}

function instance(entries, label) {
  const { value, modified } = required(entries, `${label} instance`);
  const { executable, storage } = arm(value.val, 'scvContractInstance', `${label} instance`);
  const state = fields(storage, key => {
    const tuple = arm(key, 'scvVec', `${label} storage key`);
    requireThat(tuple?.length === 1, `${label}: malformed storage key`);
    return arm(tuple[0], 'scvSymbol', `${label} storage key`);
  }, label);
  return { executable, state, modified };
}

function hashValue(value, label) {
  const bytes = arm(value, 'scvBytes', label);
  requireThat(bytes.value.length === 32, `${label}: expected 32 hash bytes`);
  return bytes.toString();
}

function checkRelease(value, hash, version, label) {
  const release = struct(value, ['hash', 'version'], label);
  requireThat(hashValue(release.get('hash'), label) === hash && arm(release.get('version'), 'scvU32', label) === version,
    `${label}: wrong release hash or version`);
}

function checkProposal(state, pins, phase) {
  if (phase === 'reviewed') {
    const label = 'reviewed proposal';
    const review = struct(state.get('Review'), ['id', 'candidate', 'expires_at', 'probe', 'phase'], label);
    requireThat(arm(review.get('id'), 'scvU32', label) === pins.releaseId &&
      arm(review.get('expires_at'), 'scvU32', label) === pins.review.expiresAt &&
      same(arm(review.get('probe'), 'scvAddress', label), address(pins.review.probe)) &&
      same(review.get('phase'), variant('Reviewed')), `${label}: wrong release ID, expiration, probe or review phase`);
    checkRelease(review.get('candidate'), pins.candidateHash, 2, `${label} candidate`);
    requireThat(arm(state.get('LastId'), 'scvU32', 'release counter') === pins.releaseId,
      'release counter differs from the reviewed proposal ID');
    requireThat(!state.has('Rollback'), 'reviewed Classic cut contains an unexpected rollback record');
    requireThat(!state.has('Stopped') || arm(state.get('Stopped'), 'scvBool', 'Stop') === false, 'factory was stopped at reviewed cut');
    requireThat(!state.has('StoppedEnrolled') || arm(state.get('StoppedEnrolled'), 'scvU32', 'enrolled Stop') === 0,
      'enrolled project was stopped at reviewed cut');
    return;
  }
  requireThat(!state.has('Review'), `${phase}: proposal review was not consumed`);
  // Other proposals can have been proposed and canceled after activation.
  requireThat(arm(state.get('LastId'), 'scvU32', 'release counter') >= pins.releaseId, 'release counter predates pinned release');
  if (phase === 'activated') {
    const label = 'rollback record';
    const rollback = struct(state.get('Rollback'), ['id', 'prior'], label);
    requireThat(arm(rollback.get('id'), 'scvU32', label) === pins.releaseId, `${label}: wrong release ID`);
    checkRelease(rollback.get('prior'), pins.baselineHash, 1, `${label} prior`);
  } else requireThat(!state.has('Rollback'), 'rollback record was not consumed');
}

function checkIssuer(entries, pins, role, phase, resolverLedger) {
  const label = `${role} instance`;
  const written = phase !== 'reviewed' && role !== 'pinned';
  const absent = phase === 'reviewed' && role === 'late';
  const reviewedLedger = pins.cuts.reviewed.sequence;
  let creationLedger;
  if (absent) requireThat(!entries.has(label), 'late instance was already present at reviewed cut');
  else {
    const { executable, state, modified } = instance(entries, role);
    creationLedger = modified;
    const { project, creator } = pins.issuers[role];
    requireThat(state.size === 2 && same(arm(state.get('Factory'), 'scvAddress', label), address(pins.factory.id)),
      `${label}: wrong factory binding`);
    const issuer = struct(state.get('Issuer'), ['project', 'creator'], label);
    requireThat(hashValue(issuer.get('project'), label) === project && same(arm(issuer.get('creator'), 'scvAddress', label), address(creator)),
      `${label}: wrong issuer project or creator`);
    if (role === 'pinned') {
      requireThat(arm(executable, 'contractExecutableWasm', 'pinned executable').toString() === pins.baselineHash,
        'pinned executable: wrong direct Wasm hash');
    } else {
      const ref = arm(executable, 'contractExecutableExternalRef', `${role} executable`);
      requireThat(same(ref.executableOwner, address(pins.factory.id)) && ref.tag.toStringStrict() === liveTag,
        `${role} executable: wrong resolver owner or tag`);
    }
    requireThat(role === 'late' ? creationLedger > reviewedLedger && creationLedger <= pins.cuts.activated.sequence &&
      (phase !== 'activated' || creationLedger >= resolverLedger) : creationLedger <= reviewedLedger,
    `${label}: instance modification does not match its enrollment cut`);
  }
  const { prior, next, other } = pins.inventory;
  // A lone rollback cut has no activation resolver row. Use the cut window,
  // then compare its write coordinates to the activated cut when both are supplied.
  const firstActivationLedger = phase === 'activated' ? resolverLedger : reviewedLedger + 1;
  const lastActivationLedger = pins.cuts.activated?.sequence;
  const ledgers = { instance: creationLedger };
  for (const [field, badge, owned] of [['prior award', prior, role !== 'late'], ['next award', next, written], ['other award', other, role === 'b']]) {
    const entryLabel = `${role} badge ${badge}`;
    if (!owned) {
      requireThat(!entries.has(entryLabel), `${entryLabel}: unexpected inventory entry`);
      continue;
    }
    const { value, modified } = required(entries, entryLabel);
    arm(value.val, 'scvVoid', entryLabel);
    requireThat(modified >= creationLedger, `${entryLabel}: award predates issuer creation`);
    if (badge === next) requireThat(modified >= firstActivationLedger && modified <= lastActivationLedger,
      `${entryLabel}: award falls outside the activation window`);
    else requireThat(modified <= reviewedLedger, `${entryLabel}: existing award postdates the reviewed cut`);
    ledgers[field] = modified;
  }
  const equipped = `${role} equipped`;
  if (absent) requireThat(!entries.has(equipped), `${equipped}: unexpected selection`);
  else {
    const { value, modified } = required(entries, equipped);
    requireThat(arm(value.val, 'scvSymbol', equipped) === (written ? next : prior), `${equipped}: wrong selected badge`);
    requireThat(modified >= ledgers[written ? 'next award' : 'prior award'], `${equipped}: selection predates its award`);
    if (written) requireThat(modified <= lastActivationLedger, `${equipped}: selection falls outside the activation window`);
    else requireThat(modified <= reviewedLedger, `${equipped}: original selection postdates the reviewed cut`);
    ledgers.selection = modified;
  }
  return ledgers;
}

function observe(pins, phase, serialized, keys) {
  const cut = pins.cuts[phase];
  const entries = snapshotEntries(json(serialized, 8 * 1024 * 1024, phase), cut, keys);
  for (const [label, expected] of codePins(pins)) {
    const { code, hash } = required(entries, label).value;
    requireThat(hash.toString() === expected && code.length > wasmMagic.length && wasmMagic.every((byte, i) => code[i] === byte) &&
      sha256(code) === expected, `${label}: wrong Wasm bytes`);
  }
  const factory = instance(entries, 'factory');
  requireThat(arm(factory.executable, 'contractExecutableWasm', 'factory executable').toString() === pins.factory.wasmHash,
    'factory executable: wrong Wasm hash');
  checkRelease(factory.state.get('Baseline'), pins.baselineHash, 1, 'baseline');
  checkProposal(factory.state, pins, phase);

  const activated = phase === 'activated';
  const releaseHash = activated ? pins.candidateHash : pins.baselineHash;
  const epoch = pins.baseEpoch + phases.indexOf(phase);
  const release = struct(factory.state.get('Active'), ['release', 'epoch'], 'active release');
  requireThat(arm(release.get('epoch'), 'scvU32', 'active epoch') === epoch, `${phase}: wrong active epoch`);
  checkRelease(release.get('release'), releaseHash, activated ? 2 : 1, 'active release');
  const resolver = required(entries, 'resolver');
  requireThat(hashValue(resolver.value.val, 'resolver hash') === releaseHash, `${phase}: stale or changed resolver hash`);
  requireThat(factory.modified >= resolver.modified, `${phase}: resolver modified after the factory state`);
  if (activated) requireThat(resolver.modified > pins.cuts.reviewed.sequence && resolver.modified < pins.review.expiresAt,
    'activation resolver did not change within the reviewed proposal ledger window');
  if (phase === 'rolledBack') requireThat(resolver.modified > pins.cuts.activated.sequence, 'rollback resolver predates the activation ledger cut');
  for (const role of ['a', 'b']) {
    const label = `project ${role}`;
    const project = struct(required(entries, label).value.val, ['creator', 'enrolled', 'open'], label);
    requireThat(same(arm(project.get('creator'), 'scvAddress', label), address(pins.issuers[role].creator)) &&
      arm(project.get('enrolled'), 'scvBool', label) === true, `${label}: changed creator or membership`);
    const open = arm(project.get('open'), 'scvBool', label);
    requireThat(phase !== 'reviewed' || open, `${label}: closed at reviewed cut`);
  }
  const issuerLedgers = roles.map(role => checkIssuer(entries, pins, role, phase, resolver.modified));
  return { summary: { phase, sequence: cut.sequence, ledgerHash: cut.hash, epoch, releaseHash, resolverLedger: resolver.modified }, issuerLedgers };
}

const held = { comparison: 'matched-serialized-state', testnet: 'not-verified', inclusion: 'not-verified', operation: 'held' };

/** Validate one serialized cut in isolation. Neither the Testnet passphrase nor a matching payload establishes its origin. */
export function observeFleetTestnetCut(pins, phase, serialized) {
  requireThat(phases.includes(phase), 'unknown cut phase');
  const keys = observationKeys(validatePins(pins, phase));
  return { ...held, factory: pins.factory.id, releaseId: pins.releaseId, cut: observe(pins, phase, serialized, keys).summary };
}

/** Compare the reviewed, activated and immediately post-rollback state cuts without any dispatch authority. */
export function verifyFleetTestnetState(pins, serialized) {
  const keys = observationKeys(validatePins(pins, 'rolledBack'));
  exact(serialized, phases, 'serialized cuts');
  const cuts = phases.map(phase => observe(pins, phase, serialized[phase], keys));
  for (const [index, role] of roles.entries()) {
    const [reviewed, activated, rolledBack] = cuts.map(cut => cut.issuerLedgers[index]);
    for (const [entry, ledger] of Object.entries(activated)) {
      const prior = reviewed[entry];
      const changedOnActivation = entry === 'selection' && role !== 'pinned';
      requireThat(ledger === rolledBack[entry] && (prior === undefined || changedOnActivation || ledger === prior),
        `${role} ${entry} was modified between cuts`);
    }
  }
  return { ...held, factory: pins.factory.id, releaseId: pins.releaseId, cuts: cuts.map(cut => cut.summary) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [command, ...args] = process.argv.slice(2);
  try {
    let result;
    const loadPins = () => json(readFileSync(args[0]), 16 * 1024, 'pins');
    if (command === 'keys' && args.length === 1) result = { keys: fleetTestnetKeys(loadPins()) };
    else if (command === 'cut' && args.length === 3) result = observeFleetTestnetCut(loadPins(), args[1], readFileSync(args[2]));
    else if (command === 'compare' && args.length === 4) result = verifyFleetTestnetState(loadPins(),
      Object.fromEntries(phases.map((phase, index) => [phase, readFileSync(args[index + 1])])));
    else {
      console.error('Usage: node platform/fleet/audit/testnet.mjs keys <plan-or-pins.json> | cut <pins.json> <reviewed|activated|rolledBack> <capture.json> | compare <pins.json> <reviewed.json> <activated.json> <rolledBack.json>');
      process.exitCode = 2;
    }
    if (result) console.log(JSON.stringify(result));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
