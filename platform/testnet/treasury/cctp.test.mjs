import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { pin } from '../authorization.mjs';
import { audit, checkPreflight, observe, prepare } from './cctp.mjs';

const { Asset, Networks, StrKey } = createRequire(new URL('../../../tools/stellar/package.json', import.meta.url))('@stellar/stellar-sdk');
const { encodeAbiParameters, encodeEventTopics, encodeFunctionData, parseAbi } =
  createRequire(new URL('../../../kit/package.json', import.meta.url))('viem');
const account = byte => StrKey.encodeEd25519PublicKey(Buffer.alloc(32, byte));
const catalog = {
  arcChainId: '5042002', arcRpc: 'https://rpc.testnet.arc.io', iris: 'https://iris-api-sandbox.circle.com',
  arcMessenger: '0x8fe6b999dc680ccfdd5bf7eb0974218be2542daa',
  arcTransmitter: '0xe737e5cebeeba77efe34d4aa090756590b1ce275', arcUsdc: '0x3600000000000000000000000000000000000000',
  stellarMessenger: 'CDNG7HXAPBWICI2E3AUBP3YZWZELJLYSB6F5CC7WLDTLTHVM74SLRTHP',
  stellarForwarder: 'CA66Q2WFBND6V4UEB7RD4SAXSVIWMD6RA4X3U32ELVFGXV5PJK4T4VSZ',
  issuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
};
const bytes = value => Buffer.from(StrKey.decodeContract(value));
const word = value => Buffer.from(value.slice(2).padStart(64, '0'), 'hex');

function fixture() {
  const review = { network: Networks.TESTNET, rpc: 'https://soroban-testnet.stellar.org', issuedAt: '2027-01-01T12:00:00.000Z',
    resetAnchor: { ledger: '100', ledgerHash: '23'.repeat(32) }, actions: [{ obligation: 'test-reserve-burn' }] };
  const at = Date.parse(review.issuedAt), recipient = account(7), sender = `0x${'11'.repeat(20)}`;
  const hook = Buffer.alloc(88);
  hook.writeUInt32BE(56, 28);
  hook.write(recipient, 32);
  const forwarder = `0x${bytes(catalog.stellarForwarder).toString('hex')}`;
  const terms = { deployment: { catalog, stellarRpc: review.rpc, stellarReset: review.resetAnchor,
    arcEpoch: { height: '1000', hash: '54'.repeat(32) } },
    source: { account: sender, feePayer: sender, asset: catalog.arcUsdc },
    target: { account: recipient, feePayer: account(8), asset: new Asset('USDC', catalog.issuer).contractId(Networks.TESTNET) },
    amount: '1000000', credit: '10000000',
    burn: { method: 'depositForBurnWithHook', amount: '1000000', destinationDomain: 27, burnToken: catalog.arcUsdc,
      mintRecipient: forwarder, destinationCaller: forwarder, maxFee: '0', minFinalityThreshold: 2000, hookData: `0x${hook.toString('hex')}` },
    preflight: { at, destination: { at, resetAnchor: review.resetAnchor, account: { id: recipient, account_id: recipient, balances: [
      { asset_code: 'USDC', asset_issuer: catalog.issuer, asset_type: 'credit_alphanum4', is_authorized: true,
        balance: '2.0000000', selling_liabilities: '0.1000000', buying_liabilities: '0.2000000', limit: '4.0000000' },
    ] } }, quote: { at, sourceDomain: 26, destinationDomain: 27, rows: [{ finalityThreshold: 2000, minimumFee: 0 }] },
    limits: { arcApproval: '0', arcExecution: '10000000000000', stellarExecution: '100000' },
    arcNativeAvailable: '3100000000000000000', arcNativeFloor: '2000000000000000000', stellarFeePayerAvailable: '1000000' },
  };
  review.sponsorTreasury = { rails: { cctp: terms } };
  const wire = Buffer.alloc(464);
  wire.writeUInt32BE(1, 0); wire.writeUInt32BE(26, 4); wire.writeUInt32BE(27, 8);
  Buffer.alloc(32, 10).copy(wire, 12);
  word(catalog.arcMessenger).copy(wire, 44);
  bytes(catalog.stellarMessenger).copy(wire, 76);
  bytes(catalog.stellarForwarder).copy(wire, 108);
  wire.writeUInt32BE(2000, 140); wire.writeUInt32BE(2000, 144); wire.writeUInt32BE(1, 148);
  word(catalog.arcUsdc).copy(wire, 152); bytes(catalog.stellarForwarder).copy(wire, 184);
  wire.writeBigUInt64BE(1_000_000n, 240); word(sender).copy(wire, 248); hook.copy(wire, 376);
  const iris = { endpoint: catalog.iris, sourceTransaction: '17'.repeat(32), sourceDomain: 26, status: 'complete',
    cctpVersion: 2, attestation: `0x${'01'.repeat(65)}`, message: `0x${wire.toString('hex')}` };
  return { review, terms, iris, wire };
}

