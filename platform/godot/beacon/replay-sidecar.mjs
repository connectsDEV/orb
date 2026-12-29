import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRoomClient, RoomError } from '../../room/client.mjs';
import { beacon, openLocalBeacon } from '../../room/beacon/local.mjs';
import { createBeaconGame } from '../../room/beacon/game.mjs';
import { openBeaconGameStore } from '../../room/beacon/game-store.mjs';
import { replayBeacon } from '../../room/beacon/replay.mjs';
import { openAuthorityBroker } from '../authority.mjs';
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

function sdkSocketPeer({ url, token, onEvent }, scope, available, gateways) {
  let started, socket, pending, count = 0;
  const gateway = createPlayerGateway({ url, scope, available, authorize: value => value === 'fixture-player' ? token : null });
  gateways.add(gateway);
  function connect() {
    const Socket = memoryWebSocket(gateway.accept);
    socket = new Socket('wss://player.invalid/room');
    return new Promise((resolve, reject) => {
      socket.addEventListener('close', () => {
        gateways.delete(gateway);
        const error = new RoomError('unavailable');
        reject(error);
        pending?.reject(error);
      });
      socket.addEventListener('open', () => socket.send(JSON.stringify({ op: 'authenticate', token: 'fixture-player' })), { once: true });
      socket.addEventListener('message', event => {
        const value = JSON.parse(event.data);
        if (value.op === 'authenticated') { resolve(); return; }
        if (!pending || value.id !== pending.id) { socket.close(); return; }
        const { resolve: settle } = pending;
        pending = undefined;
        settle(value.messages);
      });
    });
  }
  return createRoomClient({ url, token, onEvent, async fetch(path, options) {
    if (path.pathname === '/disconnect') { socket?.close(); return new Response(null, { status: 204 }); }
    await (started ??= connect());
    if (socket.readyState !== 1) throw new RoomError('unavailable');
    const id = String(++count);
    const messages = await new Promise((resolve, reject) => {
      pending = { id, resolve, reject };
      socket.send(JSON.stringify({ id, ...(path.pathname === '/events' ? { poll: true } : { request: JSON.parse(options.body) }) }));
    });
    return new Response(messages.map(message => `${JSON.stringify(message)}\n`).join(''), { headers: { 'Content-Type': 'application/x-ndjson' } });
  } });
}

/** Offline compositor: exact public room operations, original Beacon (or its native port),
 * private JSON-lines engine pipe and the application frames used on the two WSS connections. */
export async function openSidecarBeacon(options, gameFactory = originalGame) {
  let broker, assigned;
  const gateways = new Set();
  const interruptPlayers = () => { for (const gateway of gateways) gateway.interrupt(); };
  const local = await openLocalBeacon({ ...options, async gameFactory(context) {
    assigned = context.scope;
    const authority = openAuthorityBroker({ filename: join(context.directory, 'authority.sqlite'), scope: assigned,
      profile: beacon, clock: context.clock, onInterruption: interruptPlayers,
      reconcile: options.withholdOutcomeResponses ? undefined : (scope, submissionId) => local.acknowledge(scope, submissionId) });
    broker = authority;
    let game, remote;
    try {
      const assignment = authority.issueGrant();
      game = await gameFactory({ ...context, epoch: assignment.epoch });
      const engineLifetime = new AbortController();
      const pipe = localEngine(request => authority.withSession((signal, lease) => game.exchange(request, {
        reportedOnly: options.withholdOutcomeResponses, signal: AbortSignal.any([signal, engineLifetime.signal]), authority: lease,
      })));
      const engine = { request: pipe.request, close() { engineLifetime.abort(); pipe.close(); } };
      remote = connectSidecar({ url: 'wss://authority.invalid/game', assignment, engine, WebSocket: memoryWebSocket(authority.accept) });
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
        async stop() {
          authority.close();
          remote.close();
          await game.stop();
        },
      };
    } catch (error) {
      authority.close();
      remote?.close();
      await game?.stop();
      throw error;
    }
  } });
  return Object.assign(Object.create(local), {
    async create() {
      const reply = await local.create();
      await local.checkpoint(reply.scope);
      return reply;
    },
    connect(principal, onEvent, factory) {
      const browser = factory ?? (principal === 'Dee' ? args => sdkSocketPeer(args, assigned, () => broker.ready, gateways) : undefined);
      return local.connect(principal, onEvent, browser);
    },
    async restart(scope) {
      await local.restart(scope);
      // RoomHost.restore has restored the game cut, reconciled durable outcomes and discarded old deliveries.
      broker.confirmRecovery();
    },
    interruptAuthority() { broker.interrupt(); },
    async stop() { interruptPlayers(); await local.stop(); },
  });
}

export async function replaySidecarBeacon(pin, { gameFactory } = {}) {
  return replayBeacon(pin, { openLocal: options => openSidecarBeacon(options, gameFactory) });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , nativeExecutable] = process.argv;
  if (!nativeExecutable) throw new Error('Supply an explicitly approved absolute Godot executable path');
  const pin = JSON.parse(await readFile(new URL('../../../docs/beacon-v2.json', import.meta.url), 'utf8'));
  console.log(JSON.stringify(await replaySidecarBeacon(pin, { gameFactory: nativeBeaconFactory(nativeExecutable) })));
}
