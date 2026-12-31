import { fork } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { join } from 'node:path';
import { openAuthorityBroker } from '../godot/authority.mjs';
import { listenBeaconWss } from '../godot/loopback-wss.mjs';
import { requestValid, requireThat, RoomError } from '../godot/wire.mjs';
import { beacon, createBeaconGame, openBeaconGameStore } from '../room/beacon/index.mjs';

/** One disposable room. Broker-to-fork assignment; the engine receives room requests only. */
export async function openSimulation({ directory, scope, startMs, clock, tls, WebSocketServer, report, notices, foreign }) {
  const losses = new EventEmitter();
  const authority = openAuthorityBroker({ filename: join(directory, 'authority.sqlite'), scope, profile: beacon,
    callMs: 3000, onInterruption(status) {
      report.phases.push(status);
      notices.postMessage(status);
      losses.emit('loss');
    } });
  let checkpoint, listener, current, engine, store, originalGrant, submitted;
  const guard = work => authority.withReady((signal, lease) => lease.persist(work));
  function dispatch(request, epoch) {
    requireThat(epoch === authority.epoch && requestValid(request, scope), 'stale');
    return authority.withSession((signal, lease) => lease.persist(() => {
      if (request.op === 'submit') {
        requireThat(authority.ready, 'unavailable');
        report.submissions++;
        submitted = request;
      }
      return engine.exchange(request);
    }));
  }

  // Use only the running pinned Node and fixed reviewed script. No inherited Node options,
  // shell, project arguments, private key, environment credentials or listening child socket.
  function launch(assignment, staleEpoch) {
    const peer = fork(new URL('./peer.mjs', import.meta.url), [], { cwd: directory, execArgv: [],
      env: { SystemRoot: process.env.SystemRoot }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true });
    const closed = new Promise(resolve => peer.once('close', resolve));
    const handshake = new Promise((resolve, reject) => {
      const fail = () => { peer.kill(); reject(new RoomError('unavailable')); };
      peer.on('error', fail);
      peer.once('close', () => reject(new RoomError('unavailable')));
      peer.on('message', message => {
        switch (message.type) {
          case 'verified': report.verifiedUpgrades++; break;
          case 'ready': case 'forbidden': resolve(message.type); break;
          case 'stale-input': report.staleInputSent = true; break;
          case 'request':
            try { peer.send(dispatch(message.request, assignment.epoch)); }
            catch { fail(); }
            break;
        }
      });
      peer.send({ assignment, staleEpoch, port: Number(new URL(listener.gameUrl).port), cert: tls.cert });
    });
    const timer = setTimeout(() => peer.kill(), 6000);
    return { peer, closed, attached: handshake.finally(() => clearTimeout(timer)) };
  }
  async function refuseAssignment(assignment) {
    const probe = launch(assignment);
    try {
      const status = await probe.attached;
      requireThat(status === 'forbidden', 'unavailable');
      return status;
    } finally {
      probe.peer.kill();
      await probe.closed;
    }
  }
  async function stopPeer() {
    if (current) {
      current.peer.kill();
      await current.closed;
      current = undefined;
    }
    if (engine) engine.stop();
    else store?.close();
    engine = store = undefined;
  }
  async function attach({ staleEpoch, missingCut = false } = {}) {
    await stopPeer();
    const assignment = authority.issueGrant();
    if (assignment.epoch === 1) {
      originalGrant = assignment;
      if (foreign) {
        report.foreignGrant = await foreign(assignment);
        requireThat(report.foreignGrant === 'forbidden', 'unavailable');
      }
    }
    if (staleEpoch) {
      try { report.staleGrant = await refuseAssignment(originalGrant); }
      finally { originalGrant = undefined; }
    }
    report.epochs.push(assignment.epoch);
    store = openBeaconGameStore(':memory:');
    const cut = !missingCut && checkpoint.load();
    if (cut) store.save(cut);
    engine = createBeaconGame({ scope, startMs, clock, label: () => 'Ada', store });
    current = launch(assignment, staleEpoch);
    requireThat(await current.attached === 'ready', 'unavailable');
  }
  async function close() {
    try { authority.close(); }
    finally {
      try { await listener?.close(); }
      finally {
        try { await stopPeer(); }
        finally { checkpoint?.close(); }
      }
    }
  }
  try {
    checkpoint = openBeaconGameStore(join(directory, 'cut.sqlite'));
    listener = await listenBeaconWss({ ...tls, WebSocketServer, acceptGame: authority.accept,
      acceptPlayer: socket => socket.close(1008, 'unavailable') });
    await attach();
  } catch (error) { await close(); throw error; }
  return {
    exchange: authority.exchange, attach, close, refuseForeign: refuseAssignment,
    confirm(cut) {
      authority.withSession((signal, lease) => lease.persist(() => {
        engine.confirmCheckpoint(cut);
        checkpoint.save(store.load());
        authority.confirmCheckpoint(cut);
      }));
    },
    confirmRecovery: authority.confirmRecovery,
    commit: id => guard(() => engine.report(id)),
    effects: () => guard(() => engine.effects()),
    async drop() {
      const lost = once(losses, 'loss', { signal: AbortSignal.timeout(5000) });
      await Promise.all([stopPeer(), lost]);
      requireThat(authority.status === 'frozen', 'unavailable');
    },
    attemptSubmit(reuse) {
      return authority.exchange({ ...submitted, messageId: 'another-request',
        data: reuse ? submitted.data : { ...submitted.data, submissionId: 'another-effect' } });
    },
  };
}
