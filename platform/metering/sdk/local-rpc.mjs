import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline';
import { Address, Networks, TransactionBuilder, scValToNative, xdr } from '@stellar/stellar-sdk';

// The pinned SDK constructs its own HTTP clients. Select the same CJS Axios
// instance before construction, in a dedicated process with no network access.
const axios = createRequire(import.meta.url)('axios');
export const rpcUrl = 'https://127.0.0.1/';

export async function openHost(publicKey) {
  if (!process.permission || process.permission.has('net')) throw new Error('Run with network permission denied.');
  const child = spawn(process.env.BAGLE_METERING_HOST, [], {
    stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true,
    env: { BAGLE_CHANNEL_WASM: process.env.BAGLE_CHANNEL_WASM, SystemRoot: process.env.SystemRoot },
  });
  const replies = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let pending = Promise.resolve();
  function call(request) {
    // State queries arrive in parallel. One command and reply at a time on the wire.
    pending = pending.then(async () => {
      child.stdin.write(`${JSON.stringify(request)}\n`);
      const line = await replies.next();
      if (line.done) throw new Error('Channel host stopped.');
      return JSON.parse(line.value);
    });
    return pending;
  }
  const prior = axios.defaults.adapter;
  function dispose() {
    axios.defaults.adapter = prior;
    child.stdin.end();
  }
  let pins;
  try {
    pins = await call({ op: 'open', key: publicKey });
    if (pins.balance !== '100') throw new Error('Channel funding mismatch.');
  } catch (error) {
    dispose();
    throw error;
  }
  pins = Object.freeze({ ...pins, commitmentKey: publicKey });
  const contract = Address.fromString(pins.channel).toScAddress();
  async function read(method, params) {
    if (method !== 'simulateTransaction') throw new Error('Only local channel reads are supported.');
    const tx = TransactionBuilder.fromXDR(params.transaction, Networks.TESTNET);
    if (tx.signatures.length || tx.operations.length !== 1) throw new Error('Expected one unsigned read.');
    const invoke = tx.operations[0].func.invokeContract();
    if (!invoke.contractAddress().toXDR().equals(contract.toXDR())) throw new Error('Wrong channel.');
    const name = invoke.functionName().toString();
    const args = invoke.args();
    let result;
    if (name === 'prepare_commitment' && args.length === 1) {
      const amount = scValToNative(args[0]);
      if (typeof amount !== 'bigint' || amount <= 0n || amount > 100n) throw new Error('Amount outside local grant.');
      const { bytes } = await call({ op: 'prepare', amount: String(amount) });
      result = xdr.ScVal.scvBytes(Buffer.from(bytes, 'hex')).toXDR('base64');
    }
    if (!result) throw new Error('Channel read refused.');
    return { results: [{ xdr: result }] };
  }
  axios.defaults.adapter = async config => {
    if (config.url !== rpcUrl || config.method !== 'post') throw new Error('External transport denied.');
    const { id, method, params } = JSON.parse(config.data);
    const result = await read(method, params);
    return { status: 200, headers: {}, config, data: { jsonrpc: '2.0', id, result } };
  };
  // testutils has no consensus LedgerCloseMeta. Read the actual Wasm and
  // instance directly instead of synthesizing a getLatestLedger response.
  async function checkState(total) {
    const { instance } = await call({ op: 'ledger' });
    const data = xdr.LedgerEntryData.fromXDR(instance, 'base64').contractData();
    const storage = data.val().instance().storage();
    const commitment = storage?.find(entry => scValToNative(entry.key())?.[0] === 'CommitmentKey');
    if (!data.contract().toXDR().equals(contract.toXDR()) || commitment?.val().bytes().toString('hex') !== publicKey ||
        storage.some(entry => scValToNative(entry.key())?.[0] === 'CloseEffectiveAtLedger')) {
      throw new Error('Channel closed, disputed or unavailable.');
    }
    async function getter(name) {
      const result = await call({ op: 'getter', name });
      return scValToNative(xdr.ScVal.fromXDR(result.xdr, 'base64'));
    }
    if (await getter('token') !== pins.currency || await getter('from') !== pins.funder || await getter('to') !== pins.recipient ||
        await getter('balance') < BigInt(total)) throw new Error('Unfunded or mismatched channel.');
  }
  return { pins, call, checkState, dispose };
}
