import { CIRCUIT_DIGESTS, requireDigest, requirePinnedSdk } from '../policy.mjs';

// Reviewed circuit sizes and measured BB subgroup + 1 (wallet-size-1734a96f).
const circuits = Object.freeze({
  register: { bytes: 63_885, g1Points: 8_193, publicInputs: 6, encode: 'encodeRegisterData' },
  transfer: { bytes: 82_000, g1Points: 16_385, publicInputs: 25, encode: 'encodeTransferData' },
  withdraw: { bytes: 73_991, g1Points: 16_385, publicInputs: 16, encode: 'encodeWithdrawData' },
});
const g1 = { bytes: 1_048_640, digest: '8d53953450cd6e90a945837d4982981513e2f44db7b20fd477f104b041be304d' };
const g2 = { bytes: 128, digest: '01797bfc4de5a96f0e516a9ea4537d18786dc30cb991aca4274c95822b69c32f' };
const bbWasm = '/vendor/bb-wasm/barretenberg.wasm';
const proofBytes = 14_592; // Pinned non-ZK UltraKeccakHonk proof, excluding public inputs.
let proving = false;

async function readPinned(path, size, digest, signal) {
  const url = new URL(path, location.origin);
  const response = await fetch(url, {
    mode: 'same-origin', credentials: 'omit', redirect: 'error', cache: 'no-store', signal,
  });
  if (!response.ok || response.url !== url.href || !response.body) throw new Error();
  const bytes = new Uint8Array(size);
  const reader = response.body.getReader();
  let offset = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value.byteLength > size - offset) {
        await reader.cancel();
        throw new Error();
      }
      bytes.set(value, offset);
      offset += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  if (offset !== size) throw new Error();
  return requireDigest(bytes, digest, path);
}

async function gunzip(bytes) {
  if (bytes[0] !== 31 || bytes[1] !== 139 || bytes[2] !== 8) throw new Error();
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function encode(sdk, method, witness, proof) {
  // The reviewed Stellar UMD may not export Buffer as a global. Its public
  // XDR serializer returns the bundled Buffer. The original SDK's encoder
  // only needs it synchronously; don't replace an existing global or retain it.
  const needsBuffer = globalThis.Buffer === undefined;
  if (needsBuffer) {
    const xdrBytes = globalThis.StellarSdk.xdr.ScVal.scvVoid().toXDR();
    const Buffer = xdrBytes.constructor;
    if (typeof Buffer.from !== 'function' || !Buffer.isBuffer?.(xdrBytes)) throw new Error();
    globalThis.Buffer = Buffer;
  }
  try {
    const bytes = sdk[method](witness, proof).bytes();
    try {
      return bytes.toHex();
    } finally {
      bytes.fill(0);
    }
  } finally {
    if (needsBuffer) delete globalThis.Buffer;
  }
}

// Host at the reviewed loopback origin with cross-origin isolation and egress
// denied. Load the original Stellar UMD as a classic script before the SDK;
// keep the reviewed import map and native worker/wasm siblings untouched.
// Approve the dependency bytes before serving them (including the Wasm URL).
// Only the caller may hand the returned sensitive hex to local host stdin.
export async function prove(sdk, name, witness) {
  if (proving || typeof name !== 'string' || !Object.hasOwn(circuits, name) ||
      location.protocol !== 'http:' || location.hostname !== '127.0.0.1' ||
      !location.port || !globalThis.crossOriginIsolated || !globalThis.isSecureContext) {
    throw new Error('Wallet lab proof refused (setup).');
  }
  const reads = new AbortController();
  proving = true;
  let stage = 'artifact integrity';
  let proof;
  try {
    requirePinnedSdk(sdk);
    const circuitSpec = circuits[name];
    const circuitPath = `${name}.json`;
    const vkPath = `vks/${name}.vk.bin`;
    const signal = AbortSignal.any([reads.signal, AbortSignal.timeout(15 * 60_000)]);
    const [circuitBytes, vk, g1Bytes, g2Bytes] = await Promise.all([
      readPinned(`/circuits/${circuitPath}`, circuitSpec.bytes, CIRCUIT_DIGESTS[circuitPath], signal),
      readPinned(`/circuits/${vkPath}`, 1_760, CIRCUIT_DIGESTS[vkPath], signal),
      readPinned('/crs/g1.dat', g1.bytes, g1.digest, signal),
      readPinned('/crs/g2.dat', g2.bytes, g2.digest, signal),
    ]);
    const circuit = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(circuitBytes));
    const acir = await gunzip(Uint8Array.fromBase64(circuit.bytecode));
    stage = 'runtime';
    const [{ Noir }, { Barretenberg, RawBuffer, splitHonkProof }] = await Promise.all([
      import('@noir-lang/noir_js'), import('@aztec/bb.js'),
    ]);
    const raw = (bytes) => new RawBuffer(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    signal.throwIfAborted();
    const api = await Barretenberg.new({ threads: 1, wasmPath: bbWasm, logger: () => {} });
    let combined;
    try {
      if (await api.getNumThreads() !== 1) throw new Error();
      await api.srsInitSrs(raw(g1Bytes.subarray(0, circuitSpec.g1Points * 64)), circuitSpec.g1Points, raw(g2Bytes));
      signal.throwIfAborted();

      stage = 'proof generation';
      const { witness: compressedWitness } = await new Noir(circuit).execute(witness.inputs);
      try {
        const witnessBytes = await gunzip(compressedWitness);
        try {
          signal.throwIfAborted();
          combined = await api.acirProveUltraKeccakHonk(acir, witnessBytes);
        } finally {
          witnessBytes.fill(0);
        }
      } finally {
        compressedWitness.fill(0);
      }
      stage = 'verification key';
      const derivedVk = await api.acirWriteVkUltraKeccakHonk(acir);
      if (derivedVk.length !== vk.length || !derivedVk.every((byte, index) => byte === vk[index])) throw new Error();
      signal.throwIfAborted();

      stage = 'proof verification';
      // BB's original result already contains the public inputs alongside the
      // proof. Verify it directly, then split off what the SDK encoder needs.
      if (combined.length !== proofBytes + circuitSpec.publicInputs * 32 ||
          await api.acirVerifyUltraKeccakHonk(combined, raw(vk)) !== true) throw new Error();
      ({ proof } = splitHonkProof(combined, circuitSpec.publicInputs));
      stage = 'worker disposal';
    } finally {
      combined?.fill(0);
      await api.destroy();
    }
    stage = 'encoding';
    signal.throwIfAborted();
    return encode(sdk, circuitSpec.encode, witness, proof);
  } catch {
    // Never let a dependency error expose witness inputs, proof or XDR bytes.
    throw new Error(`Wallet lab proof refused (${stage}).`);
  } finally {
    reads.abort();
    proof?.fill(0);
    proving = false;
  }
}
