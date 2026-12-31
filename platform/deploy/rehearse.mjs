import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MessageChannel } from 'node:worker_threads';
import { requireThat, sha256 } from '../../kit/release-policy.mjs';
import { beaconPins } from '../releases/beacon-pins.mjs';
import { beacon, beaconDefinition } from '../room/beacon/index.mjs';
import { createRoomHost, connectLocal } from '../room/node.mjs';
import { captureBundle, openDeployment } from './index.mjs';
import { openParticipant } from './participant.mjs';
import { openSimulation } from './simulation.mjs';
import { withPinnedTrial } from './tls.mjs';

// Package the original reviewed static closure. The simulation always uses the first-party
// public Beacon adapter, never an import, hook, executable or argument from an archive.
async function fixture(directory) {
  const files = [];
  for (const [name, path, visibility] of [['beacon-game.mjs', 'game.mjs', 'server'],
    ['room-protocol.mjs', 'protocol.mjs', 'server'], ['beacon-preview.html', 'index.html', 'public']]) {
    const pin = beaconPins[name];
    const source = (await readFile(new URL(pin.path, new URL('../releases/', import.meta.url)), 'utf8')).replaceAll('\r\n', '\n');
    requireThat(sha256(source) === pin.digest, 'fixture_changed');
    await writeFile(join(directory, path), source.replace("'@bagle/room'", "'./protocol.mjs'"));
    files.push({ path, visibility });
  }
  await writeFile(join(directory, 'bagle.json'), JSON.stringify({ protocol: 'bagle/room/v2',
    scope: { tenantId: 'studio', gameId: 'beacon' }, entry: 'game.mjs', preview: 'index.html', files, base: null }));
  return captureBundle(directory, 'self');
}

async function denied(work, code = 'unavailable') {
  try { await work(); }
  catch (error) { if (error.code === code) return code; throw error; }
  throw new Error('Unexpected authority acceptance');
}

export async function exerciseAdmission({ directory, scope: { tenantId, gameId }, artifact, tls,
  WebSocketServer, onView, onReady, foreign }) {
  const build = { projectId: `${tenantId}/${gameId}`, buildId: artifact };
  const report = { artifact, epochs: [], phases: [], verifiedUpgrades: 0,
    submissions: 0 };
  const { port1: notices, port2: inbox } = new MessageChannel();
  const player = openParticipant(inbox, onView);
  const startMs = 1700000000000;
  let now = startMs, opening, simulation, host, connection;
  const clock = () => now;
  const game = { ...beaconDefinition(async ({ scope }) => {
    opening ??= openSimulation({ directory, scope, startMs, clock, tls, WebSocketServer, report, notices, foreign });
    return (await opening).exchange;
  }), ...build };
  const open = () => createRoomHost({ filename: join(directory, 'room.sqlite'), games: [game], clock, exchangeTimeoutMs: 10000 });
  function connect() {
    return connectLocal(host, { ...build, role: 'participant', principal: 'Ada' });
  }
  async function recover(options) {
    await player.observe('frozen');
    await host.shutdown();
    await simulation.attach(options);
    host = open();
    await host.restore(report.scope);
    simulation.confirmRecovery();
    connection = connect();
    return player.resume(connection);
  }
  try {
    host = open();
    const operator = connectLocal(host, { ...build, role: 'host', principal: 'operator' });
    const { scope } = await operator.request('create', beacon);
    simulation = await opening;
    report.scope = scope;
    simulation.confirm(await host.checkpoint(scope));
    await host.advance(scope);
    connection = connect();
    const ticket = host.admit(scope, 'Ada', now + 1000);
    await player.join(connection, ticket, scope);
    const { result: { offerId } } = await operator.request('offer', { seatId: 'R', memberId: player.memberId, expiresAtMs: now + 1000 });
    const { result: lease } = await player.request('claim', { offerId });
    const { result: view } = await player.request('snapshot', {});
    const action = { ...lease, revision: view.revision, key: 'push-1', choice: 'push' };
    const { result: { submissionId } } = await player.request('action', action);
    report.submissionId = submissionId;
    const outcome = simulation.commit(submissionId);
    requireThat(outcome === 'applied', 'effect_missing');
    await host.acknowledge(scope, submissionId, outcome);
    report.checkpoint = await host.checkpoint(scope);
    simulation.confirm(report.checkpoint);
    if (onReady) await onReady({
      async snapshot() {
        const { result } = await player.request('snapshot', {});
        return result.public;
      },
      effects: () => simulation.effects().length,
      refuseForeign: simulation.refuseForeign,
    });
    await simulation.drop();
    report.frozenSubmit = await denied(() => simulation.attemptSubmit(false));

    // The replacement restores the cut. Return a real input acknowledgement carrying a
    // directed event under the old epoch. Neither a delivery nor a new cut is allowed.
    const resumed = await recover({ staleEpoch: 1 });
    await player.request('input', { ...lease, epoch: resumed.epoch, sampleTick: resumed.tick, frame: 0, value: null });
    report.staleAdvance = await denied(() => host.advance(scope));
    report.stalePoll = await denied(() => connection.poll());
    now += 3000;
    await recover();
    report.snapshot = player.view.board;
    report.duplicateSubmit = await denied(() => simulation.attemptSubmit(true), 'pending_effect');
    const { result: receipt } = await player.request('action', action);
    requireThat(receipt.submissionId === submissionId && receipt.status === 'applied', 'receipt_changed');
    report.effects = simulation.effects();

    // Discard all volatile engine state. A replacement without the saved cut must stop.
    await simulation.drop();
    report.restoreFailure = await denied(() => recover({ missingCut: true }));
    report.terminalSubmit = await denied(() => simulation.attemptSubmit(false));
    report.client = await player.observe('interrupted');
    report.terminalAction = await denied(() => player.request('action', { ...action, key: 'after-loss' }));
    return report;
  } finally {
    try { await host?.shutdown(); }
    finally {
      // The host can time out while the broker is still starting. Close it if it opens;
      // failed starts already clean up in openSimulation.
      try { await opening?.then(opened => opened.close(), () => {}); }
      finally { notices.close(); player.close(); }
    }
  }
}

export async function rehearseBeacon({ onView } = {}) {
  return withPinnedTrial(async (directory, WebSocketServer, issueTLS) => {
    const bundle = await fixture(directory);
    const deployment = openDeployment(bundle);
    try {
      deployment.build(bundle, bundle.digest);
      deployment.activate(bundle, bundle.digest);
      const admission = deployment.admit();
      try {
        return await exerciseAdmission({ directory, scope: bundle.plan.snapshot.scope, artifact: admission.artifact,
          tls: await issueTLS(), WebSocketServer, onView });
      } finally { admission.end(); }
    } finally { await deployment.close(); }
  });
}

if (import.meta.main) {
  const result = await rehearseBeacon({ onView: view => console.error(JSON.stringify({ participant: view })) });
  console.log(JSON.stringify(result));
}
