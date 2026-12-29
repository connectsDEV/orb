import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { contextFor, exampleDigest, sha256 } from './proof.mjs';
import { networkPassphrase } from './ledger.mjs';
import { deployment, evidence, meeting, participants, transaction } from './ledger-fixture.mjs';
import { buildReceipt, verifyReceipt } from './receipt.mjs';
import { verifyProof } from './operator.mjs';

const local = readFileSync(new URL('./evidence/local.json', import.meta.url));
const fixture = () => JSON.parse(local);
const encoded = record => Buffer.from(JSON.stringify(record));
const context = contextFor(fixture());

test('local certificate verifies but cannot be corroborated through any RPC', async () => {
  assert.deepEqual(await verifyReceipt(local, {digest:exampleDigest, context}), {status:'valid', context});
  const result = await verifyReceipt(local, {digest:exampleDigest, context, rpc:'not-an-RPC-endpoint'});
  assert.deepEqual(result, {status:'unavailable', context});
});

test('queued operator verification cannot substitute a valid proof for another context', async () => {
  const input = fixture();
  input.meetingId = input.meetingId === '1' ? '2' : '1';
  const other = contextFor(input);
  input.publicSignals.splice(0, 2, ...[other.slice(0, 32), other.slice(32)].map(n => BigInt('0x' + n).toString()));
  const pending = verifyProof(input, other);
  Object.assign(input, fixture());
  await assert.rejects(pending, /Invalid verdict proof/);
});

test('explicit paid pins are validated instead of falling back to process configuration', async () => {
  const parties = participants();
  const deployed = deployment(parties).record;
  const {pins} = parties;
  const statement = {...fixture(), networkPassphrase, contractId:pins.contractId};
  const context = contextFor(statement);
  const [hi, lo] = [context.slice(0, 32), context.slice(32)].map(value => BigInt('0x' + value).toString());
  statement.publicSignals = [hi, lo, '1', '2', '3', '4', '5', '6', '7', '2'];
  const archive = ({signer, func, authorization, events}, ledger) =>
    evidence(transaction(signer, func, authorization), ledger, events);
  const seal = archive(meeting(parties, 'seal', {context,
    firstSix:['1', '2', '3', '5', '6', '7'].map(value => value.padStart(64, '0'))}), 12);
  const certify = archive(meeting(parties, 'certify', {context, finalCommitment:'4'.padStart(64, '0')}), 13);
  const bytes = encoded(buildReceipt(statement, pins, {deployment:deployed, seal, certify}));
  const digest = sha256(bytes);
  await assert.rejects(verifyReceipt(bytes, {digest, context, pins:null}), /evidence fields/);
  await assert.rejects(verifyReceipt(bytes, {digest, context, pins:{...pins, artist:pins.author}}), /invalid release/);
  await assert.rejects(verifyReceipt(bytes, {digest, context, pins:{...pins, codeHash:'e3'.repeat(32)}}), /differs from release pins/);
});

test('changed digest and mismatched context fail separately', async () => {
  const otherContext = contextFor({...fixture(), meetingId:'2'});
  await assert.rejects(verifyReceipt(local, {digest:'0'.repeat(64)}), /digest mismatch/);
  await assert.rejects(verifyReceipt(local, {digest:exampleDigest, context:otherContext}), /Wrong meeting context/);
  await assert.rejects(verifyReceipt(local, {digest:exampleDigest, context:['ab'.repeat(32)]}), /Expected context/);
});

test('re-digesting a changed outcome does not turn it into a valid receipt', async () => {
  const changed = fixture();
  changed.publicSignals[9] = changed.publicSignals[9] === '0' ? '1' : '0';
  const bytes = encoded(changed);
  await assert.rejects(verifyReceipt(bytes, {digest:sha256(bytes), context}), /Invalid verdict proof/);
});

test('evidence cannot carry private inputs or inject an endpoint', async () => {
  for (const record of [
    {...fixture(), ballots:[1]},
    {...fixture(), networkPassphrase:'Test SDF Network ; September 2015', contractId:'untrusted', rpc:'https://unsafe.invalid/'},
  ]) {
    const bytes = encoded(record);
    await assert.rejects(verifyReceipt(bytes, {digest:sha256(bytes)}), /evidence fields/);
  }
});

test('escaped duplicate keys cannot hide private data behind the public schema', async () => {
  const bytes = Buffer.from(`{"game\\u0049d":{"ballots":[1]},${JSON.stringify(fixture()).slice(1)}`);
  await assert.rejects(verifyReceipt(bytes, {digest:sha256(bytes)}), /Duplicate receipt field/);
});

test('receipt assembly refuses substitution and same-ledger certification even with individually matching transactions', () => {
  const parties = participants();
  const {pins} = parties;
  const deployed = deployment(parties).record;
  const statement = {...fixture(), networkPassphrase, contractId:pins.contractId};
  const context = contextFor(statement);
  const [hi, lo] = [context.slice(0, 32), context.slice(32)].map(value => BigInt('0x' + value).toString());
  const commitments = Array.from({length:7}, (_, i) => (i + 1).toString(16).padStart(64, '0'));
  const firstSix = commitments.filter((_, index) => index !== 3);
  statement.publicSignals = [hi, lo, '1', '2', '3', '4', '5', '6', '7', '2'];
  const seal = meeting(parties, 'seal', {context, firstSix});
  const certify = meeting(parties, 'certify', {context, finalCommitment:commitments[3]});
  const archive = ({signer, func, authorization, events}, ledger) =>
    evidence(transaction(signer, func, authorization), ledger, events);
  const records = {deployment:deployed, seal:archive(seal, 12), certify:archive(certify, 12)};
  assert.throws(() => buildReceipt(statement, pins, records), /ledger order/);
  const substituted = {...statement, publicSignals:[hi, lo, '8', ...statement.publicSignals.slice(3)]};
  assert.throws(() => buildReceipt(substituted, pins, records), /contract invocation/);
});
