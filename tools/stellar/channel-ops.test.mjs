import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { Address, Networks, Operation, scValToNative, xdr } from '@stellar/stellar-sdk';
import { createChannelOps, deriveChannelInstance } from './channel-ops.mjs';

const fixture = JSON.parse(readFileSync(new URL('../../evidence/stellar-synthetic.json', import.meta.url), 'utf8'));
const { chain, channel, transactions } = fixture.ledger;
const { accounting, routes } = fixture.operator;
const releaseRecord = transactions.find(({ hash }) => hash === accounting.release.transactionHash);
const fundingRecord = transactions.find(({ hash }) => hash === accounting.movements[0].evidence.transactionHash);
const closeRecord = transactions.find(({ hash }) => hash === accounting.closeTransactionHash);

function fixtureTransaction(record) {
  return xdr.TransactionEnvelope.fromXDR(record.envelopeXdr, 'base64').v1.tx;
}

const releaseTx = fixtureTransaction(releaseRecord);
const authority = releaseTx.operations[0].sourceAccount ?? releaseTx.sourceAccount;
const pins = {
  ...chain,
  ...channel,
  ...routes.find(({ campaignId }) => campaignId === accounting.campaignId),
  authority: Address.account(authority.ed25519.value).toString(),
  releaseId: fixture.manifest.runId,
};
const salt = '99'.repeat(32);

function hostFunction(encoded, source) {
  const op = xdr.Operation.fromXDR(encoded, 'base64');
  assert.equal(op.toXDR('base64'), encoded);
  assert.equal(op.body.type, 'invokeHostFunction');
  assert.equal(Operation.fromXDRObject(op).source, source);
  const host = op.body.value;
  assert.deepEqual(host.auth, []);
  return host.hostFunction;
}

function invocation(encoded, source, contract, name, types) {
  const host = hostFunction(encoded, source);
  assert.equal(host.type, 'hostFunctionTypeInvokeContract');
  const call = host.value;
  assert.equal(Address.fromScAddress(call.contractAddress).toString(), contract);
  assert.equal(call.functionName.toString(), name);
  assert.deepEqual(call.args.map((arg) => arg.type), types);
  return call.args.map(scValToNative);
}

function recordedHostFunction(record) {
  return fixtureTransaction(record).operations[0].body.value.hostFunction.toXDR('base64');
}

test('derives the known channel address from network, treasury and salt', () => {
  assert.equal(deriveChannelInstance(pins, salt), pins.instance);
  assert.equal(deriveChannelInstance(pins, Buffer.from(salt, 'hex')), pins.instance);
  assert.notEqual(deriveChannelInstance({ ...pins, treasury: pins.recipient }, salt), pins.instance);
  assert.notEqual(deriveChannelInstance({ ...pins, networkPassphrase: Networks.PUBLIC }, salt), pins.instance);
  assert.notEqual(deriveChannelInstance(pins, '00'.repeat(32)), pins.instance);
});

test('builds the authority release and treasury-funded constructor seen by the offline verifier', () => {
  const ops = createChannelOps(pins);
  const release = hostFunction(ops.release(), pins.authority);
  assert.equal(release.toXDR('base64'), recordedHostFunction(releaseRecord));

  const deploy = hostFunction(ops.deploy(salt), pins.treasury);
  assert.equal(deploy.type, 'hostFunctionTypeCreateContractV2');
  assert.equal(deploy.toXDR('base64'), recordedHostFunction(fundingRecord));
  assert.throws(() => ops.deploy('98'.repeat(32)), /pinned channel instance/);
  assert.throws(() => ops.deploy(), /deployment salt/);
  assert.throws(() => createChannelOps({ ...pins, treasury: routes[1].treasury }).deploy(salt), /pinned channel instance/);
});

test('builds prepare and recovery calls around the exact recipient close', () => {
  const ops = createChannelOps(pins);
  const amount = accounting.movements.find(({ kind }) => kind === 'payout').amountStroops;
  const signature = '00'.repeat(64); // Opaque unsigned fixture bytes, not a valid voucher.
  assert.deepEqual(invocation(ops.prepareCommitment(amount), undefined, pins.instance,
    'prepare_commitment', ['scvI128']), [BigInt(amount)]);
  const close = hostFunction(ops.close(amount, signature), pins.recipient);
  assert.equal(close.toXDR('base64'), recordedHostFunction(closeRecord));
  const [zero, zeroSignature] = invocation(ops.close('0', new Uint8Array(64)), pins.recipient, pins.instance,
    'close', ['scvI128', 'scvBytes']);
  assert.equal(zero, 0n);
  assert.equal(Buffer.from(zeroSignature).toString('hex'), signature);
  invocation(ops.closeStart(), pins.treasury, pins.instance, 'close_start', []);
  invocation(ops.refund(), pins.treasury, pins.instance, 'refund', []);
});

test('encodes full unsigned route IDs and exact signed 128-bit stroop amounts', () => {
  const routeId = ((1n << 64n) - 1n).toString();
  const capStroops = ((1n << 127n) - 1n).toString();
  const ops = createChannelOps({ ...pins, routeId, capStroops });
  const [, route, cap] = invocation(ops.release(), pins.authority, pins.receivingContract,
    'release', ['scvBytes', 'scvU64', 'scvI128']);
  assert.equal(route, BigInt(routeId));
  assert.equal(cap, BigInt(capStroops));
  assert.deepEqual(invocation(ops.prepareCommitment(capStroops), undefined, pins.instance,
    'prepare_commitment', ['scvI128']), [BigInt(capStroops)]);
});

test('rejects invalid pins, amounts, salt and signature before emitting XDR', () => {
  for (const change of [
    { networkPassphrase: Networks.PUBLIC }, { xlmSac: pins.receivingContract }, { instance: pins.receivingContract },
    { authority: pins.treasury }, { recipient: pins.instance }, { routeId: '18446744073709551616' },
    { releaseId: pins.releaseId.slice(1) }, { codeHash: `${'f'.repeat(63)}x` }, { commitmentPublicKey: '' },
    { capStroops: '0' }, { refundDelay: '0' }, { refundDelay: '4294967296' },
  ]) assert.throws(() => createChannelOps({ ...pins, ...change }));

  const ops = createChannelOps(pins);
  for (const invalid of [-1, 0, 1n, '-1', '01', '1.0', '1\n', (BigInt(pins.capStroops) + 1n).toString()]) {
    assert.throws(() => ops.prepareCommitment(invalid), /cumulative amount/);
    assert.throws(() => ops.close(invalid, '00'.repeat(64)), /cumulative amount/);
  }
  assert.throws(() => ops.deploy(new Uint8Array(31)), /deployment salt/);
  assert.throws(() => ops.close('1', '00'.repeat(63)), /voucher signature/);
});
