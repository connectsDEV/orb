import { Address, Networks, StrKey, hash, nativeToScVal, verify, xdr } from '@stellar/stellar-sdk';

const testnetId = hash(Buffer.from(Networks.TESTNET));
const maxI128 = (1n << 127n) - 1n;
const positiveStroops = /^[1-9][0-9]{0,38}$/;
const authorizationIdPattern = /^[0-9a-f]{32}$/;
const publicKeyPattern = /^[0-9a-f]{64}$/;
const signaturePattern = /^[0-9a-f]{128}$/i;

function requireThat(condition, reason) {
  if (!condition) throw new Error(`Voucher: ${reason}`);
}

function stroops(value, label) {
  requireThat(typeof value === 'string' && positiveStroops.test(value), `invalid ${label}`);
  const amount = BigInt(value);
  requireThat(amount <= maxI128, `${label} exceeds i128`);
  return amount;
}

// Pinned one-way-channel Commitment::into_bytes (prepare_commitment) and
// stellar-mpp-sdk 0.7.1 sdk/src/channel/commitment.ts. Soroban's struct map
// uses symbol keys sorted by name; the signature is over the raw ScVal XDR.
function commitment(networkId, channel, amount) {
  const entry = (name, val) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(name), val });
  return xdr.ScVal.scvMap([
    entry('amount', nativeToScVal(amount, { type: 'i128' })),
    entry('channel', Address.contract(StrKey.decodeContract(channel)).toScVal()),
    entry('domain', xdr.ScVal.scvSymbol('chancmmt')),
    entry('network', xdr.ScVal.scvBytes(networkId)),
  ]);
}

/** Low-level contract-vector verification. Use verifyVoucher for production vouchers. */
export function verifyCommitment({ networkId, channel, cumulativeStroops, commitmentPublicKey, signature }) {
  requireThat(networkId instanceof Uint8Array && networkId.length === 32, 'expected a 32-byte network ID');
  requireThat(typeof commitmentPublicKey === 'string' && publicKeyPattern.test(commitmentPublicKey),
    'expected a 32-byte lowercase hex commitment public key');
  requireThat(typeof signature === 'string' && signaturePattern.test(signature), 'expected a 64-byte hex signature');
  const amount = stroops(cumulativeStroops, 'commitment amount');
  const bytes = commitment(networkId, channel, amount).toXDR();
  requireThat(verify(bytes, Buffer.from(signature, 'hex'), Buffer.from(commitmentPublicKey, 'hex')),
    'invalid commitment signature');
  return signature.toLowerCase();
}

function challengeData({ networkPassphrase, instance, commitmentPublicKey, capStroops },
  { authorizationId, incrementStroops, cumulativeStroops }) {
  requireThat(networkPassphrase === Networks.TESTNET, 'requires Stellar testnet');
  requireThat(typeof instance === 'string' && StrKey.isValidContract(instance), 'invalid pinned channel address');
  requireThat(typeof commitmentPublicKey === 'string' && publicKeyPattern.test(commitmentPublicKey),
    'expected a 32-byte lowercase hex commitment public key');
  requireThat(typeof authorizationId === 'string' && authorizationIdPattern.test(authorizationId),
    'invalid authorization ID');
  const increment = stroops(incrementStroops, 'increment');
  const cumulative = stroops(cumulativeStroops, 'cumulative amount');
  const cap = stroops(capStroops, 'channel cap');
  requireThat(increment <= cumulative && cumulative <= cap, 'intent is outside channel bounds');
  return {
    id: authorizationId,
    method: 'stellar',
    intent: 'channel',
    request: {
      amount: incrementStroops,
      channel: instance,
      externalId: authorizationId,
      methodDetails: {
        reference: authorizationId,
        network: 'testnet',
        cumulativeAmount: (cumulative - increment).toString(),
      },
    },
  };
}

/** Local MPP channel challenge data, not an authenticated HTTP Payment header. */
export function challenge(pins, intent) {
  const data = challengeData(pins, intent);
  return {
    challenge: data,
    commitmentXdr: commitment(testnetId, data.request.channel, BigInt(intent.cumulativeStroops)).toXDR('base64'),
    cumulativeStroops: intent.cumulativeStroops,
  };
}

/** Verify the credential for the exact durable intent. Replay handling belongs to the coordinator. */
export function verifyVoucher(pins, intent, credential) {
  const expected = challengeData(pins, intent);
  const actual = credential?.challenge;
  const request = actual?.request;
  const details = request?.methodDetails;
  requireThat(actual?.id === expected.id && actual.method === expected.method && actual.intent === expected.intent &&
    request?.amount === expected.request.amount && request.channel === expected.request.channel &&
    request.externalId === expected.request.externalId && request.description === undefined &&
    details?.reference === expected.request.methodDetails.reference && details.network === expected.request.methodDetails.network &&
    details.cumulativeAmount === expected.request.methodDetails.cumulativeAmount, 'credential challenge mismatch');
  const payload = credential.payload;
  requireThat(payload?.action === 'voucher', 'expected a voucher action');
  requireThat(payload.amount === intent.cumulativeStroops, 'voucher amount does not match the intent');
  return verifyCommitment({
    networkId: testnetId,
    channel: expected.request.channel,
    cumulativeStroops: intent.cumulativeStroops,
    commitmentPublicKey: pins.commitmentPublicKey,
    signature: payload.signature,
  });
}
