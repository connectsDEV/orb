import { readFile } from 'node:fs/promises';
import { BROWSER_PLAYER_PATH } from '../browser-player.mjs';
import { requireThat } from '../wire.mjs';
import { openSidecarBeacon } from './replay-sidecar.mjs';

async function peerAssets() {
  const sources = {
    '/browser': ['browser.html', 'text/html'],
    '/peer.css': ['peer.css', 'text/css'],
    '/browser.mjs': ['browser.mjs', 'text/javascript'],
    '/participant.mjs': ['participant.mjs', 'text/javascript'],
    '/peer.mjs': ['peer.mjs', 'text/javascript'],
    '/room/client.mjs': ['../../room/client.mjs', 'text/javascript'],
    '/room/protocol.mjs': ['../../room/protocol.mjs', 'text/javascript'],
  };
  const assets = {};
  for (const [path, [file, type]] of Object.entries(sources)) {
    assets[path] = { contentType: `${type}; charset=utf-8`, body: await readFile(new URL(file, import.meta.url)) };
  }
  return assets;
}

/** Trusted harness only. No participant route advances the clock or offers authority. */
export async function openPairedRoom({ directory, transport, gameFactory, desktop = false, webAssets = {} }) {
  const members = new Map();
  const invitations = new Map();
  const assets = await peerAssets();
  for (const [path, asset] of Object.entries(webAssets)) {
    requireThat(/^\/index\.(?:html|js|wasm|pck|audio\.worklet\.js|audio\.position\.worklet\.js|icon\.png|png)$/.test(path));
    assets[path] = asset;
  }
  const startMs = 1_700_000_000_000;
  let elapsed = 0;
  const clock = () => startMs + elapsed;
  const local = await openSidecarBeacon({ directory, startMs, clock, idleMs: 51_000 }, gameFactory, {
    ...transport,
    pairedPlayer: { assets, desktop, joined(name, memberId) { members.set(name, memberId); } },
  });
  try {
    const { scope } = await local.create();
    return Object.freeze({
      async invite(name, target = 'browser') {
        requireThat(['Ada', 'Bo', 'Cy', 'Dee'].includes(name) && elapsed < 45_000);
        invitations.get(name)?.();
        const { handle, release, origin, socketUrl } = local.pair(name, target);
        invitations.set(name, release);
        const admission = members.has(name) ? null : await local.admit(scope, name, startMs + 45_000);
        if (target === 'browser') {
          requireThat(new URL(socketUrl).pathname === BROWSER_PLAYER_PATH);
          return { page: `${origin}/browser`, invitation: JSON.stringify({ handle, scope, admission, memberId: members.get(name) }) };
        }
        // Transfer only to the authorized UI controller over a private channel.
        return { endpoint: socketUrl, handle, scope, admission };
      },
      async offer(name, seatId) {
        requireThat(members.has(name) && ['L', 'R'].includes(seatId));
        await local.operator.request('offer', { memberId: members.get(name), seatId, expiresAtMs: clock() + 2500 }, scope);
      },
      async advanceTo(at) {
        requireThat(Number.isSafeInteger(at) && at >= elapsed && at <= 45_000);
        elapsed = at;
        await local.advance(scope);
      },
      async committedCount() { return (await local.effects(scope)).length; },
      async stop() {
        for (const release of invitations.values()) release();
        invitations.clear();
        members.clear();
        await local.stop();
      },
    });
  } catch (error) {
    await local.stop();
    throw error;
  }
}
