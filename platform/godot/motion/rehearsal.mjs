import assert from 'node:assert/strict';
import { RoomError } from '@bagle/room';
import { createPlayerGateway } from '../player-gateway.mjs';
import { listenBeaconWss } from '../loopback-wss.mjs';
import { openMotionRoom } from './room.mjs';

// Private operator only. Projections come from the participants, not from the gateway.
export async function rehearseMotion({ transport, assets, launch, signal }) {
  signal.throwIfAborted();
  const room = await openMotionRoom();
  const { scope, js } = room;
  let server, players;
  try {
    const names = new Map();
    const participants = new Map();
    const disconnected = Promise.withResolvers();
    const invitation = (name, url) => {
      const invite = room.invite(name);
      names.set(invite.token, name);
      if (invite.resumeToken) names.set(invite.resumeToken, name);
      return { url, scope, ...invite };
    };
    const connections = new WeakMap();
    const gateway = createPlayerGateway({ url: room.url, scope,
      authorize(token, _scope, connection) {
        const name = names.get(token);
        if (!name) return;
        names.delete(token);
        connections.set(connection, name);
        if (name === 'desktop') connection.addEventListener('abort', () => disconnected.resolve(), { once: true });
        return token;
      },
      capture(connection, request, messages) {
        const name = connections.get(connection);
        const result = messages.at(-1)?.result;
        if (!result) return;
        if (request?.op === 'join') participants.set(name, { memberId: result.memberId });
        if (request?.op === 'claim') participants.get(name).authority = result;
        if (request?.op === 'resume') participants.get(name).resumedMemberId = result.memberId;
      },
    });
    server = await listenBeaconWss({ ...transport, pairedPlayer: { desktop: true, assets },
      acceptGame: socket => socket.close(), acceptPlayer: gateway.accept });
    players = await launch({ origin: server.origin, desktop: invitation('desktop', server.desktopPlayerUrl),
      web: invitation('web', server.browserPlayerUrl) });
    const checkpoints = [];
    async function check(x, driver, resumed = false) {
      signal.throwIfAborted();
      const done = x === 3;
      const { result } = await js.request('snapshot', {});
      assert.deepEqual(result.public, { x, done });
      assert.equal(Boolean(result.authority), driver === 'js');
      for (const name of ['desktop', 'web']) {
        await players.expect(name, { phase: 'view', x, done, driving: driver === name, resumed: name === 'desktop' && resumed });
      }
      checkpoints.push({ x, done, driver, resumed });
    }
    await check(0, null);
    const offerId = await room.offer(js.memberId);
    const { result: lease } = await js.request('claim', { offerId });
    const { epoch, tick } = await js.request('snapshot', {});
    const input = { ...lease, epoch, sampleTick: tick, frame: 0, value: { step: 1 } };
    await js.request('input', input);
    await room.advance();
    await check(1, 'js');
    await room.revoke(lease);
    await assert.rejects(js.request('input', { ...input, frame: 1 }), error => error instanceof RoomError && error.code === 'revoked');
    async function drive(name, x) {
      await room.offer(participants.get(name).memberId);
      await players.expect(name, { phase: 'view', x, done: false, driving: true, resumed: false });
      await players.expect(name, { phase: 'sent' });
      await room.advance();
      await check(x + 1, name, name === 'web');
    }
    const desktop = participants.get('desktop');
    await drive('desktop', 1);
    await players.expect('desktop', { phase: 'disconnected' });
    signal.throwIfAborted();
    const abort = () => disconnected.reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    try { await disconnected.promise; }
    finally { signal.removeEventListener('abort', abort); }
    await room.revoke(desktop.authority);
    await players.resume();
    await players.expect('desktop', { phase: 'view', x: 2, done: false, driving: false, resumed: true });
    assert.equal(desktop.resumedMemberId, desktop.memberId);
    // Web can only report its driver view at x=2 after this resumed spectator checkpoint.
    assert.deepEqual((await js.request('snapshot', {})).result.public, { x: 2, done: false });
    await drive('web', 2);
    assert.equal(names.size, 0);
    return { checkpoints, stale: 'revoked', sameMember: true };
  } finally {
    try { await players?.close(); }
    finally { try { await server?.close(); } finally { await room.close(); } }
  }
}
