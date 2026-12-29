import { Account, Asset, Keypair, Memo, Operation, StrKey, TransactionBuilder, xdr } from '@stellar/stellar-sdk';
import { networkPassphrase } from './ledger.mjs';
import { exact } from './verify.mjs';

const decimal = /^(0|[1-9][0-9]{0,18})$/;
const digest = /^[0-9a-f]{64}$/;
const maxAmount = 9223372036854775807n;
const account = value => typeof value === 'string' && StrKey.isValidEd25519PublicKey(value);
const hex = value => Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('hex');

export function validateSplitRecipients(recipients) {
  if (!Array.isArray(recipients) || recipients.length !== 2) throw new Error('Expected two split recipients.');
  const [first, second] = recipients.map(entry => {
    exact(entry, ['address', 'stroops']);
    const {address, stroops} = entry;
    if (!account(address) || typeof stroops !== 'string' || !decimal.test(stroops) || stroops === '0')
      throw new Error('Invalid split recipient or amount.');
    return {address, stroops};
  });
  if (first.address === second.address || BigInt(first.stroops) + BigInt(second.stroops) > maxAmount)
    throw new Error('Duplicate split recipient or overflowing price.');
  return [first, second];
}

function xlm(stroops) {
  return `${stroops.slice(0, -7) || '0'}.${stroops.slice(-7).padStart(7, '0')}`;
}

/** Prepare a single ordinary testnet transaction. Both payments succeed or neither does. */
export function prepareSplit({payer, sequence, recipients, feeStroops, expiresAt, context}) {
  const terms = validateSplitRecipients(recipients);
  if (!account(payer) || terms.some(({address}) => address === payer) ||
      typeof sequence !== 'string' || !decimal.test(sequence) || BigInt(sequence) >= maxAmount ||
      !Number.isInteger(feeStroops) || feeStroops < 200 || feeStroops > 0xffffffff || feeStroops % 2 ||
      !Number.isSafeInteger(expiresAt) || expiresAt <= 0 || typeof context !== 'string' || !digest.test(context))
    throw new Error('Invalid split transaction bounds.');
  const builder = new TransactionBuilder(new Account(payer, sequence), {
    fee: String(feeStroops / 2), networkPassphrase,
  }).addMemo(Memo.hash(context)).setTimebounds(0, expiresAt);
  for (const {address, stroops} of terms) builder.addOperation(Operation.payment({
    destination:address, asset:Asset.native(), amount:xlm(stroops),
  }));
  const tx = builder.build();
  return {hash:hex(tx.hash()), unsignedXdr:tx.toXdr(), sequence:tx.sequence, feeStroops:String(feeStroops), expiresAt};
}

function decode(type, encoded) {
  if (typeof encoded !== 'string' || encoded.length > 16_384) throw new Error('Invalid split evidence XDR.');
  const decoded = type.fromXDR(encoded, 'base64');
  if (decoded.toXDR('base64') !== encoded) throw new Error('Noncanonical split evidence XDR.');
  return decoded;
}

/** Accept one exact ordinary envelope and its one source signature, not a fee bump. */
export function checkOrderEnvelope(unsignedXdr, signedXdr) {
  const envelope = decode(xdr.TransactionEnvelope, signedXdr);
  if (envelope.type !== 'envelopeTypeTx') throw new Error('Ordinary envelope required.');
  const tx = TransactionBuilder.fromXDR(signedXdr, networkPassphrase);
  const wanted = TransactionBuilder.fromXDR(unsignedXdr, networkPassphrase);
  const [signature] = tx.signatures;
  const key = Keypair.fromPublicKey(wanted.source);
  const signedHash = tx.hash();
  if (hex(signedHash) !== hex(wanted.hash()) || tx.signatures.length !== 1 ||
      hex(signature.hint.toBytes()) !== hex(key.signatureHint()) || !key.verify(signedHash, signature.signature))
    throw new Error('Envelope or payer differs from the quoted transaction.');
}

/** Check just the atomic payment result, not the provenance or inclusion of the supplied record. */
export function checkSplitResult(resultXdr, feeStroops, status) {
  const {feeCharged, result} = decode(xdr.TransactionResult, resultXdr);
  if (feeCharged <= 0n || feeCharged > BigInt(feeStroops)) throw new Error('Split fee exceeds the quoted bound.');
  if (status === 'FAILED' && result.type === 'txFailed' && result.value.length === 2 &&
      !result.value.every(paymentSucceeded)) return 'failed';
  if (status === 'SUCCESS' && result.type === 'txSuccess' && result.value.length === 2 &&
      result.value.every(paymentSucceeded)) return 'confirmed';
  throw new Error('Split result contradicts the transaction status.');
}

function paymentSucceeded(op) {
  return op.type === 'opInner' && op.value.type === 'payment' && op.value.value.type === 'paymentSuccess';
}
