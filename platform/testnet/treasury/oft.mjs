import { createRequire } from 'node:module';
import { isDeepStrictEqual as same } from 'node:util';
import { inspectOftCut } from '../../treasury/oft/evidence.mjs';
import { digest, pin, requireMatch } from '../authorization.mjs';

const { Asset, Networks, StrKey } = createRequire(new URL('../../../tools/stellar/package.json', import.meta.url))('@stellar/stellar-sdk');
const termsFor = review => review.sponsorTreasury?.rails?.oft;
const endpoints = { stellar: 'CALTBA5S6GRJEHAXFP45LGGLKWWAF7HTZCPNUBUJF2HWWRRLQNV35AIV',
  sepolia: '0x6edce65403992e310a62460808c4b910d972f10f' };
const sources = Object.freeze(['https://docs.layerzero.network/v2/deployments/chains/stellar-testnet',
  'https://docs.layerzero.network/v2/deployments/chains/sepolia']);
const uint = value => typeof value === 'string' && /^(0|[1-9][0-9]{0,35})$/.test(value);
const hash = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value) && !/^0+$/.test(value);
const evm = value => typeof value === 'string' && /^0x[0-9a-f]{40}$/.test(value) && !/^0x0+$/.test(value);
const contract = value => StrKey.isValidContract(value);
const account = value => StrKey.isValidEd25519PublicKey(value);
const bytes = value => Buffer.from(StrKey.decodeContract(value)).toString('hex');
const word = value => value.slice(2).padStart(64, '0');
const nativeSac = Asset.native().contractId(Networks.TESTNET);

function security(value, address) {
  return value && address(value.library) && Number.isInteger(value.confirmations) && value.confirmations > 0 &&
    Array.isArray(value.requiredDvns) && Array.isArray(value.optionalDvns) &&
    Number.isInteger(value.optionalThreshold) && value.optionalThreshold >= 0 &&
    value.optionalThreshold <= value.optionalDvns.length && value.requiredDvns.length + value.optionalThreshold > 0 &&
    [...value.requiredDvns, ...value.optionalDvns].every(address) &&
    new Set([...value.requiredDvns, ...value.optionalDvns]).size === value.requiredDvns.length + value.optionalDvns.length;
}

/** Validate the exact plain, forward test send without borrowing controlled fixture peers. */
export function checkPreflight(review, terms) {
  const { stellar: s, sepolia: e, quote, maxFees, at, options } = terms;
  const now = Date.parse(review.issuedAt);
  requireMatch(review.network === Networks.TESTNET && Number.isSafeInteger(at) && at <= now && now - at <= 60_000 &&
    s?.rpc === review.rpc && same(s.resetAnchor, review.resetAnchor) && uint(review.resetAnchor?.ledger) &&
    BigInt(review.resetAnchor.ledger) > 0n && hash(review.resetAnchor?.ledgerHash) &&
    e?.chainId === '11155111' && uint(e.epoch?.height) && BigInt(e.epoch.height) > 0n && hash(e.epoch?.hash));
  const rpc = new URL(e.rpc);
  requireMatch(rpc.protocol === 'https:' && !rpc.username && !rpc.password && !rpc.hash && !rpc.search &&
    s.eid === 40600 && e.eid === 40161 && s.endpoint === endpoints.stellar && e.endpoint === endpoints.sepolia &&
    s.decimals === 7 && e.decimals === 18 && terms.sharedDecimals === 6 && terms.direction === 'forward' &&
    contract(s.oft) && contract(s.asset) && s.asset !== nativeSac && s.asset !== s.endpoint && s.oft !== s.endpoint &&
    evm(e.oft) && evm(e.asset) && e.asset !== e.endpoint && e.oft !== e.endpoint &&
    account(s.account) && account(s.feePayer) && s.account !== s.feePayer && evm(e.account) && evm(e.feePayer) &&
    e.account !== e.feePayer && s.peer === word(e.oft) && e.peer === bytes(s.oft));
  if (s.issuer === null) requireMatch(s.assetCode === null);
  else requireMatch(account(s.issuer) && s.account !== s.issuer && typeof s.assetCode === 'string' &&
    /^[A-Za-z0-9]{1,12}$/.test(s.assetCode) && s.asset === new Asset(s.assetCode, s.issuer).contractId(Networks.TESTNET));
  requireMatch(security(s.send, contract) && security(s.receive, contract) && security(e.send, evm) && security(e.receive, evm) &&
    contract(s.send.executor) && evm(e.send.executor) && typeof options === 'string' && /^0003(?:[0-9a-f]{2})*$/.test(options));
  requireMatch(quote?.at === at && quote.dstEid === e.eid && quote.recipient === word(e.account) &&
    quote.compose === false && quote.options === options && quote.refund === s.account &&
    uint(quote.amountLd) && uint(quote.creditLd) && uint(quote.nativeFee) && quote.tokenFeeLd === '0' && quote.lzTokenFee === '0' &&
    same(Object.keys(maxFees ?? {}).sort(), ['sepoliaExecution', 'stellarExecution', 'stellarMessaging']) &&
    Object.values(maxFees).every(uint) && BigInt(quote.nativeFee) <= BigInt(maxFees.stellarMessaging));
  const debit = BigInt(quote.amountLd), shared = debit / 10n;
  requireMatch(debit > 0n && debit % 10n === 0n && shared <= (1n << 64n) - 1n &&
    shared * 10n ** 12n === BigInt(quote.creditLd) && quote.minAmountLd === quote.amountLd &&
    quote.sentLd === quote.amountLd && quote.receivedLd === quote.amountLd);
  return { debit: quote.amountLd, shared: String(shared), expectedCredit: quote.creditLd, dust: '0', fee: quote.nativeFee };
}

