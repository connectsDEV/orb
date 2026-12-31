import { readFile } from 'node:fs/promises';
import { BROWSER_PLAYER_PATH } from '../browser-player.mjs';
import { fields, ROOM_VERSION, requireThat } from '../wire.mjs';
import { beacon } from '../../room/beacon/definition.mjs';
import { verifiedBeaconAssets } from './export-assets.mjs';
import { openSidecarBeacon } from './replay-sidecar.mjs';

const names = ['Ada', 'Bo', 'Cy', 'Dee'];
const startMs = 1_700_000_000_000;
const durationMs = 45_000;
const turnMs = 3_000;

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

/** Trusted harness only; no participant route has these controls. The automatic profile is
 * the browser rehearsal; the controlled profile withholds outcomes for the pinned trace.
 * authorizeOperation is an independent operator check, not a grant issued by this module. */
export async function openPairedRoom({
  directory, transport, gameFactory, desktop = false, webDirectory, profile = 'automatic', authorizeOperation, capture,
}) {
  const controlled = profile === 'controlled';
  requireThat(controlled || profile === 'automatic');
  requireThat(capture === undefined || typeof capture === 'function');
  requireThat(transport || (!desktop && webDirectory === undefined && !capture));
  if (gameFactory || desktop || webDirectory !== undefined || (controlled && transport)) {
    requireThat(typeof authorizeOperation === 'function' && await authorizeOperation() === true, 'forbidden');
  }
  let elapsed = 0;
  const clock = () => startMs + elapsed;
  let scope;
  const participants = pairedAdmissions(name => local.admit(scope, name, startMs + durationMs));
  let pairedPlayer;
  if (transport) {
    const assets = await peerAssets();
    const webAssets = webDirectory === undefined ? undefined : (await verifiedBeaconAssets(webDirectory)).assets;
    pairedPlayer = {
      assets, webAssets, desktop, beginJoin: participants.beginJoin,
      ...(capture && { capture: (name, request, messages) => capture({ at: elapsed, name, request, messages }) }),
    };
  }
  const local = await openSidecarBeacon({
    directory, startMs, clock, idleMs: 51_000, withholdOutcomeResponses: controlled,
  }, gameFactory, transport && { ...transport, pairedPlayer });
  const invitations = new Map();
  const releaseInvitations = () => {
    for (const release of invitations.values()) release();
    invitations.clear();
  };
  const setTime = at => {
    requireThat(Number.isSafeInteger(at) && at >= elapsed && at <= durationMs);
    elapsed = at;
  };
  try {
    scope = Object.freeze((await local.create()).scope);
    const operator = (op, data) => local.operator.request(op, data, scope);
    return Object.freeze({
      profile, scope, startMs,
      async invite(name, target = 'browser') {
        requireThat(names.includes(name) && elapsed < durationMs &&
          (target === 'reference' || (transport && (target === 'browser' ||
            (target === 'desktop' && desktop) || (target === 'web' && webDirectory !== undefined)))));
        const access = participants.invitation(name);
        if (target === 'reference') return { scope, ...access };
        invitations.get(name)?.();
        const { handle, release, origin, socketUrl } = local.pair(name, target);
        invitations.set(name, release);
        if (target === 'browser') {
          requireThat(new URL(socketUrl).pathname === BROWSER_PLAYER_PATH);
          return { page: `${origin}/browser`, invitation: JSON.stringify({ handle, scope, ...access }) };
        }
        // Transfer only to the authorized UI controller over a private channel.
        return { endpoint: socketUrl, handle, scope, ...access };
      },
      // Trusted reference participants still use the real public Room SDK.
      connectReference(name, onEvent) {
        requireThat(names.includes(name));
        const client = local.connect(name, onEvent);
        return Object.freeze({
          get cursor() { return client.cursor; },
          poll: () => client.poll(),
          disconnect: () => client.disconnect(),
          async request(op, data) {
            const register = op === 'join' && participants.beginJoin(name, { version: ROOM_VERSION, op, scope, data },
              memberId => local.label(memberId, name));
            const reply = await client.request(op, data, scope);
            if (register) register(reply.result.memberId);
            return reply;
          },
        });
      },
      offer(name, seatId) {
        const memberId = participants.member(name);
        requireThat(memberId && ['L', 'R'].includes(seatId));
        const expiresAtMs = controlled ? startMs + (Math.floor(elapsed / turnMs) + 1) * turnMs : clock() + 2500;
        return operator('offer', { memberId, seatId, expiresAtMs });
      },
      async advanceTo(at) {
        setTime(at);
        await local.advance(scope);
      },
      async committedCount() { return (await local.effects(scope)).length; },
      ...(controlled && {
        revoke: authority => operator('revoke', authority),
        async commit(submissionId, { checkpoint = false } = {}) {
          if (checkpoint) await local.checkpoint(scope);
          return local.commit(scope, submissionId);
        },
        // The authority reports the durable outcome before Room acknowledges it.
        acknowledge: submissionId => local.acknowledge(scope, submissionId),
        async restart(at) {
          setTime(at);
          releaseInvitations();
          await local.restart(scope);
        },
        effects: () => local.effects(scope),
      }),
      async stop() {
        releaseInvitations();
        participants.clear();
        await local.stop();
      },
    });
  } catch (error) {
    await local.stop();
    throw error;
  }
}
