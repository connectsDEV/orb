import { createRequire } from 'node:module';
import { isDeepStrictEqual as same } from 'node:util';
import { verifyItsSnapshot } from '../../treasury/its/preflight.mjs';
import { pin, requireMatch } from '../authorization.mjs';

const { Networks, StrKey } = createRequire(new URL('../../../tools/stellar/package.json', import.meta.url))('@stellar/stellar-sdk');
const termsFor = review => review.sponsorTreasury?.rails?.its;
const uint = value => typeof value === 'string' && /^(0|[1-9][0-9]{0,37})$/.test(value);
const hash = value => typeof value === 'string' && /^0x[0-9a-f]{64}$/.test(value) && !/^0x0+$/.test(value);
const evm = value => typeof value === 'string' && /^0x[0-9a-f]{40}$/.test(value) && !/^0x0+$/.test(value);
const stellar = value => StrKey.isValidEd25519PublicKey(value);

// A reviewed dedicated same-precision token is required; ITS deployment alone
// establishes neither this token's precision nor a usable payee credit.
export function checkPreflight(review, terms, capture) {
  const { deployment, operation, source, target, sepoliaAnchor, quote, maxFees } = terms;
  const now = Math.floor(Date.parse(review.issuedAt) / 1000);
  const { stellar: s, sepolia: e } = deployment ?? {};
  requireMatch(review.network === Networks.TESTNET && s?.endpoint === review.rpc &&
    String(s.reset?.sequence) === review.resetAnchor?.ledger && s.reset?.hash === review.resetAnchor?.ledgerHash &&
    hash(sepoliaAnchor?.hash) && uint(sepoliaAnchor?.height) && BigInt(sepoliaAnchor.height) > 0n &&
    !s.chain?.includes('fixture') && s.managerType === 4 && e?.managerType === 4 && hash(s.tokenId) && s.tokenId === e.tokenId &&
    source?.asset === s.token && stellar(source.account) && stellar(source.feePayer) && source.account !== source.feePayer &&
    target?.asset === e.token && evm(target.account) && evm(target.feePayer) && target.account !== target.feePayer &&
    source.decimals === 7 && target.decimals === 7 && operation?.direction === 'forward' &&
    uint(operation.stellarAmount) && BigInt(operation.stellarAmount) > 0n && operation.stellarAmount === operation.sepoliaAmount);
  requireMatch(quote?.destinationChain === e.chain && quote.recipientBytes === target.account && quote.tokenId === s.tokenId &&
    quote.amount === operation.stellarAmount && quote.express === false && quote.tokenFee === '0' && uint(quote.relayFee) &&
    same(Object.keys(maxFees ?? {}).sort(), ['sepoliaExecution', 'stellarExecution', 'stellarRelay']) &&
    Object.values(maxFees).every(uint) && BigInt(quote.relayFee) <= BigInt(maxFees.stellarRelay));
  if (!capture) return { status: 'held', reason: 'its-deployment-snapshot-missing' };
  const result = verifyItsSnapshot(deployment, capture, operation, { now });
  if (result.status !== 'verified-deployment-snapshot') return result;
  const block = BigInt(result.sepolia.block);
  const anchor = BigInt(sepoliaAnchor.height);
  requireMatch(block >= anchor && (block !== anchor || result.sepolia.hash === sepoliaAnchor.hash));
  return result;
}

export function prepare(review) {
  const terms = termsFor(review);
  const preflight = terms && checkPreflight(review, terms, terms.snapshot);
  return { intents: review.actions, blockers: [
    ...(!terms ? ['ITS requires reviewed Stellar/Sepolia service, gateway, managers, token, epoch and fee pins'] :
      preflight.status === 'held' ? [preflight.reason] : []),
    'ITS requires live treasury reservation and reviewed Stellar send, Axelar Hub delivery and Sepolia execution operator',
  ] };
}

export function observe(review, records) {
  const terms = termsFor(review), capture = records?.snapshot;
  if (!terms || !capture) return { missing: ['its-rpc-deployment-and-flow-cut'], deployment: null };
  const deployment = checkPreflight(review, terms, capture);
  return { deployment, snapshotDigest: pin(capture),
    missing: deployment.status === 'held' ? ['its-rpc-deployment-and-flow-cut'] : [] };
}

export function audit(review, observations, independent) {
  const original = independent?.sponsorTreasury?.rails?.its;
  const claims = [];
  if (observations?.deployment && original?.snapshot) {
    requireMatch(independent.review?.scopeDigest === pin(review) && pin(independent.review) === independent.reviewDigest);
    const copy = observe(review, original);
    // Two RPC acquisitions can have different JSON-RPC ids, but must verify the same
    // opening chain coordinates and flow limits for this immutable review.
    requireMatch(same(copy.deployment, observations.deployment));
    claims.push({ claim: 'its-routing-registration-and-flow', status: copy.deployment.status === 'held' ? 'held' : 'matched',
      actual: copy.deployment, source: copy.snapshotDigest });
  } else claims.push({ claim: 'its-routing-registration-and-flow', status: 'missing' });
  claims.push({ claim: 'its-burn-hub-delivery-and-spendable-credit', status: 'held',
    reason: 'Require linked Stellar, Axelar Hub and Sepolia inclusion, exact token-manager effects and native fee reconciliation; a verified opening snapshot is not delivery.' });
  return { verified: false, claims };
}
