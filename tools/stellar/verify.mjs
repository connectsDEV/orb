import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { checkAccounting } from './accounting.mjs';
import { verifyLedger } from './xdr.mjs';
import { corroborate, rpcClient } from './rpc.mjs';
import { replayCampaign } from './replay.mjs';

function parseBundle(bytes) {
  // Validate the very same bytes once with the public codec. Parsing just the JSON here
  // would erase duplicate fields and lose the redaction, provenance and join checks.
  const exe = resolve(import.meta.dirname, '../../artifacts/native/bagle.exe');
  const format = spawnSync(exe, ['inspect', '-'], {input:bytes, timeout:15000, windowsHide:true});
  if (format.error || format.signal) throw new Error('Native reader unavailable. Run publish.cmd from the repository root.');
  if (format.status !== 0) throw new Error('Invalid evidence schema, private field or broken record join.');
  return JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(bytes));
}

function usd(cost) {
  if (cost === null) return 'unknown';
  const places = cost.decimalPlaces;
  const digits = cost.units.padStart(places + 1, '0');
  return places ? `${digits.slice(0,-places)}.${digits.slice(-places)}` : digits;
}

// Use only fixed diagnostics on the CLI: the bundle can contain rejected private data.
class CheckFailure extends Error {}

export function verifyCapture(bytes, expected) {
  const digest = createHash('sha256').update(bytes).digest('hex');
  if (expected && expected !== digest) throw new CheckFailure('Evidence digest does not match the supplied pin.');
  let failure = 'Invalid evidence format. Run bagle inspect against the input and check the native build.';
  try {
    const run = parseBundle(bytes);
    failure = 'Invalid usage, authorization, payout or refund evidence.';
    const balance = checkAccounting(run);
    failure = 'Stellar XDR or contract evidence conflicts with the declared run.';
    const { transfers } = verifyLedger(run);
    failure = 'Campaign accounting could not reconcile the decoded transfers.';
    replayCampaign(run, transfers, balance);
    return { run, balance, digest };
  } catch (cause) {
    throw new CheckFailure(failure, { cause });
  }
}

async function main([file, ...options]) {
  let endpoint, expected;
  const usage = 'Usage: node tools/stellar/verify.mjs <bundle.json|-> [--sha256 <trusted-digest>] [--rpc <https-url>]';
  if (!file || options.length % 2 || options.includes('')) {
    console.error(usage);
    return 2;
  }
  for (let i = 0; i < options.length; i += 2) {
    if (options[i] === '--rpc' && !endpoint) endpoint = options[i + 1];
    else if (options[i] === '--sha256' && !expected) expected = options[i + 1];
    else {
      console.error(usage);
      return 2;
    }
  }
  let failure = 'Cannot read the evidence file.';
  try {
    const { run, balance, digest } = verifyCapture(readFileSync(file === '-' ? 0 : file), expected);
    let fresh = 'not queried';
    if (endpoint) {
      if (run.manifest.mode === 'synthetic') {
        failure = 'Cannot corroborate synthetic evidence by RPC.';
        throw new Error(failure);
      }
      failure = 'RPC conflict or invalid judge-supplied endpoint.';
      fresh = await corroborate(run, rpcClient(endpoint));
    }
    console.log(`Capture: ${run.manifest.mode}. Offline consistency checks passed. SHA-256 ${digest}${expected ? ' (matched pin)' : ' (unpinned)'}`);
    console.log(`Testnet XLM in stroops: allocation ${balance.allocation}, tariff and payout ${balance.authorized}, refund ${balance.refund}, network fees ${balance.fees} (separate).`);
    console.log(`Provider cost reports in USD, per attempt: ${balance.providerCosts.map(usd).join(', ')}. Not verified invoices.`);
    console.log(`Operator assertions: deposit eligibility, campaign assignments and ${run.operator.actions.length} confirmed action link(s). Gateway token counts are reported, not attested. No gameplay or fairness proof.`);
    const receipts = new Map(run.operator.receipts.map(receipt => [receipt.receiptId, receipt]));
    const usage = new Map(run.gateway.measurements.map(({attemptId, totals}) => [attemptId, totals]));
    for (const {receiptId} of run.operator.actions) {
      const {attemptId, chargeStroops} = receipts.get(receiptId);
      const {promptTokens, outputTokens} = usage.get(attemptId);
      console.log(`Action link (operator assertion), receipt ${receiptId.slice(0, 12)}: ${promptTokens} prompt and ${outputTokens} output tokens (gateway report); tariff charge ${chargeStroops} stroops.`);
    }
    console.log(`Fresh transaction and event corroboration: ${fresh}. Offline replay alone does not establish ledger inclusion.`);
    return 0;
  } catch (error) {
    console.error(error instanceof CheckFailure ? error.message : failure);
    return 1;
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
