import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { audit, checkPreflight, observe } from './oft.mjs';

const { Networks, StrKey } = createRequire(new URL('../../../tools/stellar/package.json', import.meta.url))('@stellar/stellar-sdk');
const contract = byte => StrKey.encodeContract(Buffer.alloc(32, byte));
const account = byte => StrKey.encodeEd25519PublicKey(Buffer.alloc(32, byte));
const evm = byte => `0x${byte.repeat(20)}`;
const word = value => value.slice(2).padStart(64, '0');
const policy = (library, dvn, executor) => ({ library, requiredDvns: [dvn], optionalDvns: [], optionalThreshold: 0, confirmations: 12, executor });

function fixture() {
  const review = { network: Networks.TESTNET, rpc: 'https://soroban-testnet.stellar.org', issuedAt: '2027-01-01T12:00:00.000Z',
    resetAnchor: { ledger: '100', ledgerHash: '23'.repeat(32) } };
  const s = { rpc: review.rpc, resetAnchor: review.resetAnchor, eid: 40600, decimals: 7,
    endpoint: 'CALTBA5S6GRJEHAXFP45LGGLKWWAF7HTZCPNUBUJF2HWWRRLQNV35AIV', oft: contract(40), asset: contract(41),
    issuer: null, assetCode: null, account: account(42), feePayer: account(43), send: policy(contract(44), contract(45), contract(46)),
    receive: policy(contract(47), contract(48)) };
  const e = { rpc: 'https://sepolia.example/rpc', chainId: '11155111', epoch: { height: '99', hash: 'bc'.repeat(32) }, eid: 40161,
    decimals: 18, endpoint: '0x6edce65403992e310a62460808c4b910d972f10f', oft: evm('51'), asset: evm('52'),
    issuer: null, assetCode: null, account: evm('53'), feePayer: evm('54'), send: policy(evm('55'), evm('56'), evm('57')),
    receive: policy(evm('58'), evm('59')) };
  s.peer = word(e.oft);
  e.peer = Buffer.from(StrKey.decodeContract(s.oft)).toString('hex');
  const at = Date.parse(review.issuedAt);
  const terms = { stellar: s, sepolia: e, at, sharedDecimals: 6, direction: 'forward', options: '0003',
    quote: { at, dstEid: 40161, recipient: word(e.account), compose: false, options: '0003', refund: s.account,
      amountLd: '10000000', minAmountLd: '10000000', sentLd: '10000000', receivedLd: '10000000', creditLd: '1000000000000000000',
      nativeFee: '42', lzTokenFee: '0', tokenFeeLd: '0' },
    maxFees: { stellarMessaging: '45', stellarExecution: '100000', sepoliaExecution: '5000000000000' } };
  review.sponsorTreasury = { rails: { oft: terms } };
  return { review, terms };
}

test('OFT refuses dust, peer substitution, disabled DVNs, wrong recipient and excessive native fees', () => {
  const { review, terms } = fixture();
  assert.deepEqual(checkPreflight(review, terms), { debit: '10000000', shared: '1000000', expectedCredit: '1000000000000000000', dust: '0', fee: '42' });
  for (const mutate of [
    t => { t.quote.amountLd = '10000001'; },
    t => { t.stellar.peer = word(evm('61')); },
    t => { t.sepolia.receive.requiredDvns = []; },
    t => { t.quote.recipient = word(evm('62')); },
    t => { t.quote.nativeFee = '46'; },
  ]) {
    const changed = structuredClone(terms);
    mutate(changed);
    assert.throws(() => checkPreflight(review, changed), { code: 'conflict' });
  }
});

test('OFT cannot promote a quote or a synthetic packet cut to delivery', () => {
  const { review } = fixture();
  const missing = observe(review, {});
  const report = audit(review, missing, {});
  assert.deepEqual(report.claims.map(c => c.status), ['matched', 'missing', 'held']);
  assert.equal(report.verified, false);
  assert.throws(() => observe(review, { cut: { review: { provenance: 'synthetic' }, captureBytes: '{}' } }), { code: 'conflict' });
});
