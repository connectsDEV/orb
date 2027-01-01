import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { fingerprint } from '../../service-evidence/reconcile.mjs';
import { inspectTrial } from './trial.mjs';
import { openTrialJournal, trialAuthority } from './trial-journal.mjs';

// Only runNativeTrial can issue a key. No caller-selected connector, command,
// environment, service, fixture parameters or process may supply native evidence.
const pending = new WeakMap();
export function takeNativeTrial(key) {
  const trial = pending.get(key);
  if (!pending.delete(key)) throw new Error('Missing CPU trial authority.');
  return trial;
}

// On Windows libuv will copy required parent variables into an otherwise
// empty child block. The dedicated preconfined parent must itself be empty.
export function requireCleanParent() {
  if (Object.keys(process.env).length !== 0) throw new Error('An empty CPU trial parent environment is required.');
}

function session({ review, reserve, signal, active }, journal) {
  const { compiledDirectory, trialDirectory, expiresAt, receiptSha256, approvalSha256 } = review;
  const executable = join(compiledDirectory, 'orbit_cpu_meter_worker.exe');
  let attempt;
  return {
    signal, expiresAt, active,
    start(scope, stepId) {
      requireCleanParent();
      attempt = reserve(journal, executable, scope, stepId);
      requireCleanParent();
      // Confinement is inherited from the supervisor BEFORE process creation.
      return spawn(executable, [], { cwd: trialDirectory, shell: false, env: {},
        stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    },
    check(...args) { attempt.check(...args); },
    evidence() { return { approvalSha256, receiptSha256, obligationSha256: attempt.obligationSha256, observedPhysicalPause: false }; },
  };
}

/** Trusted, preconfined operator host only. Never invoked by a CLI or by checkPackage. */
export async function runNativeTrial(input, capabilities) {
  const cleanup = [];
  try {
    const authority = trialAuthority(input, capabilities);
    const { review } = authority;
    if (process.platform !== 'win32' || process.arch !== 'x64' || process.env.NODE_V8_COVERAGE) {
      throw new Error('Unexpected CPU trial runtime.');
    }
    requireCleanParent();
    const journal = await openTrialJournal(review);
    cleanup.push(() => journal.close());
    authority.active();
    // The inert check entry awaits service.mjs, which shares the pipe reader.
    // Resolve that entry only in an independently authorized native run.
    const { inspectPackage } = await import('./index.mjs');
    const inventory = inspectPackage();
    const { receiptSha256 } = await inspectTrial(review.compiledDirectory, review.trialDirectory, review.promptSha256, inventory);
    if (receiptSha256 !== review.receiptSha256) throw new Error('Changed trial inputs.');
    authority.active();
    const { checkService } = await import('./service.mjs');
    const key = {};
    pending.set(key, session(authority, journal));
    const { local, cpuStaging } = inventory;
    const fixture = await checkService({ retainIn: review.journalDirectory, after: dispose => cleanup.push(dispose) },
      local, cpuStaging.manifest, key);
    const replaySha256 = fingerprint({ local, fixture });
    authority.active();
    journal.complete(replaySha256);
    return { status: 'native-worker-reported-synthetic-only', local, fixture, replaySha256 };
  } catch {
    // Never pass through paths, private supervisor data, diagnostics or abort reasons.
    throw new Error('CPU trial refused or outcome unknown. Preserve the original journal; do not retry.');
  } finally {
    let failed = false;
    for (const dispose of cleanup.reverse()) {
      try { await dispose(); } catch { failed = true; }
    }
    if (failed) throw new Error('CPU trial cleanup uncertain. Do not retry.');
  }
}
