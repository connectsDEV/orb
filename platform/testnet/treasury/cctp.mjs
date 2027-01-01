import { createRequire } from 'node:module';
import { isDeepStrictEqual as same } from 'node:util';
import { digest, pin, requireMatch } from '../authorization.mjs';

const sdk = createRequire(new URL('../../../tools/stellar/package.json', import.meta.url))('@stellar/stellar-sdk');
const { Asset, Networks, StrKey } = sdk;
const { decodeEventLog, encodeAbiParameters, encodeFunctionData, parseAbi } =
  createRequire(new URL('../../../kit/package.json', import.meta.url))('viem');
const arcAbi = parseAbi([
  'function depositForBurnWithHook(uint256 amount, uint32 destinationDomain, bytes32 mintRecipient, address burnToken, bytes32 destinationCaller, uint256 maxFee, uint32 minFinalityThreshold, bytes hookData)',
  'event MessageSent(bytes message)',
]);
const catalog = Object.freeze({
  // Circle's public Testnet catalog is not an approved deployment or an epoch observation.
  arcChainId: '5042002', arcRpc: 'https://rpc.testnet.arc.io', iris: 'https://iris-api-sandbox.circle.com',
  arcMessenger: '0x8fe6b999dc680ccfdd5bf7eb0974218be2542daa',
  arcTransmitter: '0xe737e5cebeeba77efe34d4aa090756590b1ce275', arcUsdc: '0x3600000000000000000000000000000000000000',
  stellarMessenger: 'CDNG7HXAPBWICI2E3AUBP3YZWZELJLYSB6F5CC7WLDTLTHVM74SLRTHP',
  stellarForwarder: 'CA66Q2WFBND6V4UEB7RD4SAXSVIWMD6RA4X3U32ELVFGXV5PJK4T4VSZ',
  issuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
});
export const sources = Object.freeze([
  'https://docs.arc.io/arc/references/connect-to-arc.md',
  'https://developers.circle.com/cctp/references/contract-addresses.md',
  'https://developers.circle.com/cctp/references/stellar-contracts.md',
  'https://developers.circle.com/cctp/references/stellar.md',
  'https://developers.circle.com/stablecoins/usdc-contract-addresses.md',
]);
const sourceDomain = 26;
const destinationDomain = 27;
const standard = 2000;
const uint = value => typeof value === 'string' && /^(0|[1-9][0-9]{0,35})$/.test(value);
const hash = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value) && !/^0+$/.test(value);
const evm = value => typeof value === 'string' && /^0x[0-9a-f]{40}$/.test(value) && !/^0x0+$/.test(value);
const epoch = value => uint(value?.height) && BigInt(value.height) > 0n && hash(value.hash);
const quantity = value => typeof value === 'string' && /^0x(0|[1-9a-f][0-9a-f]{0,63})$/.test(value);
const hashWord = value => typeof value === 'string' && value.startsWith('0x') && hash(value.slice(2));
const word = addr => addr.slice(2).padStart(64, '0');
const contractWord = addr => Buffer.from(StrKey.decodeContract(addr)).toString('hex');
const termsFor = review => review.sponsorTreasury?.rails?.cctp;
const MAX_STELLAR = (1n << 63n) - 1n;
const arcNativeScale = 10n ** 12n;

function money(value) {
  requireMatch(typeof value === 'string' && /^(0|[1-9][0-9]{0,11})\.[0-9]{7}$/.test(value));
  const units = BigInt(value.replace('.', ''));
  requireMatch(units <= MAX_STELLAR);
  return units;
}

