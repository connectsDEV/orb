import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createRoomClient } from '@bagle/room';
import { createRoomHost, listenLoopback } from '@bagle/room/node';
import * as beacon from '@bagle/room/beacon';
import { openBeaconLobby } from '../lobby/demo.mjs';

const file = path => readFile(new URL(path, import.meta.url), 'utf8');
const html = body => ({ type: 'text/html', body });
function bundle(entry) {
  const executable = join(import.meta.dirname, 'node_modules/@esbuild/win32-x64/esbuild.exe');
  const body = execFileSync(executable, [entry, '--bundle', '--platform=browser', '--format=esm',
    '--main-fields=module,browser,main', '--minify', '--legal-comments=inline'],
  { cwd: import.meta.dirname, maxBuffer: 8 * 1024 * 1024 });
  return { type: 'text/javascript', body };
}

async function commonAssets() {
  return new Map([
    ['/style.css', { type: 'text/css', body: await file(import.meta.resolve('@bagle/lobby/style.css')) + await file('style.css') }],
    ['/phaser.html', { ...html(await file('phaser.html')), embedded: true }],
    ['/scene.mjs', bundle('scene.mjs')],
  ]);
}

async function openLive(assets) {
  assets.set('/', html(await file('index.html')));
  assets.set('/live.mjs', bundle('live.mjs'));
  return openBeaconLobby({ createRoomClient, createRoomHost, listenLoopback, ...beacon }, {
    assets, privateEvent: 'intentRecorded',
  });
}

export async function openRendererLobby() {
  return openLive(await commonAssets());
}

if (import.meta.main) {
  const [{ deepEqual }, { serveBeaconBrowser }, { replayBeacon }] = await Promise.all([
    import('node:assert/strict'), import('../room/beacon/browser-host.mjs'), import('../room/beacon/replay.mjs'),
  ]);
  const assets = await commonAssets();
  const script = bundle('transcript.mjs');
  const page = await file('transcript.html');
  const pin = JSON.parse(await file('../../docs/beacon-v2.json'));
  const lobby = await openLive(new Map(assets));
  async function stop() {
    await lobby.close();
    process.exit(0);
  }
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  console.log(`Live lobby: ${lobby.url}/`);
  try {
    for (const name of ['JavaScript', 'Phaser', 'Three.js', 'React']) {
      const test = new Map(assets);
      test.set('/', html(page.replace('RENDERER', name)));
      test.set('/transcript.mjs', script);
      console.log(`Replacement seat: ${name}`);
      await serveBeaconBrowser(pin, {
        browserPeers: ['Ada', 'Bo', 'Cy', 'Dee'], assets: test,
        async replay(fixture, options) {
          const report = await replayBeacon(fixture, options);
          deepEqual(report.deliveries.main, {
            Ada: { rpc: 1, outcomes: 1 }, Bo: { rpc: 1, outcomes: 1 },
            Cy: { rpc: 4, outcomes: 4 }, Dee: { rpc: 0, outcomes: 0 },
          });
          console.log(name, 'main deliveries:', report.deliveries.main);
          return report;
        },
      });
    }
  } catch (error) {
    await lobby.close();
    throw error;
  }
}
