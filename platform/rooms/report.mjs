import assert from 'node:assert/strict';
import { compareBeacon } from '../room/beacon/compare.mjs';

const counts = n => ({ rpc: n, outcomes: n });
// The main trace has one confirmation each for Ada and Bo and four for Cy;
// the reverse case confirms the same two opening moves with no spectator deliveries.
const deliveries = {
  main: { Ada: counts(1), Bo: counts(1), Cy: counts(4), Dee: counts(0) },
  reverse: { Ada: counts(1), Bo: counts(1), Cy: counts(0), Dee: counts(0) },
};

export function compareBrowserReports(pin, node, workers) {
  const cases = ['main', ...pin.variants.map(variant => variant.case === 'timeout'
    ? `timeout (${variant.firstPush ?? 'no push'})` : variant.case)].sort();
  for (const [target, report] of [['Node', node], ['Workers', workers]]) {
    compareBeacon(pin, report);
    assert.deepEqual(report.deliveries, deliveries, `${target} did not deliver the pinned confirmations to the exact recipients`);
    assert.deepEqual(Object.keys(report.browserCases ?? {}).sort(), cases, `${target} browser coverage is incomplete`);
    for (const name of cases) {
      const { snapshots, pushes } = report.browserCases[name];
      assert(Number.isSafeInteger(snapshots) && snapshots > 0 && Number.isSafeInteger(pushes) && pushes >= 0,
        `${target} is missing browser rendering evidence for ${name}`);
    }
  }
}

export function compareAlarmSample(samples, created) {
  assert.equal(samples.length, 1, 'Expected one alarm-driven turn without client traffic');
  const { time, board: { turn, resolvedTurn, position, winner } } = samples[0];
  assert.deepEqual({ turn, resolvedTurn, position, winner }, { turn: 2, resolvedTurn: 1, position: 4, winner: null },
    'The alarm did not resolve the first turn with two missing intents');
  const lagMs = time - created.serverTimeMs - 3000;
  assert(Number.isSafeInteger(lagMs) && lagMs >= -100, 'Alarm ran before its game deadline');
  return { alarms: samples.length, lagMs };
}