function reviewedSelection(review, terms) {
  const selection = terms.selection;
  if (!selection) return null;
  const { snapshot, proposal } = selection;
  requireMatch(typeof review.sponsorTreasury.need === 'string' && snapshot?.obligation === review.sponsorTreasury.need &&
    snapshot.lane === 'oft' && proposal?.direction === 'forward' && hash(proposal.operation) && hash(proposal.planId));
  return selection;
}

export function prepare(review) {
  const terms = termsFor(review);
  if (terms) checkPreflight(review, terms);
  return { intents: review.actions, blockers: [
    ...(!terms ? ['OFT requires a reviewed Stellar/Sepolia token pair, mutual peers, security settings, epochs and lossless quote'] :
      !reviewedSelection(review, terms) ? ['OFT requires the original selection for the reviewed treasury need'] : []),
    'OFT requires live treasury reservation and reviewed end-to-end cross-network operator; controlled OFT preflight is fixture-only',
  ] };
}

// inspectOftCut checks the packet and its balance/fee attachment, not the authenticity
// of the journal selection, raw chain acquisition or the endpoint security settings.
export function observe(review, records) {
  const terms = termsFor(review), capture = records?.cut;
  if (!terms || !capture) return { missing: ['oft-packet-and-delivery-cut'], packet: null };
  const expected = checkPreflight(review, terms);
  const { review: cut, captureBytes } = capture;
  const { stellar: s, sepolia: e } = terms;
  const network = (pin, epoch) => Object.fromEntries([...['eid', 'endpoint', 'oft', 'asset', 'issuer', 'assetCode', 'account', 'decimals']
    .map(field => [field, pin[field]]), ['epoch', epoch]]);
  requireMatch(typeof captureBytes === 'string' && Buffer.byteLength(captureBytes) <= 16 * 1024 * 1024 &&
    cut?.provenance === 'external-assertions' && same(cut.networks, { stellar: network(s, s.resetAnchor.ledgerHash),
      sepolia: network(e, e.epoch.hash) }) && same(cut.channels, { forward: { sendLibrary: s.send.library,
      options: terms.options, sourceFeePayer: s.feePayer, destinationFeePayer: e.feePayer } }));
  const selection = reviewedSelection(review, terms);
  if (!selection) return { missing: ['oft-original-reviewed-selection'], packet: null };
  requireMatch(same(cut.selections, [selection]));
  const report = inspectOftCut(cut, Buffer.from(captureBytes));
  const [packet] = report.transfers;
  requireMatch(report.transfers.length === 1 && packet.operation === selection.proposal.operation &&
    packet.planId === selection.proposal.planId && packet.direction === 'forward' && packet.sourceDebit === expected.debit &&
    packet.dust === '0' && packet.source.height >= Number(s.resetAnchor.ledger) &&
    (BigInt(packet.source.height) !== BigInt(s.resetAnchor.ledger) || packet.source.blockHash === s.resetAnchor.ledgerHash) &&
    packet.fees['stellar-messaging'] === expected.fee);
  const feeBounds = [['stellar-messaging', 'stellarMessaging'], ['stellar-execution', 'stellarExecution'],
    ['sepolia-execution', 'sepoliaExecution']];
  requireMatch(feeBounds.every(([kind, limit]) => !Object.hasOwn(packet.fees, kind) || BigInt(packet.fees[kind]) <= BigInt(terms.maxFees[limit])));
  if (packet.destination) requireMatch(BigInt(packet.destination.height) >= BigInt(e.epoch.height) &&
    (BigInt(packet.destination.height) !== BigInt(e.epoch.height) || packet.destination.blockHash === e.epoch.hash));
  if (packet.status === 'linked') requireMatch(packet.usableCredit === expected.expectedCredit);
  return { packet, captureSha256: report.captureSha256, missing: packet.status === 'linked' ? [] : ['oft-usable-recipient-credit'] };
}

export function audit(review, observations, independent) {
  const terms = termsFor(review), original = independent?.sponsorTreasury?.rails?.oft;
  const claims = [terms ? { claim: 'oft-peer-security-and-lossless-quote', status: 'matched', actual: checkPreflight(review, terms) } :
    { claim: 'oft-peer-security-and-lossless-quote', status: 'missing' }];
  if (original?.cut && observations?.packet) {
    requireMatch(independent.review?.scopeDigest === pin(review) && pin(independent.review) === independent.reviewDigest);
    const copy = observe(review, original);
    requireMatch(same(copy, observations));
    claims.push({ claim: 'oft-packet-and-balance-attachment', status: copy.packet.status === 'linked' ? 'matched' : 'held',
      actual: copy.packet, source: digest(original.cut.captureBytes) });
  } else claims.push({ claim: 'oft-packet-and-balance-attachment', status: 'missing' });
  claims.push({ claim: 'oft-independent-chain-delivery', status: 'held',
    reason: 'The normalized OFT reader does not authenticate deployment, finality, recipient spendability or independent chain provenance.' });
  return { verified: false, claims, sources };
}
