import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { sdkSocketPeer } from './peer.mjs';
import { beacon, openLocalBeacon } from '../../room/beacon/local.mjs';
import { createBeaconGame } from '../../room/beacon/game.mjs';
import { openBeaconGameStore } from '../../room/beacon/game-store.mjs';
import { replayBeacon } from '../../room/beacon/replay.mjs';
import { openAuthorityBroker } from '../authority.mjs';
import { listenBeaconWss } from '../loopback-wss.mjs';
import { createPlayerGateway } from '../player-gateway.mjs';
import { connectSidecar } from '../sidecar.mjs';
import { ROOM_VERSION, requireThat } from '../wire.mjs';
import { localEngine, memoryWebSocket } from '../test-carriers.mjs';
import { nativeBeaconFactory } from './native.mjs';

function originalGame(options) {
  const store = openBeaconGameStore(join(options.directory, `original-${encodeURIComponent(options.scope.roomId)}.sqlite`));
  try {
    const game = createBeaconGame({ ...options, store });
    return {
      ...game,
      exchange(request, settings) {
        settings.signal.throwIfAborted();
        return settings.authority.persist(() => {
          const reply = game.exchange(request, settings);
          if (!settings.reportedOnly && request.op === 'submit' && reply.result?.status === 'proposed') {
            game.commit(request.data.submissionId);
          }
          return reply;
        });
      },
      commit(submissionId, signal, authority) {
        signal.throwIfAborted();
        return authority.persist(() => game.commit(submissionId));
      },
      report(submissionId, signal, authority) {
        signal.throwIfAborted();
        return authority.persist(() => game.report(submissionId));
      },
    };
  } catch (error) { store.close(); throw error; }
}

/** Offline compositor: exact public room operations, original Beacon (or its native port),
 * private JSON-lines engine pipe and the application frames used on the two WSS connections. */
