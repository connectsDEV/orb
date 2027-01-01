import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ARTIFACT, EXERCISE, PROJECT } from '../index.mjs';
import { DAY, digest } from '../policy.mjs';
import { openTransferReview } from '../transfer-review.mjs';
import { consentRoles, journalFixture, oftQuote, receipts, snapshot } from '../rehearsal-fixtures.mjs';
import { inspectOftCut, readOftObservation } from './evidence.mjs';
import { controlledOftPair, observeOftPreflight } from './preflight.mjs';

const { Asset, Networks, StrKey } = createRequire(new URL('../../../kit/package.json', import.meta.url))('@stellar/stellar-sdk/base');
const h = value => value.repeat(32);
const evm = value => `0x${value.repeat(20)}`;
const padded = value => `${'00'.repeat(12)}${value.repeat(20)}`;
const contract = value => StrKey.encodeContract(Buffer.from(h(value), 'hex'));
const account = value => StrKey.encodeEd25519PublicKey(Buffer.from(h(value), 'hex'));
const networks = {
  stellar: { eid: 40600, endpoint: 'CALTBA5S6GRJEHAXFP45LGGLKWWAF7HTZCPNUBUJF2HWWRRLQNV35AIV',
    epoch: 'synthetic-stellar-cut', oft: contract('51'), asset: new Asset('OFTLOCAL', account('53')).contractId(Networks.TESTNET),
    issuer: account('53'), assetCode: 'OFTLOCAL', account: account('60'), decimals: 7 },
  sepolia: { eid: 40161, endpoint: '0x6edce65403992e310a62460808c4b910d972f10f', epoch: 'synthetic-sepolia-cut',
    oft: evm('54'), asset: evm('55'), issuer: null, assetCode: null, account: evm('61'), decimals: 18 },
};
const wireIds = { stellar: { oft: h('51'), account: h('60') }, sepolia: { oft: padded('54'), account: padded('61') } };
const channels = {
  forward: { sendLibrary: contract('56'), options: '0003', sourceFeePayer: account('57'), destinationFeePayer: evm('61') },
  reverse: { sendLibrary: evm('59'), options: '0003', sourceFeePayer: evm('61'), destinationFeePayer: account('57') },
};
const delta = (left, change) => (BigInt(left) + BigInt(change)).toString();
const int = (value, bytes) => BigInt(value).toString(16).padStart(bytes * 2, '0');

function capture(selection, { nonce = 1n << 63n, guid = h('ab'), serial = 0 } = {}) {
  const { proposal: plan, snapshot: state, selectedAt } = selection;
  const { direction, planId, operation, debit, credit } = plan;
  const source = plan.source.network;
  const target = plan.target.network;
  const s = networks[source];
  const d = networks[target];
  const channel = channels[direction];
  const { sender, receiver, recipient } = { sender: wireIds[source].oft, receiver: wireIds[target].oft,
    recipient: wireIds[target].account };
  const balances = (account, asset, before, after) => ({ account, asset, before, after, usableBefore: before, usableAfter: after });
  const anchor = (network, pin, peer, serial, offset) => ({ network, epoch: pin.epoch, height: 123456 + serial,
    blockHash: h(int(1 + serial, 1)), txIndex: 1, txHash: h(int(16 + serial, 1)), at: selectedAt + offset,
    success: true, final: true, peer });
  // Synthetic fixtures construct the standard encoded fields in wire order, not decoded provider summaries.
  const packet = ['01', int(nonce, 8), int(s.eid, 4), sender, int(d.eid, 4), receiver, guid, recipient, '00000000000f4240'].join('');
  return { operation, planId, direction, source: {
    ...anchor(source, s, receiver, serial, 100),
    packetSent: { emitter: s.endpoint, index: 1, bytes: packet, sendLibrary: channel.sendLibrary, options: channel.options },
    oftSent: { emitter: s.oft, index: 2, guid, dstEid: d.eid, from: s.account, sentLd: debit, receivedLd: debit },
    send: { amountLd: delta(debit, 3), minAmountLd: debit, lzTokenFee: '0' },
    token: balances(s.account, s.asset, state.sourceAvailable, delta(state.sourceAvailable, -BigInt(debit))),
    native: balances(channel.sourceFeePayer, source === 'stellar' ? 'XLM' : 'ETH', '10000', '9766'),
    fees: { [`${source}-messaging`]: '111', [`${source}-execution`]: '123' },
  }, destination: {
    ...anchor(target, d, sender, serial + 32, 200),
    packetDelivered: { emitter: d.endpoint, index: target === 'stellar' ? 7 : 8,
      origin: { srcEid: s.eid, sender, nonce: nonce.toString() }, receiver: d.oft },
    oftReceived: { emitter: d.oft, index: target === 'stellar' ? 8 : 7, guid, srcEid: s.eid, to: d.account, receivedLd: credit },
    token: balances(d.account, d.asset, state.targetAvailable, delta(state.targetAvailable, credit)),
    native: balances(channel.destinationFeePayer, target === 'stellar' ? 'XLM' : 'ETH', '1000', '959'),
    fees: { [`${target}-execution`]: '41' },
  } };
}

