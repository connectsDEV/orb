import { controlPort } from '../lease.mjs';

const neutralInput = Object.freeze({up: 0, down: 0, left: 0, right: 0});
const axes = Object.keys(neutralInput);

export function createZipperControl({clock, currentRun, canDrive, resetLocal}) {
  let lease;
  let leasedRun;
  let waitForReleaseOn;

  function open(run) {
    return run.mode === 'zen' && !run.paused && !run.photo && !run.cinematic &&
      !run.result && !run.lesson && !run.thumb && canDrive();
  }

  const port = controlPort({
    seatId: 'barrier-machine',
    clock,
    apply(input, run) {
      if (run === leasedRun && open(run)) return input;
    },
    neutral() {
      leasedRun.auto = true;
      if (!leasedRun.result) leasedRun.throttle = leasedRun.brake = 0;
      waitForReleaseOn = leasedRun;
      lease = leasedRun = undefined;
      resetLocal();
    },
  });

  function handBack() {
    if (!lease) return false;
    port.revoke(lease);
    return true;
  }

  function refresh() {
    if (!lease || port.expire()) return;
    if (leasedRun !== currentRun() || !open(leasedRun)) handBack();
  }

  function bind(grant) {
    refresh();
    const run = currentRun();
    if (!open(run) || (!lease && !run.auto) || !port.bind(grant)) return false;
    const {memberId, generation, epoch} = grant;
    lease = {memberId, generation, epoch};
    leasedRun = run;
    run.auto = false;
    resetLocal();
    return true;
  }

  function submit(ticket, input) {
    if (!input || typeof input !== 'object' || Array.isArray(input) ||
        Object.keys(input).length !== axes.length) return false;
    const sample = {};
    for (const axis of axes) {
      if (!Object.hasOwn(input, axis)) return false;
      const amount = input[axis];
      if (!Number.isFinite(amount) || amount < 0 || amount > 1) return false;
      sample[axis] = amount;
    }
    refresh();
    return lease !== undefined && port.submit(ticket, Object.freeze(sample));
  }

  function sample(native) {
    refresh();
    const run = currentRun();
    if (lease) return port.step(run) ?? neutralInput;
    if (!waitForReleaseOn) return native;
    if (run !== waitForReleaseOn) {
      waitForReleaseOn = undefined;
      return native;
    }
    if (axes.every(axis => native[axis] === 0)) waitForReleaseOn = undefined;
    return neutralInput;
  }

  return {
    host: Object.freeze({bind, revoke: port.revoke, submit}),
    handBack,
    refresh,
    sample,
  };
}
