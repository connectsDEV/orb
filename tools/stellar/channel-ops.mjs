import { Address, Asset, Networks, Operation, StrKey, hash, nativeToScVal, xdr } from '@stellar/stellar-sdk';

const MAX_I128 = (1n << 127n) - 1n;
const MAX_U64 = (1n << 64n) - 1n;
const MAX_U32 = (1n << 32n) - 1n;
const TESTNET_XLM = Asset.native().contractId(Networks.TESTNET);
const decimal = /^(?:0|[1-9][0-9]*)$/;
const hex = /^[0-9a-f]+$/;

function integer(value, max, name, minimum = 0n) {
  if (typeof value === 'string' && value.length <= max.toString().length && decimal.test(value)) {
    const n = BigInt(value);
    if (n >= minimum && n <= max) return n;
  }
  throw new Error(`Invalid ${name}`);
}

function hexBytes(value, size, name) {
  if (typeof value === 'string' && value.length === size * 2 && hex.test(value)) return Buffer.from(value, 'hex');
  throw new Error(`Invalid ${name}: expected ${size} bytes in lowercase hex`);
}

function fixedBytes(value, size, name) {
  return value instanceof Uint8Array && value.length === size ? value : hexBytes(value, size, name);
}

function account(value, name) {
  if (!StrKey.isValidEd25519PublicKey(value)) throw new Error(`Invalid ${name} account`);
  return Address.fromString(value);
}

function preimage(deployer, salt) {
  return xdr.ContractIdPreimage.contractIdPreimageFromAddress(new xdr.ContractIdPreimageFromAddress({
    address: deployer.toScAddress(), salt: fixedBytes(salt, 32, 'deployment salt'),
  }));
}

function instanceFor(networkId, contractIdPreimage) {
  const input = xdr.HashIdPreimage.envelopeTypeContractId(new xdr.HashIdPreimageContractId({
    networkId, contractIdPreimage,
  }));
  return StrKey.encodeContract(hash(input.toXDR()));
}

/** Provisions the deterministic C-address pin from a treasury, network passphrase, and chosen 32-byte salt. */
export function deriveChannelInstance({ networkPassphrase, treasury }, salt) {
  if (typeof networkPassphrase !== 'string' || networkPassphrase.length === 0) throw new Error('Invalid network passphrase');
  return instanceFor(hash(Buffer.from(networkPassphrase)), preimage(account(treasury, 'treasury'), salt));
}

const i128 = (value) => nativeToScVal(value, { type: 'i128' });

/**
 * Builds base64 Operation XDR without an envelope or Soroban authorization entries.
 * Release uses the pinned authority; deploy, closeStart and refund use treasury; close uses recipient.
 * The caller owns state checks, simulation, and authorization. Nothing here establishes ledger state.
 * Amounts are canonical decimal stroop strings. Salt and voucher signature are bytes or lowercase hex.
 */
export function createChannelOps(pins) {
  const {
    networkPassphrase, receivingContract, xlmSac, instance, authority, treasury, recipient,
    releaseId, routeId, capStroops, codeHash, commitmentPublicKey, refundDelay,
  } = pins;
  if (networkPassphrase !== Networks.TESTNET || xlmSac !== TESTNET_XLM) throw new Error('Expected testnet native XLM SAC');
  if (!StrKey.isValidContract(receivingContract) || !StrKey.isValidContract(instance) ||
      receivingContract === instance || receivingContract === xlmSac || instance === xlmSac) {
    throw new Error('Invalid or overlapping receiver and channel contract pins');
  }
  account(authority, 'release authority');
  const funder = account(treasury, 'treasury');
  const payout = account(recipient, 'recipient');
  const commitmentKey = hexBytes(commitmentPublicKey, 32, 'commitment public key');
  if (new Set([authority, treasury, recipient, StrKey.encodeEd25519PublicKey(commitmentKey)]).size !== 4) {
    throw new Error('Overlapping release, treasury, recipient or commitment roles');
  }
  const networkId = hash(Buffer.from(networkPassphrase));
  const wasmHash = hexBytes(codeHash, 32, 'channel Wasm hash');
  const allocationId = hexBytes(releaseId, 16, 'release ID');
  const route = integer(routeId, MAX_U64, 'route ID');
  const cap = integer(capStroops, MAX_I128, 'channel cap', 1n);
  const delay = integer(refundDelay, MAX_U32, 'refund delay', 1n);
  const cumulative = (value) => i128(integer(value, cap, 'cumulative amount'));
  const invoke = (contract, func, args, source) => Operation.invokeContractFunction({
    contract, function: func, args, source,
  }).toXDR('base64');

  return {
    release() {
      return invoke(receivingContract, 'release', [xdr.ScVal.scvBytes(allocationId), xdr.ScVal.scvU64(route), i128(cap)], authority);
    },
    deploy(salt) {
      const contractIdPreimage = preimage(funder, salt);
      if (instanceFor(networkId, contractIdPreimage) !== instance) throw new Error('Deployment does not derive the pinned channel instance');
      const func = xdr.HostFunction.hostFunctionTypeCreateContractV2(new xdr.CreateContractArgsV2({
        contractIdPreimage,
        executable: xdr.ContractExecutable.contractExecutableWasm(wasmHash),
        constructorArgs: [
          Address.fromString(xlmSac).toScVal(), funder.toScVal(), xdr.ScVal.scvBytes(commitmentKey),
          payout.toScVal(), i128(cap), xdr.ScVal.scvU32(Number(delay)),
        ],
      }));
      return Operation.invokeHostFunction({ func, source: treasury }).toXDR('base64');
    },
    prepareCommitment(amountStroops) {
      return invoke(instance, 'prepare_commitment', [cumulative(amountStroops)]);
    },
    close(amountStroops, signature) {
      return invoke(instance, 'close', [cumulative(amountStroops), xdr.ScVal.scvBytes(fixedBytes(signature, 64, 'voucher signature'))], recipient);
    },
    closeStart() {
      return invoke(instance, 'close_start', [], treasury);
    },
    refund() {
      return invoke(instance, 'refund', [], treasury);
    },
  };
}
