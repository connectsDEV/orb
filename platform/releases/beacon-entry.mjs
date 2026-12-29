import { createBeaconGame } from './beacon-game.mjs';
import { ROOM_VERSION } from '@bagle/room';
import { seat, version } from './revision.mjs';

const startMs = 1_700_000_000_000;

export default {
  async fetch(request, env) {
    const action = new URL(request.url).pathname.slice(1);
    const identity = { tenant: env.TENANT, version, key: env.KEY };
    if (action === 'denied') {
      // This fetch is wired to the in-process denial service. It has no network transport.
      const response = await fetch('http://127.0.0.1/denied');
      return Response.json({ ...identity, outboundStatus: response.status, outboundBody: await response.text(),
        bindings: Object.keys(env).sort() });
    }
    if (action === 'work') {
      const bytes = new Uint8Array(256 * 1024);
      let checksum = 0;
      for (let i = 0; i < bytes.length; i++) {
        bytes[i] = i & 255;
        checksum += bytes[i];
      }
      return Response.json({ ...identity, workBytes: bytes.length, checksum });
    }
    if (action === 'capacity') return Response.json({ ...identity, snapshot: 'x'.repeat(4097) });
    if (action === 'canary') {
      // A fixed failed-live check of the second candidate; never consumes project input.
      return Response.json({ ...identity, healthy: version === '1.0.0' }, { status: version === '1.0.0' ? 200 : 503 });
    }
    if (action !== 'board' && action !== 'turn') return new Response(null, { status: 404 });

    const previous = await request.json();
    let state = previous?.state;
    const receipts = previous?.receipts ?? {};
    const scope = { projectId: env.TENANT, buildId: version, roomId: 'release-trial' };
    const game = createBeaconGame({ scope, startMs, clock: () => startMs, label: member => member,
      store: {
        load: () => state,
        fingerprint: body => body,
        recall: id => receipts[id],
        save(next, receipt) {
          if (next) state = next;
          if (receipt) receipts[receipt.id] = { fingerprint: receipt.fingerprint, body: JSON.stringify(receipt.result) };
        },
      },
    });
    if (action === 'board' || game.board().resolvedTurn !== 0) return Response.json({ ...identity, board: game.board() });

    const run = (op, data) => game.exchange({ version: ROOM_VERSION, scope, messageId: op, op, data }).result;
    const memberId = 'beacon-player';
    const generation = 1;
    const deadlineMs = startMs + 3000;
    const submissionId = 'release-turn';
    if (!run('membership', { memberId, change: 'claim', authority: { seatId: seat, generation } })?.accepted ||
        run('submit', { submissionId, memberId, seatId: seat, generation, revision: 1,
          decisionId: '1', deadlineMs, choice: 'push' })?.status !== 'proposed' || game.report(submissionId) !== 'applied' ||
        !run('advance', { tick: 1, serverTimeMs: deadlineMs, frames: [] })) {
      return new Response(null, { status: 500 });
    }
    return Response.json({ ...identity, board: game.board(), snapshot: { state, receipts } });
  },
};