/** Exact unsigned burn, approved checkpoint and a single fresh balance/fee cut. */
export function checkPreflight(review, terms) {
  const { deployment, source, target, amount, credit, burn, preflight } = terms;
  requireMatch(review.network === Networks.TESTNET && same(deployment?.catalog, catalog) &&
    deployment.stellarRpc === review.rpc && same(deployment.stellarReset, review.resetAnchor) &&
    uint(review.resetAnchor?.ledger) && BigInt(review.resetAnchor.ledger) > 0n && hash(review.resetAnchor?.ledgerHash) &&
    epoch(deployment.arcEpoch));
  requireMatch(evm(source?.account) && source.asset === catalog.arcUsdc && source.feePayer === source.account &&
    StrKey.isValidEd25519PublicKey(target?.account) && StrKey.isValidEd25519PublicKey(target?.feePayer) &&
    target.account !== target.feePayer && target.account !== catalog.issuer &&
    target.asset === new Asset('USDC', catalog.issuer).contractId(Networks.TESTNET));
  requireMatch(uint(amount) && uint(credit) && BigInt(amount) > 0n && BigInt(credit) <= MAX_STELLAR &&
    BigInt(credit) === BigInt(amount) * 10n);
  const forwarder = `0x${contractWord(catalog.stellarForwarder)}`;
  const hook = Buffer.alloc(32 + target.account.length);
  hook.writeUInt32BE(target.account.length, 28);
  hook.write(target.account, 32, 'ascii');
  requireMatch(same(burn, { method: 'depositForBurnWithHook', amount, destinationDomain, burnToken: source.asset,
    mintRecipient: forwarder, destinationCaller: forwarder, maxFee: '0', minFinalityThreshold: standard,
    hookData: `0x${hook.toString('hex')}` }));
  const { at, destination, quote, limits } = preflight ?? {};
  const now = Date.parse(review.issuedAt);
  requireMatch(Number.isSafeInteger(at) && at <= now && now - at <= 60_000 && destination?.at === at && quote?.at === at &&
    same(destination.resetAnchor, review.resetAnchor) && quote.sourceDomain === sourceDomain &&
    quote.destinationDomain === destinationDomain && Array.isArray(quote.rows));
  const thresholds = new Set();
  for (const row of quote.rows) {
    requireMatch(row && Object.keys(row).length === 2 && [1000, standard].includes(row.finalityThreshold) &&
      !thresholds.has(row.finalityThreshold) && Number.isFinite(row.minimumFee) && row.minimumFee >= 0 &&
      (row.finalityThreshold !== standard || row.minimumFee === 0));
    thresholds.add(row.finalityThreshold);
  }
  requireMatch(thresholds.has(standard));
  const account = destination.account;
  requireMatch(account?.id === target.account && account.account_id === target.account && Array.isArray(account.balances));
  const lines = account.balances.filter(line => line?.asset_code === 'USDC' && line.asset_issuer === catalog.issuer);
  const [line] = lines;
  requireMatch(lines.length === 1 && line.asset_type === 'credit_alphanum4' && line.is_authorized === true);
  const balance = money(line.balance), selling = money(line.selling_liabilities);
  requireMatch(selling <= balance && balance + money(line.buying_liabilities) + BigInt(credit) <= money(line.limit));
  const fees = ['arcApproval', 'arcExecution', 'stellarExecution'];
  requireMatch(limits && Object.keys(limits).length === fees.length && fees.every(key => uint(limits[key])) &&
    uint(preflight.arcNativeAvailable) && uint(preflight.arcNativeFloor) && uint(preflight.stellarFeePayerAvailable) &&
    BigInt(preflight.arcNativeAvailable) >= BigInt(preflight.arcNativeFloor) + BigInt(amount) * arcNativeScale +
      BigInt(limits.arcApproval) + BigInt(limits.arcExecution) &&
    BigInt(preflight.stellarFeePayerAvailable) >= BigInt(limits.stellarExecution));
  return { sourceDebit: amount, stellarCredit: credit, openingSpendable: String(balance - selling) };
}

