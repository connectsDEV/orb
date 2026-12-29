import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRoomClient, RoomError } from '../../room/client.mjs';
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

function sdkSocketPeer({ url, token, onEvent }, acquire) {
  let started, socket, dropped, pending, count = 0;
  async function connect() {
    const { Socket, socketUrl, handle, release } = acquire();
    try { socket = new Socket(socketUrl); }
    catch { release(); throw new RoomError('unavailable'); }
    let finishDrop;
    dropped = new Promise(resolve => { finishDrop = resolve; });
    return new Promise((resolve, reject) => {
      const fail = () => {
        const error = new RoomError('unavailable');
        release();
        reject(error);
        pending?.reject(error);
        pending = undefined;
      };
      const sendAuth = () => {
        try { socket.send(JSON.stringify({ op: 'authenticate', token: handle })); }
        catch { fail(); socket.close(); }
      };
      const receive = event => {
        let value;
        try { value = JSON.parse(event.data); }
        catch { fail(); socket.close(); return; }
        if (value?.op === 'authenticated') { resolve(); return; }
        if (!pending || value?.id !== pending.id || !Array.isArray(value.messages)) {
          fail();
          socket.close();
          return;
        }
        const { resolve: settle } = pending;
        pending = undefined;
        settle(value.messages);
      };
      socket.addEventListener('error', fail);
      socket.addEventListener('open', sendAuth, { once: true });
      socket.addEventListener('message', receive);
      socket.addEventListener('close', () => {
        socket.removeEventListener('error', fail);
        socket.removeEventListener('open', sendAuth);
        socket.removeEventListener('message', receive);
        fail();
        finishDrop();
      }, { once: true });
    });
  }
  return createRoomClient({ url, token, onEvent, async fetch(path, options) {
    if (path.pathname === '/disconnect') {
      socket?.close();
      await dropped;
      return new Response(null, { status: 204 });
    }
    await (started ??= connect());
    if (socket.readyState !== 1) throw new RoomError('unavailable');
    const id = String(++count);
    const messages = await new Promise((resolve, reject) => {
      pending = { id, resolve, reject };
      try {
        socket.send(JSON.stringify({ id, ...(path.pathname === '/events' ? { poll: true } : { request: JSON.parse(options.body) }) }));
      } catch {
        pending = undefined;
        socket.close();
        reject(new RoomError('unavailable'));
      }
    });
    return new Response(messages.map(message => `${JSON.stringify(message)}\n`).join(''), { headers: { 'Content-Type': 'application/x-ndjson' } });
  } });
}

/** Offline compositor: exact public room operations, original Beacon (or its native port),
 * private JSON-lines engine pipe and the application frames used on the two WSS connections. */
export async function openSidecarBeacon(options, gameFactory = originalGame, transport) {
  if (transport !== undefined) requireThat(transport?.key && transport.cert &&
    typeof transport.WebSocketServer === 'function' && typeof transport.WebSocket === 'function', 'unavailable');
  let active;
  const local = await openLocalBeacon({ ...options, async gameFactory(context) {
    const scope = context.scope;
    const gateways = new Set();
    const handles = new Map();
    let game, remote, engine, listener, gateway;
    function interruptRoutes() {
      handles.clear();
      gateway?.interrupt();
      for (const peer of gateways) peer.interrupt();
      return listener?.close();
    }
    const authority = openAuthorityBroker({ filename: join(context.directory, 'authority.sqlite'), scope,
      profile: beacon, clock: context.clock, onInterruption: interruptRoutes,
      reconcile: options.withholdOutcomeResponses ? undefined : (scope, submissionId) => local.acknowledge(scope, submissionId) });
    const session = {
      authority,
      player(args) {
        const available = () => active === session && authority.ready;
        if (!transport) {
          const peer = createPlayerGateway({ url: args.url, scope, available,
            authorize: value => value === 'fixture-player' ? args.token : null });
          gateways.add(peer);
          return sdkSocketPeer(args, () => ({ Socket: memoryWebSocket(peer.accept), socketUrl: 'wss://player.invalid/room',
            handle: 'fixture-player', release: () => gateways.delete(peer) }));
        }
        requireThat(available() && listener, 'unavailable');
        gateway ??= createPlayerGateway({ url: args.url, scope, available,
          authorize(handle) {
            if (!available()) return null;
            const credential = handles.get(handle);
            handles.delete(handle);
            return credential;
          },
        });
        return sdkSocketPeer(args, () => {
          requireThat(available(), 'unavailable');
          const handle = randomBytes(32).toString('base64url');
          handles.set(handle, args.token);
          return { Socket: transport.WebSocket, socketUrl: listener.playerUrl, handle, release: () => handles.delete(handle) };
        });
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
      if (transport) listener = await listenBeaconWss({ key: transport.key, cert: transport.cert, WebSocketServer: transport.WebSocketServer,
        acceptGame: authority.accept,
        acceptPlayer(socket) {
          if (!gateway) { socket.close(1008, 'unavailable'); return; }
          gateway.accept(socket);
        },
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
    async restart(scope) {
      try {
        await local.restart(scope);
        // RoomHost.restore has restored the game cut, reconciled durable outcomes and discarded old deliveries.
        active.authority.confirmRecovery();
      } catch (error) {
        await local.stop();
        throw error;
      }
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
