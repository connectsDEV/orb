import { parameter, sha256 } from './proof.mjs';
import { checkStatement, exact, statementFields, verifyLocal, verifyProof } from './verify.mjs';
import { corroborateLedger, loadRelease, networkPassphrase, rpcClient,
  validateConfirmed, validateDeployment, validateRelease } from './ledger.mjs';

const limit = 2 * 1024 * 1024;
const proofKeyHash = () => sha256(parameter('vk-contract.json'));
const paidFields = [...statementFields, 'codeHash', 'keyHash', 'deployment', 'seal', 'certify', 'transfers'];
const transferFields = ['from', 'to', 'asset', 'amountStroops'];
const commitment = signal => BigInt(signal).toString(16).padStart(64, '0');

function parseReceipt(bytes) {
  const source = new TextDecoder('utf-8', {fatal:true}).decode(bytes);
  const record = JSON.parse(source);
  // JSON.parse accepts duplicate names. Reject hidden, overwritten values and
  // escaped aliases so a public receipt cannot carry data outside its schema.
  const objects = [];
  const tokens = /"(?:[^"\\]+|\\.)*"(\s*:)?|[{}]/g;
  for (const token of source.matchAll(tokens)) {
    if (token[0] === '{') objects.push(new Set());
    else if (token[0] === '}') objects.pop();
    else if (token[1]) {
      const name = JSON.parse(token[0].slice(0, -token[1].length));
      const object = objects.at(-1);
      if (object.has(name)) throw new Error('Duplicate receipt field.');
      object.add(name);
    }
  }
  return record;
}

function checkPaid(statement, pins, {deployment, seal, certify}, expectedContext) {
  if (!pins) throw new Error('Paid receipt verification needs separately trusted BAGLE_RELEASE_CONFIG pins.');
  if (statement.networkPassphrase !== networkPassphrase || statement.contractId !== pins.contractId)
    throw new Error('Verdict network or contract differs from release pins.');
  const context = checkStatement(statement, expectedContext);
  const signals = statement.publicSignals.slice(2, 9).map(commitment);
  const firstSix = [signals[0], signals[1], signals[2], signals[4], signals[5], signals[6]];
  const {proof, publicSignals} = statement;
  validateDeployment(deployment, pins);
  const sealed = validateConfirmed(seal, pins, {operation:'seal', context, firstSix});
  const certified = validateConfirmed(certify, pins, {operation:'certify', context, finalCommitment:signals[3],
    outcome:Number(publicSignals[9]), proof});
  // The final choice is enabled after the sealing ledger has closed; a certificate in
  // that same ledger is not evidence of that pre-lock workflow.
  if (!(deployment.ledger < seal.ledger && seal.ledger < certify.ledger))
    throw new Error('Wrong deployment, seal and certification ledger order.');
  return {context, transfers:certified.transfers, sealEvents:sealed.events, certifyEvents:certified.events};
}

/** Build a public receipt from already verified proof material and confirmed RPC records. */
export function buildReceipt(statement, pins, records) {
  exact(statement, statementFields);
  exact(records, ['deployment', 'seal', 'certify']);
  const {transfers} = checkPaid(statement, pins, records);
  return {...statement, codeHash:pins.codeHash, keyHash:proofKeyHash(), ...records, transfers};
}

/** Verify proof and archived evidence against separately supplied release pins, with optional RPC corroboration. */
export async function verifyReceipt(bytes, {digest, context, rpc, pins: trustedPins} = {}) {
  if (!(bytes instanceof Uint8Array) || bytes.length > limit || sha256(bytes) !== digest)
    throw new Error('Receipt digest mismatch.');
  if (context !== undefined && (typeof context !== 'string' || !/^[0-9a-f]{64}$/.test(context)))
    throw new Error('Expected context must be 32 bytes of lowercase hexadecimal.');
  const record = parseReceipt(bytes);
  if (record?.networkPassphrase === 'local' || record?.contractId === 'local')
    return {status:rpc === undefined ? 'valid' : 'unavailable', context:await verifyLocal(bytes, digest, context)};
  exact(record, paidFields);
  const pins = trustedPins === undefined ? loadRelease() : validateRelease(trustedPins);
  if (!pins) throw new Error('Paid receipt verification needs separately trusted BAGLE_RELEASE_CONFIG pins.');
  if (record.codeHash !== pins.codeHash || record.keyHash !== proofKeyHash())
    throw new Error('Verdict code or key differs from release pins.');
  const {deployment, seal, certify} = record;
  const transactions = {deployment, seal, certify};
  const checked = checkPaid(record, pins, transactions, context);
  if (!Array.isArray(record.transfers) || record.transfers.length !== checked.transfers.length)
    throw new Error('Verdict transfer summaries do not match archived events.');
  record.transfers.forEach((transfer, index) => {
    exact(transfer, transferFields);
    if (transferFields.some(key => transfer[key] !== checked.transfers[index][key]))
      throw new Error('Verdict transfer summaries do not match archived events.');
  });
  await verifyProof(record, checked.context);
  if (rpc === undefined) return {status:'valid', context:checked.context};
  const request = rpcClient(rpc);
  const matches = await corroborateLedger(request, pins, transactions, checked.sealEvents, checked.certifyEvents);
  return {status:matches ? 'corroborated' : 'unavailable', context:checked.context};
}
