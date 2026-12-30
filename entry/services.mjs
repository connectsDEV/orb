import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { assertQualifiedWasm, verifyCapacityCapture } from '../platform/market/index.mjs';
import { runQualifiedExercise } from '../platform/market/qualified.mjs';
import { openHost } from '../platform/market/qualified-run.mjs';
import { reconcile } from '../platform/service-evidence/reconcile.mjs';

const execute = promisify(execFile);
const root = fileURLToPath(new URL('..', import.meta.url));
const sdkExercise = fileURLToPath(new URL('../platform/metering/sdk/service.mjs', import.meta.url));
const readJson = async path => JSON.parse(await readFile(path, 'utf8'));

function input(name) {
  const path = process.env[name];
  assert(path && isAbsolute(path), `${name} must name an absolute trusted local build input.`);
  return path;
}

function processOptions(directory) {
  return { cwd: directory, windowsHide: true, timeout: 30_000, env: { ...process.env,
    NODE_OPTIONS: '', TEMP: directory, TMP: directory, TMPDIR: directory, CARGO_NET_OFFLINE: 'true' } };
}

async function streamingMpp(directory, meteringHost, channelWasm) {
  const output = join(directory, 'mpp');
  await mkdir(output);
  const options = processOptions(directory);
  const { stdout } = await execute(process.execPath, ['--test-reporter=tap', '--permission', '--allow-child-process', `--allow-fs-read=${root}`,
    `--allow-fs-read=${directory}`, `--allow-fs-write=${directory}`, sdkExercise, '--isolated-100', output], {
    ...options, env: { ...options.env, BAGLE_METERING_HOST: meteringHost, BAGLE_CHANNEL_WASM: channelWasm },
  });
  const pins = new Map();
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.startsWith('# {"name":')) continue;
    const { name, observationsSha256 } = JSON.parse(line.slice(2));
    assert(!pins.has(name), 'Duplicate metering diagnostic');
    pins.set(name, observationsSha256);
  }
  async function readPhase(name) {
    const report = await readJson(join(output, `${name}.report.json`));
    const observations = await readJson(join(output, `${name}.observations.json`));
    assert.match(pins.get(name) ?? '', /^[a-f0-9]{64}$/, `Missing diagnostic for ${name}`);
    return reconcile(report, observations, pins.get(name));
  }
  const [held, pending, measured, closed] = await Promise.all(['held', 'pending', 'measured', 'closed'].map(readPhase));
  assert.equal(measured.charges.heldStroops, '7');
  const { charges, game, attempts } = closed;
  const [accepted, rejected, late] = attempts;
  const amounts = accepted.increments.map(row => row.cumulativeStroops);
  assert.deepEqual(amounts, ['20', '35']);
  assert.equal(closed.mode, 'local-sdk-wasm');
  assert.equal(held.charges.heldStroops, '20');
  assert.equal(pending.game.unknown, 1);
  assert.equal(game.accepted, 1);
  assert.equal(rejected.effect.status, 'rejected');
  assert.equal(late.effect.disposition, 'late');
  assert.equal(charges.heldStroops, '0');
  assert.deepEqual([charges.paidStroops, charges.returnedStroops], ['41', '59']);
  return { title: 'Streaming incremental MPP',
    outcome: `The first two deltas authorized cumulative ${amounts.join(' then ')} simulated stroops. The interrupted authorization held ${held.charges.heldStroops}; room readback confirmed ${game.accepted} metered effect. The local Wasm closed at ${charges.paidStroops} paid and ${charges.returnedStroops} returned, with ${charges.feeStroops} fees.`,
    refusal: `The stale room result was ${rejected.effect.disposition}; the post-Stop response was ${late.effect.disposition} and not submitted. The SDK also refused earlier credentials on continuation and at close.`,
    limitation: 'Disposable local vouchers, synthetic token deltas, a testutils ledger and an in-process RPC shim. No provider, actual USD invoice, live rail or spend was verified.' };
}

async function marketCase(executable, name, options) {
  const { stdout } = await execute(executable, [name, '--exact', '--format', 'pretty', '--color', 'never'], options);
  assert(stdout.split(/\r?\n/).includes(`test ${name} ... ok`), `Market host did not run ${name}.`);
}

async function guardedMarkets(directory, marketWasm, acceptanceHost, qualifiedHost, wasm) {
  const capture = join(directory, 'compute.json');
  const options = processOptions(directory);
  options.env.BAGLE_MARKET_TEST_WASM = marketWasm;
  delete options.env.BAGLE_MARKET_CAPTURE;
  await marketCase(acceptanceHost, 'independent_bids_compete_for_last_inventory_and_reconcile_without_prices', {
    ...options, env: { ...options.env, BAGLE_MARKET_CAPTURE: capture },
  });
  const compute = verifyCapacityCapture(await readJson(capture), { wasm });
  await marketCase(acceptanceHost, 'pricing_and_comparison_fail_closed_in_native_or_wasm', options);
  await marketCase(acceptanceHost, 'service_evidence_is_independent_exact_and_single_use_in_recovery', options);
  const { evidence, summary: slots } = await runQualifiedExercise({ wasm, openHost: () =>
    openHost(marketWasm, qualifiedHost, ['qualified_market_operator', '--exact', '--ignored', '--nocapture']) });
  const oracleDenials = evidence.denials.filter(row => row.denial === 'Oracle').length;
  const duplicate = evidence.delivered.book.steps.at(-1).reply.denial;
  assert(duplicate, 'Qualified market did not refuse duplicate settlement.');
  return { title: 'Guarded compute and qualified-agent markets',
    outcome: `Compute measured ${compute.measured} units: ${compute.creatorCost} charged and ${compute.supplierEarnings} earned, versus ${compute.directCost} for matched direct service; ${compute.released} units released and ${compute.unfilled} order unfilled. Qualified play completed ${slots.availability.completed}/${slots.availability.committed} commitments: ${slots.creatorCost} charged and earned versus ${slots.directCost} direct; ${slots.returnedAfterMiss} returned after the miss, ${slots.returnedAfterWithdrawal} after withdrawal and ${slots.frozenForDispute} held for dispute.`,
    refusal: `Compute rejected incomplete or stale prices, nonmatching service evidence and duplicate confirmation. Qualified Wasm rejected ${oracleDenials} unsafe price inputs and refused duplicate settlement (${duplicate}); a withdrawn permit produced no paid leg.`,
    limitation: 'Fictional Soroban Wasm host, nonredeemable units and bundled fixture policies. The matched direct quote is counterfactual. No real provider, human qualification, external prices, demand, commercial rights or settlement was verified.' };
}

export async function run() {
  const meteringHost = input('BAGLE_METERING_HOST');
  const channelWasm = input('BAGLE_CHANNEL_WASM');
  const marketWasm = input('BAGLE_MARKET_TEST_WASM');
  const acceptanceHost = input('BAGLE_MARKET_ACCEPTANCE_HOST');
  const qualifiedHost = input('BAGLE_QUALIFIED_MARKET_HOST');
  const wasm = await readFile(marketWasm);
  assertQualifiedWasm(wasm);
  const directory = await mkdtemp(join(tmpdir(), 'bagle-entry-services-'));
  try {
    return [await streamingMpp(directory, meteringHost, channelWasm),
      await guardedMarkets(directory, marketWasm, acceptanceHost, qualifiedHost, wasm)];
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