export async function openSidecarBeacon(options, gameFactory = originalGame, transport) {
  if (transport !== undefined) requireThat(transport?.key && transport.cert &&
    typeof transport.WebSocketServer === 'function' && typeof transport.WebSocket === 'function', 'unavailable');
  let active, listener, retiring, closing;
  function closeListener() {
    if (listener) {
      closing = listener.close();
      listener = undefined;
    }
    return closing;
  }
  function acceptGame(socket) {
    if (active && active !== retiring) active.authority.accept(socket);
    else socket.close(1008, 'unavailable');
  }
  function acceptPlayer(socket) {
    if (active && active !== retiring) active.acceptPlayer(socket);
    else socket.close(1008, 'unavailable');
  }
  const local = await openLocalBeacon({ ...options, async gameFactory(context) {
    const scope = context.scope;
    const gateways = new Set();
    const handles = new Map();
    let game, remote, engine, gateway;
    function interruptRoutes() {
      handles.clear();
      gateway?.interrupt();
      for (const peer of gateways) peer.interrupt();
      // Preserve the page origin only during an intentional paired restart.
      // The old gateway and all its invitations still expire immediately.
      if (active === session && retiring !== session) return closeListener();
    }
    const authority = openAuthorityBroker({ filename: join(context.directory, 'authority.sqlite'), scope,
      profile: beacon, clock: context.clock, onInterruption: interruptRoutes,
      reconcile: options.withholdOutcomeResponses ? undefined : (scope, submissionId) => local.acknowledge(scope, submissionId) });
    const available = () => active === session && retiring !== session && authority.ready;
    const invitations = new WeakMap();
    function issue(args, socketUrl, principal) {
      requireThat(available() && socketUrl, 'unavailable');
      gateway ??= createPlayerGateway({ url: args.url, scope, available,
        authorize(handle, _scope, connection) {
          const entry = handles.get(handle);
          handles.delete(handle);
          if (!available() || !entry || entry.expires <= performance.now()) return null;
          if (entry.principal) invitations.set(connection, entry.principal);
          return entry.token;
        },
        capture: transport.pairedPlayer?.capture && ((connection, request, messages) => {
          const principal = invitations.get(connection);
          if (principal) transport.pairedPlayer.capture(principal, request, messages);
        }),
        beginJoin(connection, request) {
          const principal = invitations.get(connection);
          if (!principal) return;
          return transport.pairedPlayer.beginJoin(principal, request, memberId => local.label(memberId, principal));
        },
      });
      const handle = randomBytes(32).toString('base64url');
      handles.set(handle, { token: args.token, principal, expires: performance.now() + 60_000 });
      return { socketUrl, handle, release: () => handles.delete(handle) };
    }
    const session = {
      authority,
      acceptPlayer(socket) {
        if (gateway && available()) gateway.accept(socket);
        else socket.close(1008, 'unavailable');
      },
      paired(args, target, principal) {
        const endpoint = target === 'desktop' ? listener.desktopPlayerUrl : listener.browserPlayerUrl;
        return { ...issue(args, endpoint, principal), origin: listener.origin, scope };
      },
      player(args) {
        if (!transport) {
          const peer = createPlayerGateway({ url: args.url, scope, available,
            authorize: value => value === 'fixture-player' ? args.token : null });
          gateways.add(peer);
          return sdkSocketPeer(args, () => ({ Socket: memoryWebSocket(peer.accept), socketUrl: 'wss://player.invalid/room',
            handle: 'fixture-player', release: () => gateways.delete(peer) }));
        }
        requireThat(available() && listener, 'unavailable');
        return sdkSocketPeer(args, () => ({ ...issue(args, listener.playerUrl), Socket: transport.WebSocket }));
      },
    };
    active = session;
    async function stop() {
      try { authority.close(); }
      finally {
        try {
          if (remote) remote.close();
          else engine?.close();
        } finally {
          try { await interruptRoutes(); }
          finally { await game?.stop(); }
        }
      }
    }
    try {
      const assignment = authority.issueGrant();
      game = await gameFactory({ ...context, epoch: assignment.epoch });
      const engineLifetime = new AbortController();
      const pipe = localEngine(request => authority.withSession((signal, lease) => game.exchange(request, {
        reportedOnly: options.withholdOutcomeResponses, signal: AbortSignal.any([signal, engineLifetime.signal]), authority: lease,
      })));
      engine = { request: pipe.request, close() { engineLifetime.abort(); pipe.close(); } };
      if (transport && !listener) listener = await listenBeaconWss({
        key: transport.key, cert: transport.cert, WebSocketServer: transport.WebSocketServer,
        acceptGame, acceptPlayer, pairedPlayer: transport.pairedPlayer,
      });
      remote = connectSidecar({ url: transport ? listener.gameUrl : 'wss://authority.invalid/game', assignment, engine,
        WebSocket: transport ? transport.WebSocket : memoryWebSocket(authority.accept) });
      await remote.ready;
      return {
        exchange(request, { signal } = {}) { return authority.exchange(request, signal); },
        confirmCheckpoint(cut) { authority.confirmCheckpoint(cut); return game.confirmCheckpoint?.(cut); },
        commit(submissionId) {
          return authority.withReady((signal, lease) => game.commit(submissionId, signal, lease));
        },
        report(submissionId) {
          if (options.withholdOutcomeResponses) {
            return authority.withReady((signal, lease) => game.report(submissionId, signal, lease));
          }
          return authority.withReady(async (signal, lease) => {
            const reply = await game.exchange({ version: ROOM_VERSION, scope: context.scope, messageId: randomUUID(),
              op: 'lookup', data: { submissionId } }, { signal, authority: lease });
            lease.assertCurrent();
            const status = reply.result?.status;
            requireThat(status === 'applied' || status === 'rejected', 'pending_effect');
            return status;
          });
        },
        effects: game.effects,
        stop,
      };
    } catch (error) {
      await stop();
      throw error;
    }
  } });
  return Object.assign(Object.create(local), {
    async create() {
      const reply = await local.create();
      try {
        await local.checkpoint(reply.scope);
        return reply;
      } catch (error) {
        await local.stop();
        throw error;
      }
    },
    connect(principal, onEvent, factory) {
      if (transport) requireThat(active?.authority.ready && !factory, 'unavailable');
      const useSocketPeer = transport || (!factory && principal === 'Dee');
      if (useSocketPeer) requireThat(active, 'unavailable');
      return local.connect(principal, onEvent, useSocketPeer ? active.player : factory);
    },
    pair(principal, target) {
      requireThat(typeof transport?.pairedPlayer?.beginJoin === 'function' && active?.authority.ready &&
        ['browser', 'web', 'desktop'].includes(target), 'unavailable');
      return local.connect(principal, undefined, args => active.paired(args, target, principal));
    },
    async restart(scope) {
      requireThat(!retiring, 'unavailable');
      if (transport?.pairedPlayer) retiring = active;
      try {
        await local.restart(scope);
        // RoomHost.restore has restored the game cut, reconciled durable outcomes and discarded old deliveries.
        active.authority.confirmRecovery();
      } catch (error) {
        try { await local.stop(); }
        finally { await closeListener(); }
        throw error;
      } finally { retiring = undefined; }
    },
    interruptAuthority() { active.authority.interrupt(); },
  });
}

export async function replaySidecarBeacon(pin, { gameFactory, transport } = {}) {
  return replayBeacon(pin, { openLocal: options => openSidecarBeacon(options, gameFactory, transport) });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , nativeExecutable] = process.argv;
  if (!nativeExecutable) throw new Error('Supply an explicitly approved absolute Godot executable path');
  const pin = JSON.parse(await readFile(new URL('../../../docs/beacon-v2.json', import.meta.url), 'utf8'));
  console.log(JSON.stringify(await replaySidecarBeacon(pin, { gameFactory: nativeBeaconFactory(nativeExecutable) })));
}
