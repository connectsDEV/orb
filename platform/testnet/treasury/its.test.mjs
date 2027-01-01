import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { pin } from '../authorization.mjs';
import { audit, checkPreflight, observe, prepare } from './its.mjs';

const { Networks, StrKey } = createRequire(new URL('../../../tools/stellar/package.json', import.meta.url))('@stellar/stellar-sdk');
const account = byte => StrKey.encodeEd25519PublicKey(Buffer.alloc(32, byte));
const contract = byte => StrKey.encodeContract(Buffer.alloc(32, byte));
const evm = byte => `0x${byte.repeat(20)}`;

function fixture() {
  const review = { network: Networks.TESTNET, rpc: 'https://soroban-testnet.stellar.org', issuedAt: '2027-01-01T12:00:00.000Z',
    resetAnchor: { ledger: '100', ledgerHash: '23'.repeat(32) }, actions: [] };
  const tokenId = `0x${'1a'.repeat(32)}`;
  const deployment = { operatorKind: 'stellar-js-sdk', abi: 'axelar-its-v2.1.1', expiresAt: Date.parse(review.issuedAt) / 1000 + 100,
    hub: `axelar1${'q'.repeat(38)}`, stellar: { chain: 'stellar-example-epoch-1', endpoint: review.rpc, managerType: 4, tokenId,
      service: contract(31), token: contract(32), manager: contract(33), gateway: contract(34), wasmSha256: '97'.repeat(32),
      reset: { sequence: 100, hash: review.resetAnchor.ledgerHash }, maxAmount: '1000', flowLimit: '1000' },
    sepolia: { chain: 'ethereum-sepolia', endpoint: 'https://sepolia.example/rpc', managerType: 4, tokenId,
      service: evm('41'), implementation: evm('42'), token: evm('43'), manager: evm('44'), gateway: evm('45'),
      proxyCodeSha256: '81'.repeat(32), implementationCodeSha256: '82'.repeat(32), tokenCodeSha256: '83'.repeat(32),
      maxAmount: '1000', flowLimit: '1000' } };
  const terms = { deployment, operation: { direction: 'forward', stellarAmount: '10', sepoliaAmount: '10' },
    sepoliaAnchor: { height: '110', hash: `0x${'45'.repeat(32)}` },
    source: { asset: deployment.stellar.token, account: account(30), feePayer: account(35), decimals: 7 },
    target: { asset: deployment.sepolia.token, account: evm('46'), feePayer: evm('47'), decimals: 7 },
    quote: { destinationChain: 'ethereum-sepolia', recipientBytes: evm('46'), tokenId, amount: '10', express: false, tokenFee: '0', relayFee: '15' },
    maxFees: { stellarRelay: '16', stellarExecution: '100000', sepoliaExecution: '100000000000' } };
  review.sponsorTreasury = { rails: { its: terms } };
  return { review, terms };
}

test('ITS checks the intended recipient bytes, exact amount and same-ID token before inspecting RPC', () => {
  const { review, terms } = fixture();
  assert.deepEqual(checkPreflight(review, terms), { status: 'held', reason: 'its-deployment-snapshot-missing' });
  for (const mutate of [
    t => { t.quote.recipientBytes = evm('48'); },
    t => { t.operation.sepoliaAmount = '100'; },
    t => { t.deployment.sepolia.tokenId = `0x${'27'.repeat(32)}`; },
    t => { t.deployment.stellar.chain = 'stellar-its-fixture'; },
    t => { t.quote.relayFee = '17'; },
  ]) {
    const changed = structuredClone(terms);
    mutate(changed);
    assert.throws(() => checkPreflight(review, changed), { code: 'conflict' });
  }
});

test('ITS treats a wrong-passphrase RPC capture as held, never delivery', () => {
  const { review, terms } = fixture();
  const snapshot = { stellar: { endpoint: terms.deployment.stellar.endpoint, network: {
    request: { jsonrpc: '2.0', id: 1, method: 'getNetwork', params: [] },
    response: { jsonrpc: '2.0', id: 1, result: { passphrase: Networks.PUBLIC } },
  } } };
  const observations = observe(review, { snapshot });
  assert.equal(observations.deployment.reason, 'its-stellar-network-mismatch');
  assert.match(prepare(review).blockers.join('\n'), /its-deployment-snapshot-missing/);
  const independentReview = { scopeDigest: pin(review) };
  const result = audit(review, observations, { review: independentReview, reviewDigest: pin(independentReview),
    sponsorTreasury: { rails: { its: { snapshot } } } });
  assert.equal(result.verified, false);
  assert.deepEqual(result.claims.map(claim => claim.status), ['held', 'held']);
});