/** Compare raw Iris message bytes, not decoded metadata which omits Stellar addresses. */
export function checkMessage(terms, message) {
  requireMatch(typeof message === 'string' && /^0x[0-9a-f]{928}$/.test(message));
  const wire = Buffer.from(message.slice(2), 'hex');
  const take = (start, end) => message.slice(2 + start * 2, 2 + end * 2);
  const nonce = take(12, 44), forwarder = contractWord(catalog.stellarForwarder);
  requireMatch(wire.readUInt32BE(0) === 1 && wire.readUInt32BE(148) === 1 && wire.readUInt32BE(4) === sourceDomain &&
    wire.readUInt32BE(8) === destinationDomain && hash(nonce) && take(44, 76) === word(catalog.arcMessenger) &&
    take(76, 108) === contractWord(catalog.stellarMessenger) && take(108, 140) === forwarder &&
    wire.readUInt32BE(140) === standard && wire.readUInt32BE(144) === standard &&
    take(152, 184) === word(catalog.arcUsdc) && take(184, 216) === forwarder &&
    BigInt(`0x${take(216, 248)}`) === BigInt(terms.amount) && take(248, 280) === word(terms.source.account) &&
    /^0+$/.test(take(280, 344)) && `0x${take(376, 464)}` === terms.burn.hookData);
  return { nonce, messageDigest: digest(wire) };
}

function rpc(original, method, params) {
  const { request, response } = original ?? {};
  requireMatch(request?.jsonrpc === '2.0' && request.method === method && same(request.params, params) &&
    (typeof request.id === 'string' || Number.isSafeInteger(request.id)) && response?.jsonrpc === '2.0' &&
    response.id === request.id && Object.hasOwn(response, 'result') && !Object.hasOwn(response, 'error'));
  return response.result;
}

function checkArcBurn(terms, iris, source) {
  const txHash = `0x${iris.sourceTransaction}`;
  requireMatch(source.endpoint === catalog.arcRpc &&
    rpc(source.chainId, 'eth_chainId', []) === `0x${BigInt(catalog.arcChainId).toString(16)}`);
  const tx = rpc(source.transaction, 'eth_getTransactionByHash', [txHash]);
  const receipt = rpc(source.receipt, 'eth_getTransactionReceipt', [txHash]);
  const b = terms.burn;
  const data = encodeFunctionData({ abi: arcAbi, functionName: b.method, args: [
    BigInt(b.amount), b.destinationDomain, b.mintRecipient, b.burnToken, b.destinationCaller, BigInt(b.maxFee), b.minFinalityThreshold, b.hookData,
  ] });
  requireMatch(tx?.hash === txHash && tx.from === terms.source.account && tx.to === catalog.arcMessenger &&
    tx.input === data && tx.value === '0x0' && hashWord(tx.blockHash) && quantity(tx.blockNumber) && quantity(tx.transactionIndex) &&
    receipt?.status === '0x1' && receipt.transactionHash === txHash && receipt.from === tx.from && receipt.to === tx.to &&
    receipt.blockHash === tx.blockHash && receipt.blockNumber === tx.blockNumber && receipt.transactionIndex === tx.transactionIndex &&
    quantity(receipt.gasUsed) && quantity(receipt.effectiveGasPrice) && Array.isArray(receipt.logs) && receipt.logs.length <= 100);
  const block = rpc(source.block, 'eth_getBlockByNumber', [tx.blockNumber, false]);
  const anchor = terms.deployment.arcEpoch;
  requireMatch(block?.hash === tx.blockHash && block.number === tx.blockNumber && Array.isArray(block.transactions) &&
    block.transactions[Number(tx.transactionIndex)] === txHash && BigInt(block.number) >= BigInt(anchor.height) &&
    (BigInt(block.number) !== BigInt(anchor.height) || block.hash === `0x${anchor.hash}`));
  const fees = BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice);
  requireMatch(fees > 0n && fees <= BigInt(terms.preflight.limits.arcExecution));
  const emitted = receipt.logs.filter(log => log.address === catalog.arcTransmitter);
  requireMatch(emitted.length === 1);
  const [log] = emitted;
  requireMatch(log.removed === false && log.transactionHash === txHash && log.transactionIndex === tx.transactionIndex &&
    log.blockHash === block.hash && log.blockNumber === block.number && quantity(log.logIndex) &&
    typeof log.data === 'string' && log.data.length <= 2_000 && Array.isArray(log.topics) && log.topics.length === 1);
  const event = decodeEventLog({ abi: arcAbi, eventName: 'MessageSent', topics: log.topics, data: log.data });
  // Iris fills relay metadata. Reconstruct the emitted unsigned message
  // solely for comparison with MessageSent; never submit these bytes.
  const unsigned = Buffer.from(iris.message.slice(2), 'hex');
  unsigned.fill(0, 12, 44);   // nonce
  unsigned.fill(0, 144, 148); // executed finality
  unsigned.fill(0, 344, 376); // expiry
  requireMatch(encodeAbiParameters([{ type: 'bytes' }], [event.args.message]) === log.data &&
    event.args.message === `0x${unsigned.toString('hex')}`);
  return { blockHash: block.hash, height: String(BigInt(block.number)), transactionIndex: String(BigInt(tx.transactionIndex)),
    eventIndex: String(BigInt(log.logIndex)), feeArcNative: String(fees) };
}

