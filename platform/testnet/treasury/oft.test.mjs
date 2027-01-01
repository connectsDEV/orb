import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { ARTIFACT, EXERCISE, PROJECT, digest as operationDigest, proposalFor } from '../../treasury/policy.mjs';
import { snapshot } from '../../treasury/rehearsal-fixtures.mjs';
import { digest } from '../authorization.mjs';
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
  review.sponsorTreasury = { need: 'reviewed-reserve', rails: { oft: terms } };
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

function selection(need, at, planId) {
  const state = snapshot('oft', need, at);
  const operation = operationDigest(ARTIFACT, PROJECT, need);
  return { snapshot: state, selectedAt: at,
    proposal: { ...proposalFor(state, at), project: PROJECT, exercise: EXERCISE, artifact: ARTIFACT, operation, planId } };
}

function cut(terms, chosen) {
  const { stellar: s, sepolia: e } = terms;
  const networks = {};
  for (const [key, side, epoch] of [['stellar', s, s.resetAnchor.ledgerHash], ['sepolia', e, e.epoch.hash]]) {
    const { eid, endpoint, oft, asset, issuer, assetCode, account, decimals } = side;
    networks[key] = { eid, endpoint, epoch, oft, asset, issuer, assetCode, account, decimals };
  }
  const position = (network, peer, tx, at) => ({ network, epoch: networks[network].epoch, height: 200,
    blockHash: '20'.repeat(32), txIndex: 1, txHash: tx.repeat(32), at, success: true, final: true, peer });
  const balances = (account, asset, before, after) => ({ account, asset, before, after, usableBefore: before, usableAfter: after });
  const guid = 'aa'.repeat(32), stellarBytes = e.peer, sepoliaBytes = s.peer;
  const packet = `01000000000000000100009e98${stellarBytes}00009ce1${sepoliaBytes}${guid}${word(e.account)}00000000000f4240`;
  const { operation, planId, debit, credit } = chosen.proposal;
  const records = [{ operation, planId, direction: 'forward', source: {
    ...position('stellar', sepoliaBytes, '21', terms.at + 10),
    packetSent: { emitter: s.endpoint, index: 1, bytes: packet, sendLibrary: s.send.library, options: terms.options },
    oftSent: { emitter: s.oft, index: 2, guid, dstEid: e.eid, from: s.account, sentLd: debit, receivedLd: debit },
    send: { amountLd: debit, minAmountLd: debit, lzTokenFee: '0' },
    token: balances(s.account, s.asset, '30000000', '20000000'),
    native: balances(s.feePayer, 'XLM', '1000', '835'),
    fees: { 'stellar-messaging': terms.quote.nativeFee, 'stellar-execution': '123' },
  }, destination: {
    ...position('sepolia', stellarBytes, '22', terms.at + 11),
    packetDelivered: { emitter: e.endpoint, index: 8, origin: { srcEid: s.eid, sender: stellarBytes, nonce: '1' }, receiver: e.oft },
    oftReceived: { emitter: e.oft, index: 7, guid, srcEid: s.eid, to: e.account, receivedLd: credit },
    token: balances(e.account, e.asset, '1000000000000000000', '2000000000000000000'),
    native: balances(e.feePayer, 'ETH', '1000', '959'), fees: { 'sepolia-execution': '41' },
  } }];
  const format = 'oft-evidence/v1', provenance = 'external-assertions';
  const captureBytes = JSON.stringify({ format, provenance, records });
  return { cut: { captureBytes, review: { networks, channels: { forward: { sendLibrary: s.send.library, options: terms.options,
    sourceFeePayer: s.feePayer, destinationFeePayer: e.feePayer } }, provenance, captureSha256: digest(captureBytes), selections: [chosen] } } };
}

test('OFT accepts the retained selection but rejects an internally consistent equal-value attachment for a different need or proposal', () => {
  const { review, terms } = fixture();
  const original = selection(review.sponsorTreasury.need, terms.at, '11'.repeat(32));
  const capture = cut(terms, original);
  assert.deepEqual(observe(review, capture).missing, ['oft-original-reviewed-selection']);
  terms.selection = original;
  const observed = observe(review, capture);
  assert.deepEqual(observed.missing, []);
  assert.equal(observed.packet.usableCredit, '1000000000000000000');
  assert.throws(() => observe(review, cut(terms, selection('different-need', terms.at, '12'.repeat(32)))), { code: 'conflict' });
  assert.throws(() => observe(review, cut(terms, selection(review.sponsorTreasury.need, terms.at, '13'.repeat(32)))), { code: 'conflict' });
});
