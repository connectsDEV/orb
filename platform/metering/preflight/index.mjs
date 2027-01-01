import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { compiledReceipt, nativeSources } from './compiled.mjs';
import { profile, scopeFields } from './worker-wire.mjs';
import { compareInputs, cpuPlanSha256, reviewedCpuPlan, reviewedJson } from './staging.mjs';

const root = new URL('../../../', import.meta.url);
const revision = '4c11c4f55c1a8c6fa6c56b437c2a1eee433fafac';
const entry = 'platform/metering/preflight/index.mjs';
const parameterFile = 'platform/metering/preflight/plan.json';
const cpuFile = 'platform/metering/preflight/cpu.json';
const adapterFiles = ['platform/metering/preflight/worker-protocol.mjs', 'platform/metering/preflight/worker-wire.mjs',
  'platform/metering/preflight/native-trial.mjs', 'platform/metering/preflight/trial-journal.mjs'];
const executableFiles = [entry, 'platform/metering/preflight/routes.mjs', 'platform/metering/preflight/service.mjs',
  'platform/metering/preflight/payer.mjs', 'platform/metering/preflight/payer-fixture.mjs',
  'platform/metering/preflight/replay.mjs', 'platform/metering/preflight/route-cut.mjs',
  ...adapterFiles, 'platform/metering/preflight/worker-child.mjs', 'platform/metering/preflight/compiled.mjs',
  'platform/local-artifacts.mjs', 'platform/metering/preflight/staging.mjs', 'platform/metering/preflight/model.mjs',
  'platform/metering/preflight/trial.mjs',
  'platform/offline-dispatch.mjs', 'platform/routes/audit.mjs', 'platform/routes/dispatch.mjs', 'platform/routes/index.mjs',
  'platform/routes/rpc-audit.mjs', 'platform/routes/rpc-fixture.mjs', 'platform/metering/preflight/funding.mjs',
  'platform/metering/core.mjs', 'platform/metering/index.mjs', 'platform/metering/pricing.mjs', 'platform/metering/registry.mjs',
  'platform/service-evidence/exercise.mjs', 'platform/service-evidence/index.mjs', 'platform/service-evidence/projection.mjs',
  'platform/service-evidence/reconcile.mjs', 'platform/sponsor/accounting.mjs', 'platform/sponsor/reconcile.mjs',
  'platform/room/package.json', 'platform/room/client.mjs', 'platform/room/definition.mjs', 'platform/room/journal.mjs',
  'platform/room/node.mjs', 'platform/room/protocol.mjs', 'platform/room/room.mjs', 'platform/room/snapshot.mjs', 'platform/room/store.mjs',
  'platform/room/beacon/definition.mjs', 'platform/room/beacon/game.mjs', 'platform/room/beacon/game-journal.mjs',
  'platform/room/beacon/game-store.mjs', 'platform/room/beacon/index.mjs',
  'tools/stellar/fixtures/build-synthetic.mjs', 'tools/stellar/fixtures/capture-rpc.mjs', 'tools/stellar/package.json',
  'tools/stellar/routes-v2-fixture.mjs', 'tools/stellar/routes-v2.mjs', 'tools/stellar/xdr.mjs'];
const relatedLocks = ['tools/stellar/package-lock.json', 'platform/metering/sdk/package-lock.json', 'contracts/metering-host/Cargo.lock'];
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const file = path => readFileSync(new URL(path, root));
const hashes = paths => Object.fromEntries(paths.map(path => [path, sha256(file(path))]));

export function reviewedPlan(bytes) {
  return reviewedJson(bytes, '7cba30f6661331b943e3832b3c72356a9d9fe3f81e2b9b5cb2164ca5ed4bd134');
}

/** Inventory the current local bytes. Neither hashes nor fixture results confer authority. */
export function inspectPackage() {
  const parameters = file(parameterFile);
  const cpu = file(cpuFile);
  const sources = hashes(executableFiles);
  const dependencyLocks = hashes(relatedLocks);
  const configuration = hashes(['platform/room/package.json', 'tools/stellar/package.json', 'evidence/synthetic.json']);
  const executableHash = sha256(JSON.stringify({ sources, routedDependencyLock: dependencyLocks[relatedLocks[0]], configuration }));
  const adapter = { profile, scopeFields, cpuPlanSha256, fixturePlanSha256: sha256(parameters), compiledReceipt,
    nativeSources: hashes(nativeSources.map(name => `platform/metering/native/${name}`)),
    hostSources: Object.fromEntries(adapterFiles.map(path => [path, sources[path]])), executableHash, nodeVersion: process.version };
  return {
    schema: 'bagle/sponsored-run-preflight/v1', status: 'live-blocked',
    cpuStaging: { manifest: reviewedCpuPlan(cpu), fileSha256: sha256(cpu), mayAcquire: false, mayRun: false },
    nativeAdapter: { ...adapter, scopeSha256: sha256(JSON.stringify(adapter)), status: 'native-trial-requires-separate-approval',
      mayRun: false, mayDispatch: false },
    local: { source: 'synthetic-offline', revision, revisionKind: 'preparation-base-not-candidate', executableHash, sources,
      executable: { entry, sha256: sources[entry], nodeVersion: process.version }, dependencyLocks, configuration,
      parameters: reviewedPlan(parameters), parameterHash: sha256(parameters),
      endpoints: [], protocol: 'unsigned RPC/XDR fixture, durable route funding, synthetic-not-mpp Room metering and inherited worker pipe' },
    exposure: { externalAssets: '0', fees: '0', usd: '0' },
    live: { ready: false, mayDispatch: false, supportedEndpoints: [], blockers: [
      { id: 'candidate', missing: 'Reviewed integrated live source revision, dependency closure, executable, configuration and immutable parameter hashes; existing offline binaries and locks are not a candidate.' },
      { id: 'routed-channel', missing: 'Integrated supported Stellar Testnet RPC/network reset anchor, W receiver/asset and route bindings, actual deposit/release/channel funding, close and independent return verification; existing route reader requires pre-pinned synthetic captures.' },
      { id: 'provider', missing: 'Supported provider/API endpoint, exact served model and trustworthy incremental usage with bounded continuation within the same generation; final request totals are not a substitute.' },
      { id: 'payer-statement', missing: 'Provider itemized billing contract and authorized restricted payer statement or settled usage records; attempt and currency attribution, disjoint quantities, rates, provenance and unpriced line handling.' },
      { id: 'limits-and-roles', missing: 'Named operator, distinct owners/creator, sponsors, participant, provider payer, signer, fee payer and independent auditor; accounts, recipients, asset, deposit and tariff terms, per-action and aggregate asset/fee/USD limits, single-run count and expiry.' },
      { id: 'execution-fence', missing: 'Reviewed durable shared live reservation and recovery across adapters, dispatch-time exact scope/expiry/Stop revalidation, no blind retry on unknown, close/refund and teardown plan.' },
      { id: 'consent-and-authority', missing: 'Exact human opt-in and opt-out for each service; fresh separate provider-cost and testnet decisions on the same reviewed candidate; final-phase testnet gate. No Ship/contest reuse.' },
      { id: 'review-and-disclosure', missing: 'Independent standards and spec review of the live candidate and exact dated #124 owner decision; reviewed rights, privacy, eligibility, compliance, terms, data retention and disclosure.' },
      { id: 'live-evidence-reader', missing: 'Supported integrated operator/evidence interface for live provider, ledger, close and independently corroborated payer and game receipts. Live verdict belongs to #125 after authorization and is not a prerequisite receipt for #124.' },
    ] },
  };
}

