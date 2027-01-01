import { createRequire } from 'node:module';

const { Address, StrKey, xdr } = createRequire(new URL('../../tools/stellar/package.json', import.meta.url))('@stellar/stellar-sdk');

// The pinned confidential token uses Soroban's default event format: a
// symbol-keyed map in key order, including a present empty map for merge.
const payloads = {
  register: [['auditor_id', 'scvU32']],
  deposit: [['amount', 'scvI128']],
  merge: [],
  transfer: [
    ['b_tilde', 'scvBytes', 32],
    ['b_tilde_aud_s', 'scvBytes', 32],
    ['r_e_point', 'scvBytes', 64],
    ['r_tilde_aud_r', 'scvBytes', 32],
    ['r_tilde_aud_s', 'scvBytes', 32],
    ['sigma', 'scvBytes', 32],
    ['v_tilde', 'scvBytes', 32],
    ['v_tilde_aud_r', 'scvBytes', 32],
    ['v_tilde_aud_s', 'scvBytes', 32],
  ],
  withdraw: [
    ['amount', 'scvI128'],
    ['b_tilde', 'scvBytes', 32],
    ['b_tilde_aud_s', 'scvBytes', 32],
    ['r_e_point', 'scvBytes', 64],
    ['r_tilde_aud_s', 'scvBytes', 32],
    ['sigma', 'scvBytes', 32],
  ],
};
const schedule = [
  ['register', 0],
  ['register', 1],
  ['deposit', 0, 0, 100n],
  ['merge', 0],
  ['transfer', 0, 1],
  ['merge', 1],
  ['withdraw', 1, 1, 12n],
];

function requireActivity(condition) {
  if (!condition) throw new Error('Wallet public activity refused.');
}

function decode(encoded) {
  try {
    return xdr.ScVal.fromXDR(encoded, 'base64');
  } catch {
    throw new Error('Wallet public activity refused.');
  }
}

function checkAccount(encoded, expected) {
  const value = decode(encoded);
  requireActivity(value.type === 'scvAddress' && value.value.type === 'scAddressTypeAccount' &&
    Address.fromScAddress(value.value).toString() === expected);
}

function readPayload(encoded, schema) {
  const value = decode(encoded);
  const entries = value.value;
  requireActivity(value.type === 'scvMap' && Array.isArray(entries) && entries.length === schema.length);
  for (let i = 0; i < schema.length; i++) {
    const [name, type, bytes] = schema[i];
    const { key, val } = entries[i];
    requireActivity(key.type === 'scvSymbol' && key.value === name && val.type === type &&
      (bytes === undefined || val.value.value.byteLength === bytes));
  }
  return entries;
}

// The caller has already bound these canonical XDR rows to the approved
// token, ledger coordinates and capture. Only the public schedule is emitted.
export function publicActivity({ token, holders, auditor }, events) {
  requireActivity(StrKey.isValidContract(token) && StrKey.isValidContract(auditor.registry) &&
    holders.every(address => StrKey.isValidEd25519PublicKey(address)) && events.length === schedule.length);
  return schedule.map(([type, actor, recipient, amount], i) => {
    const { topic, value, ledger, txHash } = events[i];
    requireActivity(topic.length === (recipient === undefined ? 2 : 3));
    const name = decode(topic[0]);
    requireActivity(name.type === 'scvSymbol' && name.value === type);
    const from = holders[actor];
    checkAccount(topic[1], from);
    if (recipient !== undefined) checkAccount(topic[2], holders[recipient]);

    const fields = readPayload(value, payloads[type]);
    if (type === 'register') requireActivity(fields[0].val.value === auditor.id);
    if (amount !== undefined) {
      const { hi, lo } = fields[0].val.value;
      requireActivity(hi === 0n && lo === amount);
      return { type, ledger, txHash, from, to: holders[recipient], amount: amount.toString() };
    }
    if (recipient === undefined) return { type, ledger, txHash, account: from };
    return { type, ledger, txHash, from, to: holders[recipient] };
  });
}
