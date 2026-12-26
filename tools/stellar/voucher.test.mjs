import assert from 'node:assert/strict';
import test from 'node:test';
import { Networks, hash, scValToNative, xdr } from '@stellar/stellar-sdk';
import { challenge, verifyCommitment, verifyVoucher } from './voucher.mjs';

// stellar-experimental/one-way-channel@25dea1b303495a7a4184af7605bbb7671ff08da6
// contracts/channel/test_snapshots/test/test_close.1.json: ledger.network_id,
// channel constructor key, and successful close invocation (amount, signature).
const vector = {
  networkId: Buffer.alloc(32),
  channel: 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAK3IM',
  cumulativeStroops: '300',
  commitmentPublicKey: 'ca93ac1705187071d67b83c7ff0efe8108e8ec4530575d7726879333dbdabe7c',
  signature: '85fc8f662274b77689f3ade4b34316e20af67126c0c715bf50c5b21431f2b34ff833e17d90e4bd1a64ed618246299065a01a6530c93dfb76f08ce30d77378903',
};
const testnetId = hash(Buffer.from(Networks.TESTNET));
const pins = {
  networkPassphrase: Networks.TESTNET,
  instance: vector.channel,
  commitmentPublicKey: vector.commitmentPublicKey,
  capStroops: '500',
};
const intent = {
  authorizationId: '000000000000000000000000000000a1',
  incrementStroops: '60',
  cumulativeStroops: '300',
};

function credential() {
  return {
    challenge: challenge(pins, intent).challenge,
    payload: { action: 'voucher', amount: '300', signature: vector.signature },
  };
}

test('published on-chain close vector verifies without signing on its own network', () => {
  assert.equal(verifyCommitment({ ...vector, signature: vector.signature.toUpperCase() }), vector.signature);
});

test('the published signature does not authorize any other network, channel, key, or amount', () => {
  const changes = [
    { networkId: testnetId },
    { channel: 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM' },
    { commitmentPublicKey: `cb${vector.commitmentPublicKey.slice(2)}` },
    { cumulativeStroops: '301' },
  ];
  for (const change of changes) {
    assert.throws(() => verifyCommitment({ ...vector, ...change }), /invalid commitment signature/,
      Object.keys(change)[0]);
  }
});

test('external signer receives the MPP incremental request and canonical cumulative testnet commitment', () => {
  const output = challenge(pins, intent);
  assert.deepEqual(output.challenge, {
    id: '000000000000000000000000000000a1',
    method: 'stellar',
    intent: 'channel',
    request: {
      amount: '60',
      channel: vector.channel,
      externalId: '000000000000000000000000000000a1',
      methodDetails: {
        reference: '000000000000000000000000000000a1',
        network: 'testnet',
        cumulativeAmount: '240',
      },
    },
  });
  assert.equal(output.cumulativeStroops, '300');
  const entries = xdr.ScVal.fromXDR(output.commitmentXdr, 'base64').value;
  assert.deepEqual(entries.map(({ key, val }) => [key.type, key.value, val.type]), [
    ['scvSymbol', 'amount', 'scvI128'],
    ['scvSymbol', 'channel', 'scvAddress'],
    ['scvSymbol', 'domain', 'scvSymbol'],
    ['scvSymbol', 'network', 'scvBytes'],
  ]);
  const [amount, channel, domain, network] = entries.map(({ val }) => scValToNative(val));
  assert.equal(amount, 300n);
  assert.equal(channel, vector.channel);
  assert.equal(domain, 'chancmmt');
  assert.deepEqual(Buffer.from(network), Buffer.from(testnetId));
});

test('a valid zero-network signature cannot be accepted through the production verifier', () => {
  assert.throws(() => verifyVoucher(pins, intent, credential()), /invalid commitment signature/);
  const otherNetwork = { ...pins, networkPassphrase: Networks.PUBLIC };
  assert.throws(() => verifyVoucher(otherNetwork, intent, credential()), /requires Stellar testnet/);
  assert.throws(() => challenge(otherNetwork, intent), /requires Stellar testnet/);
});

test('a credential must echo the specific pinned challenge, not just carry a commitment', () => {
  const substitutions = [
    [['id'], '000000000000000000000000000000a2'],
    [['method'], 'not-stellar'],
    [['intent'], 'charge'],
    [['request', 'channel'], 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM'],
    [['request', 'amount'], '61'],
    [['request', 'externalId'], '000000000000000000000000000000a2'],
    [['request', 'methodDetails', 'reference'], '000000000000000000000000000000a2'],
    [['request', 'methodDetails', 'network'], 'public'],
    [['request', 'methodDetails', 'cumulativeAmount'], '239'],
  ];
  for (const [path, value] of substitutions) {
    const input = credential();
    const parent = path.slice(0, -1).reduce((field, key) => field[key], input.challenge);
    parent[path.at(-1)] = value;
    assert.throws(() => verifyVoucher(pins, intent, input), /credential challenge mismatch/, path.join('.'));
  }
});

test('voucher payload cannot request close, alter the signed amount, or pass truncated hex', () => {
  const input = credential();
  assert.throws(() => verifyVoucher(pins, intent, { ...input, payload: { ...input.payload, action: 'close' } }),
    /expected a voucher action/);
  for (const amount of ['0300', '301', 300]) {
    assert.throws(() => verifyVoucher(pins, intent, { ...input, payload: { ...input.payload, amount } }),
      /voucher amount does not match/);
  }
  assert.throws(() => verifyVoucher(pins, intent,
    { ...input, payload: { ...input.payload, signature: vector.signature.slice(2) } }), /64-byte hex signature/);
});

test('signer requests fail closed on zero or noncanonical increments and out-of-cap totals', () => {
  for (const incrementStroops of ['0', '060', '+60', '60.0', 60]) {
    assert.throws(() => challenge(pins, { ...intent, incrementStroops }), /invalid increment/);
  }
  assert.throws(() => challenge(pins, { ...intent, incrementStroops: '301' }), /outside channel bounds/);
  assert.throws(() => challenge(pins, { ...intent, cumulativeStroops: '501' }), /outside channel bounds/);
  assert.throws(() => challenge(pins, { ...intent, cumulativeStroops: '170141183460469231731687303715884105728' }),
    /cumulative amount exceeds i128/);
});
