import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { platform, release } from 'node:os';
import { serveBeaconBrowser } from '../room/beacon/browser-host.mjs';
import { replayBeacon } from '../room/beacon/replay.mjs';
import { compareBeacon } from '../room/beacon/compare.mjs';
import { fixtureControl, localOrigin } from './local-control.mjs';
import { exerciseAlarms, exerciseHibernation } from './physical.mjs';

const pin = JSON.parse(await readFile(new URL('../../docs/beacon-v2.json', import.meta.url), 'utf8'));
const [target, origin, reportPath] = process.argv.slice(2);
const bundle = new URL('./dist/client.mjs', import.meta.url);
const peers = [...new Set([pin.initial.L.split(':')[0], pin.initial.R.split(':')[0], ...pin.watchers])];
const readReport = async path => JSON.parse(await readFile(path, 'utf8'));

function openWorkers(control) {
  return async ({ clock }) => {
    let scope;
    const tokens = new Map();
    const fixture = (op, args) => control.fixture(scope, op, args);
    return {
      operator: { request: (op, data, target) => control.command(target, op, data) },
      async create() { const created = await control.create(); scope = created.scope; return created; },
      async admit(target, principal, expiresAtMs) {
        tokens.set(principal, await fixture('grant', { principal }));
        return control.admit(target, principal, expiresAtMs);
      },
      label: (memberId, label) => fixture('label', { memberId, label }),
      async advance() { await fixture('advance', { time: clock() }); },
      connect(principal, onEvent, factory) {
        assert(factory, 'Every pinned peer must use the browser application');
        let peer;
        const client = () => peer ??= factory({ url: control.url(scope), token: tokens.get(principal), onEvent });
        return {
          get cursor() { return peer?.cursor; },
          request: (...args) => client().request(...args),
          poll: () => client().poll(),
          disconnect: () => client().disconnect(),
          waitForDrop: () => client().waitForDrop(),
        };
      },
      checkpoint: () => fixture('checkpoint'),
      commit: (_, submissionId) => fixture('commit', { submissionId }),
      acknowledge: (_, submissionId) => fixture('acknowledge', { submissionId }),
      effects: () => fixture('effects'),
      async restart() {
        const before = await fixture('probe');
        await assert.rejects(() => fixture('restart', { time: clock() }));
        const after = await fixture('probe');
        assert.notEqual(after.startup, before.startup, 'Actor did not restore in a fresh instance');
      },
      async stop() { if (scope) await control.command(scope, 'close', {}); },
    };
  };
}

if (target === 'compare' && origin && reportPath) {
  const [node, workers] = await Promise.all([readReport(origin), readReport(reportPath)]);
  for (const report of [node, workers]) {
    compareBeacon(pin, report);
    for (const counts of Object.values(report.browserCases)) assert(counts.snapshots > 0);
  }
  for (const key of ['steps', 'effects', 'variants']) assert.deepEqual(workers[key], node[key]);
  console.log('Same ordered Beacon outcomes, private deliveries, and browser snapshots');
} else if (target === 'node' && origin && !reportPath) {
  await serveBeaconBrowser(pin, { reportPath: origin, clientModule: bundle,
    replay: (value, options) => replayBeacon(value, { ...options, browserPeers: peers }) });
} else if (['cf', 'wrangler', 'wall'].includes(target) && origin && (target === 'wall' || reportPath)) {
  if (platform() === 'win32' && Number(release().split('.').at(-1)) < 22000) throw new Error('Workers comparison requires a supported host, not Windows 10');
  const control = fixtureControl(localOrigin(origin), process.env.BAGLE_FIXTURE_TOKEN);
  if (target === 'wall') {
    console.log(JSON.stringify(await exerciseAlarms(control)));
  } else {
    await exerciseHibernation(control);
    console.log('First physical WebSocket, hibernation, overload and drain recovery matched; start the browser transcript.');
    await serveBeaconBrowser(pin, { reportPath, workersOrigin: origin, clientModule: bundle,
      replay: (value, options) => replayBeacon(value, { ...options, openLocal: openWorkers(control), browserPeers: peers }) });
  }
} else {
  throw new Error('Usage: conformance.mjs node report.json | cf|wrangler http://127.0.0.1:PORT report.json | wall http://127.0.0.1:PORT | compare node.json workers.json');
}