export function prepare(review) {
  const terms = termsFor(review);
  if (terms?.preflight) checkPreflight(review, terms);
  return { intents: review.actions, blockers: [
    ...(!terms?.preflight ? ['CCTP requires reviewed Arc/Stellar epochs, role identities, exact burn, Standard fee and trustline cut'] : []),
    'CCTP requires a non-fixture treasury reservation and reviewed Arc signer, Stellar forwarder, and cross-network reconciliation',
  ] };
}

export function observe(review, records) {
  const terms = termsFor(review);
  const record = records?.iris;
  if (!terms?.preflight || !record) return { missing: ['cctp-iris-message'], message: null };
  checkPreflight(review, terms);
  requireMatch(hash(record.sourceTransaction) && record.endpoint === catalog.iris && record.sourceDomain === sourceDomain);
  if (record.status === 'pending') return { missing: ['cctp-iris-attestation'], message: null, sourceTransaction: record.sourceTransaction };
  requireMatch(record.status === 'complete' && record.cctpVersion === 2 && typeof record.attestation === 'string' &&
    /^0x(?:[0-9a-f]{130}){1,32}$/.test(record.attestation));
  const message = checkMessage(terms, record.message);
  const burn = records.arc ? checkArcBurn(terms, record, records.arc) : null;
  return { missing: burn ? [] : ['cctp-arc-burn-receipt'], sourceTransaction: record.sourceTransaction, message, burn,
    attestationDigest: digest(Buffer.from(record.attestation.slice(2), 'hex')) };
}

export function audit(review, observations, independent) {
  const claims = [];
  const terms = termsFor(review);
  if (terms?.preflight) claims.push({ claim: 'cctp-burn-and-trustline-preflight', status: 'matched', actual: checkPreflight(review, terms) });
  else claims.push({ claim: 'cctp-burn-and-trustline-preflight', status: 'missing' });
  const original = independent?.sponsorTreasury?.rails?.cctp;
  if (original && terms?.preflight && observations?.message) {
    requireMatch(independent.review?.scopeDigest === pin(review) && pin(independent.review) === independent.reviewDigest);
    const copy = observe(review, original);
    requireMatch(same(copy, observations));
    claims.push({ claim: 'cctp-message-bytes', status: 'matched', actual: copy.message, source: pin(original.iris) });
    if (copy.burn) claims.push({ claim: 'cctp-arc-burn-link', status: 'matched', actual: copy.burn, source: pin(original.arc) });
  } else claims.push({ claim: 'cctp-message-bytes', status: 'missing' });
  claims.push({ claim: 'cctp-burn-attested-forward-and-spendable-credit', status: 'held',
    reason: 'Require independent original Arc inclusion and fees, Stellar mint_and_forward, nonce consumption and recipient trustline delta; matching message bytes are not delivery.' });
  return { verified: false, claims, sources };
}