function exactSend(selection, options) {
  const record = capture(selection, options);
  record.source.send.amountLd = selection.proposal.debit;
  for (const tx of [record.source, record.destination]) {
    const { payer } = selection.proposal.fees.find(fee => fee.network === tx.network);
    const before = selection.snapshot.feeBalances[payer];
    const after = delta(before, BigInt(tx.native.after) - BigInt(tx.native.before));
    Object.assign(tx.native, { before, usableBefore: before, after, usableAfter: after });
  }
  return record;
}

function journal(t) {
  const dir = mkdtempSync(join(tmpdir(), 'bagle-oft-cut-'));
  const f = journalFixture(join(dir, 'book.db'));
  t.after(() => {
    f.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return f;
}

function publish(f, obligation, direction = 'forward') {
  const { host, roles, now } = f;
  const state = snapshot('oft', obligation, now, { direction });
  assert.equal(observeOftPreflight(host, roles.observer, state, oftQuote(state, controlledOftPair)).ready, true);
  const proposal = host.propose(roles.proposer, { obligation, lane: 'oft', direction });
  assert.equal(proposal.status, 'proposed');
  return { snapshot: state, selectedAt: state.at, proposal };
}

function reserveSynthetic({ host, roles, now }, { proposal }) {
  const id = `${proposal.direction}-approval`;
  host.grant(roles.owner, { id, planId: proposal.planId, project: PROJECT, exercise: EXERCISE, artifact: ARTIFACT,
    issuedAt: now, expiresAt: now + 60_000, fixtureEndsAt: now + 300_000 });
  for (const role of consentRoles(proposal)) host.consent(roles[role], id, proposal.planId);
  host.reserve(roles.operator, proposal.planId, id);
  return id;
}

function creditSynthetic({ host, roles, now }, { proposal }, envelope) {
  const result = receipts(proposal, envelope, now, 'delivered');
  const observation = host.recordSettlement(roles.observer, proposal.operation, proposal.direction, result);
  assert.equal(host.reconcile(roles.operator, proposal.operation, proposal.direction, observation).status, 'credited');
}

function bindOft(f, book, selection, review, record) {
  const { selectedAt, proposal: { planId, operation, direction } } = selection;
  const grantId = reserveSynthetic(f, selection);
  const terms = { planId, operation, direction, grantId, lane: 'oft', provenance: 'synthetic',
    artifactDigest: h('61'), envelopeDigest: direction === 'forward' ? h('62') : h('63'),
    laneDigest: digest(review.networks, review.channels), sourceTx: record.source.txHash,
    sourceEpoch: record.source.epoch, destinationEpoch: record.destination.epoch, selectedAt, approvalTx: null };
  const pin = digest(terms);
  book.bind(f.roles.owner, terms, pin);
  return { planId, grantId, pin };
}

function reviewed(selections, records = selections.map(selection => capture(selection))) {
  const encoded = Buffer.from(JSON.stringify({ format: 'oft-evidence/v1', provenance: 'synthetic', records }));
  return { encoded, review: { provenance: 'synthetic', captureSha256: createHash('sha256').update(encoded).digest('hex'),
    networks: structuredClone(networks),
    channels: Object.fromEntries(selections.map(({ proposal: { direction } }) => [direction, structuredClone(channels[direction])])),
    selections } };
}

test('journal OFT evidence must preserve the published selection, dispatch chronology, and pending source', t => {
  const f = journal(t);
  const { roles, host } = f;
  const book = openTransferReview({ path: f.path, principals: roles, clock: () => f.now });
  try {
    const selected = publish(f, 'evidence-attachment');
    const record = exactSend(selected);
    const completed = reviewed([selected], [record]);
    const { planId, grantId, pin } = bindOft(f, book, selected, completed.review, record);
    const attach = ({ review, encoded }) => book.observeOft(roles.observer, planId, pin, review, encoded);
    f.now += 50;
    const simulated = host.dispatch(roles.operator, planId, grantId);
    f.now += 1000;
    const later = snapshot('oft', selected.snapshot.obligation, f.now);
    host.observe(roles.observer, later);
    const other = structuredClone(completed.review);
    other.channels.forward.options = '000301';
    assert.throws(() => attach({ ...completed, review: other }), /Unreviewed OFT path/);
    const substituted = structuredClone(completed.review);
    substituted.selections[0].snapshot.sourceAvailable = '90000000';
    assert.throws(() => attach({ ...completed, review: substituted }), /Changed OFT snapshot/);

    assert.throws(() => attach(reviewed([selected])), /dust-free/);
    for (const side of ['source', 'destination']) {
      const reused = structuredClone(record);
      reused[side].blockHash = simulated.dispatch;
      assert.throws(() => attach(reviewed([selected], [reused])), /simulated/);
      const mismatch = structuredClone(record);
      for (const key of ['before', 'after', 'usableBefore', 'usableAfter']) {
        mismatch[side].native[key] = delta(mismatch[side].native[key], 1n);
      }
      assert.equal(observe(selected, [selected], [mismatch]).status, 'observed');
      assert.throws(() => attach(reviewed([selected], [mismatch])), /opening fee balance/);
    }
    const beforeDispatch = { ...record, source: { ...record.source, at: selected.selectedAt + 49 } };
    assert.equal(observe(selected, [selected], [beforeDispatch]).status, 'observed');
    assert.throws(() => attach(reviewed([selected], [beforeDispatch])));
    const outside = { ...record, source: { ...record.source, at: selected.proposal.dueAt } };
    f.now += 10;
    assert.throws(() => attach(reviewed([selected], [outside])), /outside the selected window/);
    f.now--;
    assert.throws(() => attach(completed), /backwards/);
    assert.equal(book.inspect(roles.auditor, planId, pin).evidence, null);
    f.now++;
    const pending = attach(reviewed([selected], [{ ...record, destination: null }]));
    assert.equal(pending.status, 'pending');
    assert.equal(pending.destinationTx, null);

    const future = { ...record, destination: { ...record.destination, at: f.now + 2 } };
    const changed = exactSend(selected, { nonce: (1n << 63n) + 1n });
    f.now += 1;
    for (const invalid of [future, changed]) {
      assert.equal(observe(selected, [selected], [invalid]).status, 'observed');
      assert.throws(() => attach(reviewed([selected], [invalid])));
    }
    assert.deepEqual(book.inspect(roles.auditor, planId, pin).evidence, pending);
    const observation = attach(completed);
    assert.equal(observation.status, 'observed');
    assert.equal(observation.packetId, h('ab'));
    assert.equal(observation.destinationTx, h('30'));
    assert.throws(() => book.observeReference(roles.observer, planId, pin, observation), /OFT requires/);
    const report = book.inspect(roles.auditor, planId, pin);
    assert.deepEqual(report.evidence, observation);
    assert.equal(report.transferPass, false);
    assert.equal(report.journalStatus, 'unknown');
  } finally { book.close(); }
});

test('journal OFT rejects an owner-pinned capture for a substituted destination account', t => {
  const f = journal(t);
  const { host, roles } = f;
  const book = openTransferReview({ path: f.path, principals: roles, clock: () => f.now });
  const selected = publish(f, 'evidence-substituted-recipient');
  const record = exactSend(selected);
  const replacement = evm('64');
  replacePacketField(record.source.packetSent, 113, padded('64'));
  record.destination.oftReceived.to = replacement;
  record.destination.token.account = replacement;
  const { review, encoded } = reviewed([selected], [record]);
  review.networks.sepolia.account = replacement;

  // The standalone reader checks consistency with independently supplied review pins.
  assert.equal(readOftObservation(review, encoded, {
    proposal: selected.proposal, selectedAt: selected.selectedAt,
  }).status, 'observed');

  try {
    const { planId, grantId, pin } = bindOft(f, book, selected, review, record);
    host.dispatch(roles.operator, planId, grantId);
    f.now += 1000;
    assert.throws(() => book.observeOft(roles.observer, planId, pin, review, encoded), /Unreviewed OFT path/);
    assert.equal(book.inspect(roles.auditor, planId, pin).evidence, null);
  } finally { book.close(); }
});

function inspect(selections, records) {
  const { review, encoded } = reviewed(selections, records);
  return inspectOftCut(review, encoded);
}

function observe({ proposal, selectedAt }, selections, records) {
  const { review, encoded } = reviewed(selections, records);
  return readOftObservation(review, encoded, { proposal, selectedAt });
}

function swapDestinationEventIndices({ destination: { packetDelivered, oftReceived } }) {
  [packetDelivered.index, oftReceived.index] = [oftReceived.index, packetDelivered.index];
}

function replacePacketField(packet, position, value) {
  packet.bytes = packet.bytes.slice(0, position * 2) + value + packet.bytes.slice(position * 2 + value.length);
}

test('published reserve selection joins a pinned standard packet without conferring transfer status', t => {
  const selected = publish(journal(t), 'shortfall');
  const result = inspect([selected]);
  const [transfer] = result.transfers;
  assert.equal(result.provenance, 'synthetic');
  assert.equal(result.externallyVerified, false);
  assert.equal(result.transferPass, false);
  assert.equal(transfer.operation, selected.proposal.operation);
  assert.equal(transfer.status, 'linked');
  assert.equal(transfer.nonce, '9223372036854775808');
  assert.equal(transfer.sourceDebit, '10000000');
  assert.equal(transfer.dust, '3');
  assert.equal(transfer.usableCredit, '1000000000000000000');
  assert.equal(transfer.destination.eventIndex, 8);
  assert.equal(transfer.fees['stellar-messaging'], '111');
});

test('observation binds the current journal publication and separates the two network identities', t => {
  const selected = publish(journal(t), 'shortfall');
  const { proposal, selectedAt } = selected;
  const rawRecord = capture(selected);
  const { review, encoded } = reviewed([structuredClone(selected)], [rawRecord]);
  assert.deepEqual(readOftObservation(review, encoded, { proposal, selectedAt }), {
    operation: proposal.operation, direction: 'forward', planId: proposal.planId,
    sourceEpoch: 'synthetic-stellar-cut', destinationEpoch: 'synthetic-sepolia-cut',
    sourceTx: h('10'), packetId: h('ab'), destinationTx: h('30'), status: 'observed',
    sourceDigest: digest(rawRecord.source), receiptDigest: digest(rawRecord),
    sourceAt: rawRecord.source.at, destinationAt: rawRecord.destination.at,
    evidenceDigest: review.captureSha256, provenance: 'synthetic', externallyVerified: false, transferPass: false,
  });
  assert.throws(() => readOftObservation(review, encoded, { proposal, selectedAt: selectedAt + 1 }), /journal publication/);
});

test('observation rejects a replacement publication for the same operation', t => {
  const f = journal(t);
  const original = publish(f, 'shortfall');
  f.now += 1000;
  const replacement = publish(f, 'shortfall');
  assert.equal(replacement.proposal.operation, original.proposal.operation);
  assert.notEqual(replacement.proposal.planId, original.proposal.planId);
  assert.throws(() => observe(original, [replacement]), /journal publication/);
});

test('the same published scope supports a separately linked reverse encoding, not a retry', t => {
  const f = journal(t);
  const original = publish(f, 'shortfall');
  const grantId = reserveSynthetic(f, original);
  const envelope = f.host.dispatch(f.roles.operator, original.proposal.planId, grantId);
  creditSynthetic(f, original, envelope);
  f.now += 1000;
  const early = snapshot('oft', 'shortfall', f.now, { direction: 'reverse' });
  observeOftPreflight(f.host, f.roles.observer, early, oftQuote(early, controlledOftPair));
  assert.equal(f.host.propose(f.roles.proposer, {
    obligation: 'shortfall', lane: 'oft', direction: 'reverse',
  }).reason, 'rolling-debit-limit');
  f.now = original.selectedAt + DAY + 1;
  const returned = publish(f, 'shortfall', 'reverse');
  const forward = capture(original);
  const reverse = capture(returned, { guid: h('cd'), serial: 64 });
  const result = inspect([original, returned], [forward, reverse]);
  assert.equal(result.transfers[1].status, 'linked');
  assert.equal(result.transfers[1].sourceDebit, '1000000000000000000');
  assert.equal(result.transfers[1].usableCredit, '10000000');
  assert.equal(result.transfers[1].operation, result.transfers[0].operation);
  const observation = observe(returned, [original, returned], [forward, reverse]);
  assert.deepEqual({ operation: observation.operation, direction: observation.direction, planId: observation.planId,
    sourceEpoch: observation.sourceEpoch, destinationEpoch: observation.destinationEpoch, sourceTx: observation.sourceTx,
    packetId: observation.packetId, destinationTx: observation.destinationTx, status: observation.status }, {
    operation: original.proposal.operation, direction: 'reverse', planId: returned.proposal.planId,
    sourceEpoch: 'synthetic-sepolia-cut', destinationEpoch: 'synthetic-stellar-cut',
    sourceTx: h('50'), packetId: h('cd'), destinationTx: h('70'), status: 'observed',
  });
  assert.throws(() => observe(original, [original, returned], [forward, reverse]), /journal publication/);
  assert.throws(() => observe(returned, [returned, original], [forward, reverse]), /journal publication/);
  assert.throws(() => observe(returned, [original, returned], [reverse, forward]), /earlier linked original credit/);
  assert.throws(() => observe(returned, [returned], [reverse]), /earlier linked original credit/);
  const wrongStellarOrder = structuredClone(reverse);
  swapDestinationEventIndices(wrongStellarOrder);
  assert.throws(() => observe(returned, [original, returned], [forward, wrongStellarOrder]), /event order/);
  forward.destination = null;
  assert.throws(() => observe(returned, [original, returned], [forward, reverse]), /earlier linked original credit/);
});

test('journal reverse OFT evidence requires the observed and credited original publication and receipt', t => {
  const f = journal(t);
  const { host, roles } = f;
  const book = openTransferReview({ path: f.path, principals: roles, clock: () => f.now });
  try {
    const original = publish(f, 'evidence-return');
    const forward = exactSend(original);
    const forwardCut = reviewed([original], [forward]);
    const bound = bindOft(f, book, original, forwardCut.review, forward);
    const dispatched = host.dispatch(roles.operator, bound.planId, bound.grantId);
    f.now += 1000;
    assert.equal(book.observeOft(roles.observer, bound.planId, bound.pin, forwardCut.review, forwardCut.encoded).status, 'observed');
    creditSynthetic(f, original, dispatched);
    assert.equal(book.inspect(roles.auditor, bound.planId, bound.pin).journalStatus, 'credited');

    f.now = original.selectedAt + DAY + 1;
    const returned = publish(f, 'evidence-return', 'reverse');
    const reverse = exactSend(returned, { guid: h('cd'), serial: 64 });
    const reverseCut = reviewed([original, returned], [forward, reverse]);
    const { planId, grantId, pin } = bindOft(f, book, returned, reverseCut.review, reverse);
    host.dispatch(roles.operator, planId, grantId);
    f.now += 1000;
    const attach = ({ review, encoded }) => book.observeOft(roles.observer, planId, pin, review, encoded);

    const substituted = structuredClone(original);
    substituted.snapshot.dueAt += 1000;
    substituted.proposal.dueAt = substituted.snapshot.dueAt;
    assert.equal(observe(returned, [substituted, returned], [forward, reverse]).status, 'observed');
    assert.throws(() => attach(reviewed([substituted, returned], [forward, reverse])));

    const changed = structuredClone(forward);
    changed.destination.fees['sepolia-execution'] = '42';
    changed.destination.native.after = changed.destination.native.usableAfter = delta(changed.destination.native.before, -42n);
    assert.equal(observe(returned, [original, returned], [changed, reverse]).status, 'observed');
    assert.throws(() => attach(reviewed([original, returned], [changed, reverse])));

    const observation = attach(reverseCut);
    assert.equal(observation.status, 'observed');
    assert.equal(observation.packetId, h('cd'));
    assert.deepEqual(book.inspect(roles.auditor, planId, pin).evidence, observation);
  } finally { book.close(); }
});

test('export pin covers original bytes and synthetic provenance cannot be relabeled', t => {
  const { review, encoded } = reviewed([publish(journal(t), 'shortfall')]);
  assert.throws(() => inspectOftCut(review, Buffer.concat([encoded, Buffer.from('\n')])), /independently pinned/);
  assert.throws(() => inspectOftCut({ ...review, provenance: 'external-assertions' }, encoded), /exact published OFT selections/);
});

test('classic asset identity cannot be substituted independently of the captured SAC', t => {
  const { review, encoded } = reviewed([publish(journal(t), 'shortfall')]);
  review.networks.stellar.issuer = account('50');
  assert.throws(() => inspectOftCut(review, encoded), /classic asset, issuer and testnet SAC/);
});

test('external assertions remain unauthenticated despite internally consistent linkage', t => {
  const { review, encoded } = reviewed([publish(journal(t), 'shortfall')]);
  // This scenario exercises the external-assertion schema with synthetic data, not actual network evidence.
  const asserted = Buffer.from(encoded.toString().replace('"provenance":"synthetic"', '"provenance":"external-assertions"'));
  const checked = inspectOftCut({ ...review, provenance: 'external-assertions',
    captureSha256: createHash('sha256').update(asserted).digest('hex') }, asserted);
  assert.equal(checked.transfers[0].status, 'linked');
  assert.equal(checked.externallyVerified, false);
  assert.equal(checked.transferPass, false);
});

test('a covered reserve can publish only abstention, not accept a substitute capture', t => {
  const f = journal(t);
  const selected = publish(f, 'shortfall');
  const captured = capture(selected);
  f.now += 1000;
  const covered = snapshot('oft', 'shortfall', f.now, { targetAvailable: '2000000000000000000' });
  observeOftPreflight(f.host, f.roles.observer, covered, oftQuote(covered, controlledOftPair));
  assert.deepEqual(f.host.propose(f.roles.proposer, { obligation: 'shortfall', lane: 'oft', direction: 'forward' }),
    { status: 'abstain', reason: 'reserve-covered' });
  assert.throws(() => inspect([{ ...selected, snapshot: covered, selectedAt: f.now }], [captured]), /selected treasury rules/);
});

test('valid delivery without a corroborated usable credit holds', t => {
  const selected = publish(journal(t), 'shortfall');
  const record = capture(selected);
  const pending = { ...record, destination: null };
  assert.equal(inspect([selected], [pending]).transfers[0].reason, 'no-destination-evidence');
  const waiting = observe(selected, [selected], [pending]);
  assert.equal(waiting.status, 'pending');
  assert.equal(waiting.sourceTx, h('10'));
  assert.equal(waiting.packetId, h('ab'));
  assert.equal(waiting.destinationEpoch, 'synthetic-sepolia-cut');
  assert.equal(waiting.destinationTx, null);
  assert.equal(waiting.transferPass, false);
  const noCredit = structuredClone(record);
  const token = noCredit.destination.token;
  token.after = token.before;
  token.usableAfter = token.usableBefore;
  noCredit.destination.oftReceived = null;
  assert.equal(inspect([selected], [noCredit]).transfers[0].reason, 'delivered-without-oft-credit');
  record.destination.token.usableAfter = record.destination.token.usableBefore;
  assert.equal(inspect([selected], [record]).transfers[0].reason, 'destination-credit-not-fully-usable');
  for (const unusable of [noCredit, record]) {
    const observation = observe(selected, [selected], [unusable]);
    assert.equal(observation.status, 'held');
    assert.equal(observation.destinationTx, h('30'));
    assert.equal(observation.transferPass, false);
  }
});

for (const [name, mutate, reason] of [
  ['unapproved EID', r => replacePacketField(r.source.packetSent, 9, '00009919'), /Packet EIDs/],
  ['wrong sender peer bytes', r => replacePacketField(r.source.packetSent, 13, h('61')), /Packet EIDs/],
  ['wrong receiver peer bytes', r => replacePacketField(r.source.packetSent, 49, padded('55')), /Packet EIDs/],
  ['wrong configured peer', r => { r.destination.peer = h('52'); }, /configured peer/],
  ['dirty EVM recipient padding', r => replacePacketField(r.source.packetSent, 113, `01${padded('61').slice(2)}`), /recipient/],
  ['wrong OFT amount', r => replacePacketField(r.source.packetSent, 145, '00000000000f4241'), /Post-dust/],
  ['requested amount outside the OFT shared-unit limit', r => { r.source.send.amountLd = '184467440737095516160'; }, /Post-dust/],
  ['unexpected compose bytes', r => { r.source.packetSent.bytes += h('ef'); }, /no compose/],
  ['wrong packet version', r => replacePacketField(r.source.packetSent, 0, '02'), /PacketV1/],
  ['wrong source emitter', r => { r.source.packetSent.emitter = networks.stellar.oft; }, /pinned emitter/],
  ['wrong source event GUID', r => { r.source.oftSent.guid = h('ff'); }, /OFTSent GUID/],
  ['wrong destination event GUID', r => { r.destination.oftReceived.guid = h('ff'); }, /OFTReceived GUID/],
  ['wrong destination origin nonce', r => { r.destination.packetDelivered.origin.nonce = '1'; }, /PacketDelivered origin/],
  ['reversed Sepolia delivery indices', swapDestinationEventIndices, /event order/],
  ['evidence for another epoch', r => { r.destination.epoch = 'older-testnet'; }, /pinned path/],
  ['an unfinalized receipt', r => { r.destination.final = false; }, /pinned path/],
  ['same transaction event position', r => { r.source.oftSent.index = r.source.packetSent.index; }, /Repeated OFT coordinate/],
  ['received-in-source-unit mismatch', r => { r.source.oftSent.receivedLd = r.destination.oftReceived.receivedLd; }, /Post-dust/],
  ['unremoved dust in debit', r => { r.source.token.after = delta(r.source.token.after, -3); }, /Usable OFT|OFT debit/],
  ['over-limit messaging fee', r => { r.source.fees['stellar-messaging'] = '1000001'; }, /selected bound/],
  ['native charges without balance movement', r => { r.destination.native.after = r.destination.native.before; }, /payer balances/],
  ['recipient balance attributed to another asset', r => { r.destination.token.asset = networks.sepolia.oft; }, /pinned asset/],
]) {
  test(`rejects a repinned capture with ${name}`, t => {
    const selected = publish(journal(t), 'shortfall');
    const record = capture(selected);
    mutate(record);
    assert.throws(() => observe(selected, [selected], [record]), reason);
  });
}

for (const [name, modify, reason] of [
  ['GUID across distinct transactions', (a, b) => {
    const guid = a.source.oftSent.guid;
    replacePacketField(b.source.packetSent, 81, guid);
    b.source.oftSent.guid = guid;
    b.destination.oftReceived.guid = guid;
  }, /Repeated OFT coordinate.*guid/],
  ['path nonce with a different GUID', (a, b) => {
    const nonce = a.destination.packetDelivered.origin.nonce;
    replacePacketField(b.source.packetSent, 1, int(nonce, 8));
    b.destination.packetDelivered.origin.nonce = nonce;
  }, /Repeated OFT coordinate.*nonce/],
  ['delivery position with a different transaction hash', (a, b) => {
    const { height, blockHash, txIndex } = a.destination;
    Object.assign(b.destination, { height, blockHash, txIndex });
  }, /Repeated OFT coordinate.*slot/],
  ['block-global EVM delivery log at a different transaction index', (a, b) => {
    const { height, blockHash, txIndex } = a.destination;
    Object.assign(b.destination, { height, blockHash, txIndex: txIndex + 1 });
  }, /Repeated OFT coordinate.*event/],
  ['source transaction at a different slot', (a, b) => { b.source.txHash = a.source.txHash; }, /Repeated OFT coordinate.*tx/],
]) {
  test(`refuses a repeated ${name} across the whole cut`, t => {
    const f = journal(t);
    const first = publish(f, 'first-shortfall');
    f.now += 1000;
    const second = publish(f, 'second-shortfall');
    const a = capture(first);
    const b = capture(second, { nonce: (1n << 63n) + 1n, guid: h('cd'), serial: 64 });
    modify(a, b);
    assert.throws(() => inspect([first, second], [a, b]), reason);
  });
}
