import { contextFor, parameter, rules, sha256 } from './proof.mjs';

const decimal = value => typeof value === 'string' && /^(0|[1-9][0-9]{0,76})$/.test(value);
const pair = value => Array.isArray(value) && value.length === 2 && value.every(decimal);
const point = value => Array.isArray(value) && value.length === 3 && value.every(decimal) && value[2] === '1';

export function exact(record, keys) {
  if (!record || typeof record !== 'object' || Array.isArray(record) ||
      Object.keys(record).length !== keys.length || !keys.every(key => Object.hasOwn(record, key)))
    throw new Error('Unexpected or missing evidence fields.');
}

export const statementFields = ['format', 'networkPassphrase', 'contractId', 'gameId', 'roomId',
  'meetingId', 'rules', 'proof', 'publicSignals'];

export function checkStatement(record, expectedContext) {
  const { proof, publicSignals: signals } = record;
  exact(proof, ['protocol', 'curve', 'pi_a', 'pi_b', 'pi_c']);
  if (record.format !== 'bagle/verdict/v1' || record.rules !== rules ||
      proof.protocol !== 'groth16' || proof.curve !== 'bn254' || !point(proof.pi_a) || !point(proof.pi_c) ||
      !Array.isArray(proof.pi_b) || proof.pi_b.length !== 3 || !proof.pi_b.every(pair) ||
      proof.pi_b[2][0] !== '1' || proof.pi_b[2][1] !== '0' ||
      !Array.isArray(signals) || signals.length !== 10 || !signals.every(decimal) || !/^[0-7]$/.test(signals[9]))
    throw new Error('Malformed plurality-7-v1 statement.');
  const context = contextFor(record);
  if ((expectedContext !== undefined && context !== expectedContext) ||
      signals[0] !== BigInt('0x' + context.slice(0, 32)).toString() ||
      signals[1] !== BigInt('0x' + context.slice(32)).toString()) throw new Error('Wrong meeting context.');
  return context;
}

// snarkjs caches a shared curve and its worker pool. Serialize verification so
// a simultaneous MCP request cannot terminate another verification's workers.
let ready = Promise.resolve();
export async function verifyProof(record, expectedContext) {
  const context = checkStatement(record, expectedContext);
  const key = JSON.parse(parameter('verification_key.json'));
  if (key.IC.length !== 11 || key.curve !== 'bn254') throw new Error('Invalid release key.');
  const verify = ready.then(async () => {
    const { curves, groth16 } = await import('snarkjs');
    const curve = await curves.getCurveFromName(key.curve);
    try {
      if (!await groth16.verify(key, record.publicSignals, record.proof)) throw new Error('Invalid verdict proof.');
    } finally { await curve.terminate(); }
  });
  ready = verify.catch(() => {});
  await verify;
  return context;
}

export async function verifyLocal(bytes, digest, expectedContext) {
  if (bytes.length > 16384 || sha256(bytes) !== digest) throw new Error('Receipt digest mismatch.');
  const record = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  exact(record, statementFields);
  if (record.networkPassphrase !== 'local' || record.contractId !== 'local') throw new Error('Not a local proof.');
  return verifyProof(record, expectedContext);
}