/** Disposable local fixture only. No caller input is interpreted as an approval. */
export async function checkPackage() {
  const inventory = inspectPackage();
  const { checkService } = await import('./service.mjs');
  const cleanup = [];
  try {
    const fixture = await checkService({ after: dispose => cleanup.push(dispose) }, inventory.local, inventory.cpuStaging.manifest);
    const replaySha256 = sha256(JSON.stringify({ local: inventory.local, fixture }));
    return { ...inventory, status: 'offline-fixture-checked-live-blocked', fixture, replaySha256 };
  } finally {
    await Promise.all(cleanup.map(async dispose => dispose()));
  }
}

if (import.meta.main) {
  const [command = 'inspect', ...extra] = process.argv.slice(2);
  if (command === 'check-inputs' && extra.length === 1) {
    try {
      const inventory = inspectPackage();
      const { manifest, fileSha256 } = inventory.cpuStaging;
      const result = await compareInputs(extra[0], manifest);
      console.log(JSON.stringify({ ...result, manifestSha256: fileSha256, status: 'inputs-and-local-source-matched',
        mayAcquire: false, mayBuild: false, mayRun: false, mayDispatch: false }));
    } catch {
      // Filesystem errors may contain local paths or unreviewed file names.
      console.error('CPU staging refused. Check the local directory, exact inventory, file sizes and SHA-256 pins.');
      process.exitCode = 1;
    }
  } else if (command === 'check-model' && extra.length === 1) {
    try {
      const { inspectModel } = await import('./model.mjs');
      const { manifest, fileSha256 } = inspectPackage().cpuStaging;
      const model = manifest.inputs.find(input => input.file.endsWith('.gguf'));
      const metadata = await inspectModel(extra[0], model);
      console.log(JSON.stringify({ status: 'model-metadata-checked', manifestSha256: fileSha256,
        modelSha256: model.sha256, bytes: model.bytes, metadata, tenInputIds: 'not-established',
        mayAcquire: false, mayRun: false, mayDispatch: false }));
    } catch {
      console.error('Model inspection refused. Check the local model name, length, SHA-256 and GGUF metadata.');
      process.exitCode = 1;
    }
  } else if (command === 'check-trial' && extra.length === 3) {
    try {
      const { inspectTrial } = await import('./trial.mjs');
      console.log(JSON.stringify(await inspectTrial(...extra, inspectPackage()), null, 2));
    } catch {
      console.error('Trial inputs refused. Check the compiled receipt, model, prompt commitment and directory contents.');
      process.exitCode = 1;
    }
  } else if (command === 'check-compiled' && extra.length === 1) {
    try {
      const { inspectCompiled } = await import('./compiled.mjs');
      console.log(JSON.stringify(await inspectCompiled(extra[0], inspectPackage().nativeAdapter), null, 2));
    } catch {
      console.error('Compiled receipt refused. Check the local directory, exact inventory, file sizes, source and SHA-256 pins.');
      process.exitCode = 1;
    }
  } else if (extra.length || !['inspect', 'check'].includes(command)) {
    console.error('Usage: node platform/metering/preflight/index.mjs [inspect|check|check-inputs <trusted-directory>|check-model <trusted-directory>|check-compiled <trusted-directory>|check-trial <compiled-directory> <trial-directory> <prompt-sha256>]');
    process.exitCode = 2;
  } else {
    try {
      console.log(JSON.stringify(command === 'inspect' ? inspectPackage() : await checkPackage(), null, 2));
    } catch (error) {
      console.error(error.code === 'ERR_MODULE_NOT_FOUND' && error.message.includes('@stellar/stellar-sdk')
        ? 'Offline fixture check blocked: provide the separately reviewed tools/stellar locked SDK closure (17.4.0). No acquisition attempted.'
        : `Preflight failed: ${error.message}`);
      process.exitCode = 1;
    }
  }
}