test('CCTP preflight checks the recipient trustline and keeps the unimplemented live boundary held', () => {
  const { review, terms } = fixture();
  assert.deepEqual(checkPreflight(review, terms), { sourceDebit: '1000000', stellarCredit: '10000000', openingSpendable: '19000000' });
  assert.match(prepare(review).blockers.join('\n'), /non-fixture treasury reservation/);
  for (const mutate of [
    t => { t.burn.destinationCaller = `0x${'00'.repeat(32)}`; },
    t => { t.credit = '1000000'; },
    t => { t.preflight.quote.rows[0].minimumFee = 0.01; },
    t => { t.preflight.destination.account.balances[0].limit = '3.0000000'; },
    t => { t.preflight.arcNativeAvailable = '3000000000000000000'; },
  ]) {
    const changed = structuredClone(terms);
    mutate(changed);
    assert.throws(() => checkPreflight(review, changed), { code: 'conflict' });
  }
});

test('CCTP checks raw message bytes and never credits a complete Iris attestation by itself', () => {
  const { review, iris, wire } = fixture();
  const observations = observe(review, { iris });
  assert.equal(observations.message.nonce, '0a'.repeat(32));
  assert.deepEqual(observe(review, { iris: { ...iris, status: 'pending' } }).missing, ['cctp-iris-attestation']);
  const independentReview = { scopeDigest: pin(review) };
  const independent = { review: independentReview, reviewDigest: pin(independentReview), sponsorTreasury: { rails: { cctp: { iris } } } };
  const report = audit(review, observations, independent);
  assert.deepEqual(report.claims.map(c => c.status), ['matched', 'matched', 'held']);
  assert.equal(report.verified, false);
  wire[108] ^= 1;
  assert.throws(() => observe(review, { iris: { ...iris, message: `0x${wire.toString('hex')}` } }), { code: 'conflict' });
  assert.throws(() => audit(review, { ...observations, sourceTransaction: '18'.repeat(32) }, independent), { code: 'conflict' });
});

test('Arc source receipt must bind the exact forward burn event and execution fee', () => {
  const { review, terms, iris, wire } = fixture();
  const abi = parseAbi([ 'event MessageSent(bytes message)',
    'function depositForBurnWithHook(uint256 amount,uint32 destinationDomain,bytes32 mintRecipient,address burnToken,bytes32 destinationCaller,uint256 maxFee,uint32 minFinalityThreshold,bytes hookData)' ]);
  const b = terms.burn;
  const hash = `0x${iris.sourceTransaction}`;
  const blockNumber = '0x3e8', blockHash = `0x${terms.deployment.arcEpoch.hash}`, transactionIndex = '0x0';
  const from = terms.source.account, to = catalog.arcMessenger;
  const rpc = (method, params, result) => ({
    request: { jsonrpc: '2.0', id: 1, method, params }, response: { jsonrpc: '2.0', id: 1, result },
  });
  const input = encodeFunctionData({ abi, functionName: b.method, args: [BigInt(b.amount),
    b.destinationDomain, b.mintRecipient, b.burnToken, b.destinationCaller, 0n, b.minFinalityThreshold, b.hookData] });
  wire.fill(0, 12, 44);
  wire.fill(0, 144, 148);
  const log = { blockNumber, blockHash, transactionHash: hash, transactionIndex, logIndex: '0x1',
    removed: false, address: catalog.arcTransmitter, topics: encodeEventTopics({ abi, eventName: 'MessageSent' }),
    data: encodeAbiParameters([{ type: 'bytes' }], [`0x${wire.toString('hex')}`]) };
  const arc = { endpoint: catalog.arcRpc, chainId: rpc('eth_chainId', [], `0x${BigInt(catalog.arcChainId).toString(16)}`),
    transaction: rpc('eth_getTransactionByHash', [hash], { blockNumber, blockHash, transactionIndex, hash, from, to, input, value: '0x0' }),
    receipt: rpc('eth_getTransactionReceipt', [hash], { blockNumber, blockHash, transactionHash: hash, transactionIndex, from, to,
      status: '0x1', gasUsed: '0x100', effectiveGasPrice: '0x10000000', logs: [log] }),
    block: rpc('eth_getBlockByNumber', [blockNumber, false], { number: blockNumber, hash: blockHash, transactions: [hash] }) };
  assert.equal(observe(review, { iris, arc }).burn.feeArcNative, '68719476736');
  const substituted = structuredClone(arc);
  substituted.receipt.response.result.logs[0].transactionHash = `0x${'12'.repeat(32)}`;
  assert.throws(() => observe(review, { iris, arc: substituted }), { code: 'conflict' });
  arc.receipt.response.result.effectiveGasPrice = '0x100000000000';
  assert.throws(() => observe(review, { iris, arc }), { code: 'conflict' });
});
