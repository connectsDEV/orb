import { readFile } from 'node:fs/promises';
import { BROWSER_PLAYER_PATH } from '../browser-player.mjs';
import { fields, ROOM_VERSION, requireThat } from '../wire.mjs';
import { beacon } from '../../room/beacon/definition.mjs';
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

/** A lost or malformed authoritative response holds this participant until teardown. */
export function pairedAdmissions(admit) {
  const members = new Map();
  const admissions = new Map();
  return {
    member: name => members.get(name),
    invitation(name) {
      if (members.has(name)) {
        const memberId = members.get(name);
        requireThat(memberId, 'unavailable');
        return { memberId, admission: null };
      }
      if (!admissions.has(name)) admissions.set(name, admit(name));
      return { admission: admissions.get(name) };
    },
    beginJoin(name, request, registered) {
      // Let Room emit its version/selection refusal *before* reserving an
      // admission. The public protocol rejects these without consuming it.
      if (request.version !== ROOM_VERSION || request.data?.gameId !== beacon.gameId ||
          request.data.definitionVersion !== beacon.definitionVersion) return;
      requireThat(fields(request, 'version', 'op', 'scope', 'data') && request.op === 'join' &&
        fields(request.data, 'gameId', 'definitionVersion', 'admission'));
      const { admission } = request.data;
      requireThat(admissions.has(name) && admissions.get(name) === admission, 'forbidden');
      admissions.delete(name);
      members.set(name, null);
      return memberId => {
        requireThat(members.get(name) === null, 'unavailable');
        members.set(name, memberId);
        registered(memberId);
      };
    },
    clear() { members.clear(); admissions.clear(); },
  };
}

/** Trusted harness only. No participant route advances the clock or offers authority. */
export async function openPairedRoom({ directory, transport, gameFactory, desktop = false, webAssets = {} }) {
  const invitations = new Map();
  const assets = await peerAssets();
  for (const [path, asset] of Object.entries(webAssets)) {
    requireThat(/^\/index\.(?:html|js|wasm|pck|audio\.worklet\.js|audio\.position\.worklet\.js|icon\.png|png)$/.test(path));
    assets[path] = asset;
  }
  const startMs = 1_700_000_000_000;
  let elapsed = 0;
  const clock = () => startMs + elapsed;
  let scope;
  const participants = pairedAdmissions(name => local.admit(scope, name, startMs + 45_000));
  const local = await openSidecarBeacon({ directory, startMs, clock, idleMs: 51_000 }, gameFactory, {
    ...transport,
    pairedPlayer: { assets, desktop, beginJoin: participants.beginJoin },
  });
  try {
    scope = (await local.create()).scope;
    return Object.freeze({
      async invite(name, target = 'browser') {
        requireThat(['Ada', 'Bo', 'Cy', 'Dee'].includes(name) && elapsed < 45_000);
        const access = participants.invitation(name);
        invitations.get(name)?.();
        const { handle, release, origin, socketUrl } = local.pair(name, target);
        invitations.set(name, release);
        if (target === 'browser') {
          requireThat(new URL(socketUrl).pathname === BROWSER_PLAYER_PATH);
          return { page: `${origin}/browser`, invitation: JSON.stringify({ handle, scope, ...access }) };
        }
        // Transfer only to the authorized UI controller over a private channel.
        return { endpoint: socketUrl, handle, scope, admission: access.admission };
      },
      async offer(name, seatId) {
        const memberId = participants.member(name);
        requireThat(memberId && ['L', 'R'].includes(seatId));
        await local.operator.request('offer', { memberId, seatId, expiresAtMs: clock() + 2500 }, scope);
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
        participants.clear();
        await local.stop();
      },
    });
  } catch (error) {
    await local.stop();
    throw error;
  }
}
