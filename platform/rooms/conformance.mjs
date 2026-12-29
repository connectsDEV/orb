import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { platform, release } from 'node:os';
import { createInterface } from 'node:readline/promises';
import { serveBeaconBrowser } from '../room/beacon/browser-host.mjs';
import { replayBeacon } from '../room/beacon/replay.mjs';
import { compareBrowserReports } from './report.mjs';
import { fixtureControl, localOrigin } from './local-control.mjs';
import { exerciseAlarms, exerciseHibernation } from './physical.mjs';

const pin = JSON.parse(await readFile(new URL('../../docs/beacon-v2.json', import.meta.url), 'utf8'));
const [target, origin, reportPath] = process.argv.slice(2);
const bundle = process.env.BAGLE_ROOMS_CLIENT_BUNDLE || new URL('./dist/client.mjs', import.meta.url);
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
  compareBrowserReports(pin, node, workers);
  console.log('Same ordered Beacon outcomes, private deliveries, and browser snapshots');
} else if (target === 'node' && origin && !reportPath) {
  await serveBeaconBrowser(pin, { reportPath: origin, clientModule: bundle, browserPeers: peers });
} else if (origin && (['wall', 'restart'].includes(target) ? !reportPath : ['cf', 'wrangler', 'workerd'].includes(target) && reportPath)) {
  if (platform() === 'win32' && Number(release().split('.').at(-1)) < 22000) {
    if (process.env.BAGLE_EXPERIMENTAL_WINDOWS_10 !== '1') throw new Error('Windows 10 requires an explicit experimental trial');
    console.warn(`Experimental Windows ${release()} result only; not a supported-host verdict.`);
  }
  const control = fixtureControl(localOrigin(origin), process.env.BAGLE_FIXTURE_TOKEN);
  if (target === 'wall') {
    console.log(JSON.stringify(await exerciseAlarms(control)));
  } else if (target === 'restart') {
    const result = await exerciseHibernation(control, async () => {
      const input = createInterface({ input: process.stdin, output: process.stdout });
      try {
        const answer = await input.question('Restart the standalone process with the same private store, then type ready: ');
        assert.equal(answer, 'ready');
      } finally { input.close(); }
    });
    console.log(JSON.stringify(result));
  } else {
    await exerciseHibernation(control);
    console.log('First physical WebSocket, hibernation, overload and drain recovery matched; start the browser transcript.');
    await serveBeaconBrowser(pin, { reportPath, workersOrigin: origin, clientModule: bundle, browserPeers: peers,
      replay: (value, options) => replayBeacon(value, { ...options, openLocal: openWorkers(control) }) });
  }
} else {
  throw new Error('Usage: conformance.mjs node report.json | cf|wrangler|workerd http://127.0.0.1:PORT report.json | wall|restart http://127.0.0.1:PORT | compare node.json workers.json');
}
