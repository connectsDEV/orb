import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { meteringApprovalDigest } from '../metering/index.mjs';
import { createRoomHost, connectLocal } from '../room/node.mjs';
import { beacon, beaconBuild, beaconDefinition, createBeaconGame, openBeaconGameStore } from '../room/beacon/index.mjs';
import { openServiceRegistry, SERVICE_VERSION } from './index.mjs';

const request = (turn, chunkId) => ({ grantId: `grant-${turn}`, decisionId: `L:${turn}`, generation: `generation-${turn}`,
  chunkId, sequence: 1, previousAuthorizationId: null });
export const first = request(1, 'start');
export const next = step => ({ ...first, sequence: 2, chunkId: 'finish', previousAuthorizationId: step.stepId });
export const second = request(2, 'another');
export const interrupted = request(3, 'interrupt');
const requests = [first, second, interrupted];
const chunk = (chunkId, maximumPromptTokens, maximumOutputTokens) => ({ chunkId, maximumPromptTokens, maximumOutputTokens });
const chunks = [[chunk('start', '10', '2'), chunk('finish', '0', '3')], [chunk('another', '1', '1')], [chunk('interrupt', '2', '1')]];
const decisions = requests.map(({ decisionId, generation }, index) => ({ decisionId, generation, chunks: chunks[index] }));
const grants = requests.map(({ grantId, decisionId }) => ({ grantId, decisionId, expiresAt: 90_000 }));
const charge = (rate, charge) => ({ rate, charge });

// Attributable text-only fixture reports. Never create an aggregate and split it after service.
export function delta({ stepId, chunkId, maximumPromptTokens: promptTokens, maximumOutputTokens: outputTokens }) {
  const start = chunkId === 'start';
  const usage = { promptTokens, outputTokens, cacheReadTokens: start ? '2' : '0', cacheWriteTokens: start ? '1' : '0' };
  const reportedChargesUsd = start ? { input: charge('0.02', '0.14'), cacheRead: charge('0.002', '0.004'),
    cacheWrite: charge('0.004', '0.004'), output: charge('0.04', '0.08') }
    : { input: null, cacheRead: null, cacheWrite: null, output: chunkId === 'finish' ? charge('0.04', '0.12') : null };
  return { mode: 'incremental-delta', stepId, providerId: 'controlled-text', servedModel: 'bounded-v1', usage,
    reportedChargesUsd, gatewayEstimateUsd: start ? '0.19' : null, choice: start ? null : 'push' };
}

export async function exercise(t, sdk, { fund = true, projectId = beaconBuild.projectId, retainIn } = {}) {
  const build = { ...beaconBuild, projectId };
  // A retained operator cut has a single owner. Never reuse an abandoned
  // directory: it may already contain a dispatched step or signed intent.
  const retained = retainIn !== undefined;
  const directory = retained ? join(retainIn, 'service') : mkdtempSync(join(tmpdir(), 'bagle-service-'));
  if (retained) mkdirSync(directory, { mode: 0o700 });
  const f = { roles: Object.fromEntries(['owner', 'creator', 'sponsor', 'player', 'operator', 'provider', 'signer', 'observer', 'auditor']
    .map(role => [role, Object.freeze({})])) };
  const { sponsor, player, operator, provider, signer, observer } = f.roles;
  let now = 10_000, host, game, registry, client, scope;
  const clock = () => now;
  async function shutdown() {
    try { f.channel?.dispose(); registry?.close(); }
    finally { try { await host?.shutdown(); } finally { game?.stop(); } }
  }
  t.after(async () => {
    try { await shutdown(); }
    finally { if (!retained) rmSync(directory, { recursive: true, force: true }); }
  });
  const filename = join(directory, 'room.sqlite');
  // This disposable exercise restarts the room in-process. Node's permission
  // model forbids fsync; provision its private fixture key once, never on reopen.
  if (process.permission) {
    writeFileSync(`${filename}.fingerprint`, randomBytes(32), { flag: 'wx', mode: 0o600 });
  }
  function openRoom() {
    host = createRoomHost({ filename, clock, games: [{ ...beaconDefinition(({ scope }) => {
      game = createBeaconGame({ scope, startMs: 10_000, clock, label: () => 'Left', store: openBeaconGameStore(join(directory, 'game.sqlite')) });
      return request => game.exchange(request, { reportedOnly: true });
    }), projectId }] });
    client = connectLocal(host, { ...build, role: 'participant', principal: 'fixture-left' });
  }
  openRoom();
  const admin = connectLocal(host, { ...build, role: 'host', principal: 'fixture-host' });
  ({ scope } = await admin.request('create', beacon));
  const admission = host.admit(scope, 'fixture-left', now + 5000);
  const { result: { memberId } } = await client.request('join', { ...beacon, admission }, scope);
  const { result: { offerId } } = await admin.request('offer', { memberId, seatId: 'L', expiresAtMs: now + 5000 }, scope);
  const { result: authority } = await client.request('claim', { offerId });
  await client.request('snapshot', {});
  f.room = {
    get client() { return client; },
    close: () => admin.request('close', {}),
    effects: () => game.effects(), report: id => game.report(id),
    async next() { now = game.nextWake(); await host.advance(scope); },
    async freePlay() {
      const { result: { revision } } = await client.request('snapshot', {});
      const { result: { submissionId } } = await client.request('action', { ...authority, revision, key: `free-${revision}`, choice: 'hold' });
      game.report(submissionId);
      return host.reconcile(scope, submissionId);
    },
  };
  const approval = { version: SERVICE_VERSION, source: 'synthetic-offline', network: 'bagle-metering-offline', asset: 'test-stroop',
    ...scope, epoch: 'controlled', allocationId: sdk?.pins.channel ?? 'allocation', fundingId: sdk?.pins.currency ?? 'funding',
    playerId: memberId, sponsorId: sdk?.sponsorId ?? 'sponsor', providerId: 'controlled-text', recipientId: sdk?.pins.recipient ?? 'recipient',
    returnRecipientId: sdk?.pins.funder ?? 'funder', capStroops: '100', expiresAt: 100_000, decisions, grants,
    catalogRatesUsd: { input: '0.01', cacheRead: '0.001', cacheWrite: '0.003', output: '0.03' },
    service: { mode: sdk ? 'local-sdk-wasm' : 'synthetic-not-mpp', ...authority, servedModel: 'bounded-v1',
      services: { agentService: { quantity: '1', rate: '0.15' }, bundledCompute: null,
        bagleFee: { quantity: '1', rate: '0.01' }, conversion: null } } };
  let approvedDigest;
  function open() {
    registry = openServiceRegistry(join(directory, 'meter.sqlite'));
    approvedDigest ??= meteringApprovalDigest(registry.id, approval);
    f.service = registry.openService({ approval, approvedDigest }, f.roles, clock, { host, client, connect(meter) {
      f.meter = meter;
      return f.channel = sdk?.connect({ path: join(directory, 'channel.sqlite'), meter, principals: f.roles,
        registryId: registry.id, approval });
    } });
  }
  open();
  if (fund) {
    if (sdk) await f.channel.fund(sponsor);
    else f.meter.fund(sponsor);
  }
  f.restart = async () => {
    await shutdown();
    openRoom();
    await host.restore(scope);
    await client.request('resume', { ...beacon, memberId, after: null }, scope);
    open();
  };
  f.consent = ({ grantId }) => {
    f.service.consent(sponsor, grantId);
    f.service.consent(player, grantId);
  };
  f.measure = async request => {
    const step = await f.service.issue(operator, request);
    f.service.observe(provider, step, delta(step));
    return step;
  };
  if (!sdk) f.confirm = step => {
    const intent = f.meter.beginAuthorization(signer, step);
    f.meter.checkAuthorization(signer, intent);
    const observation = { authorizationId: intent.authorizationId, evidenceId: `fixture-${step.stepId}`, result: 'confirmed' };
    f.meter.recordAuthorization(observer, intent, observation);
    f.meter.reconcileAuthorization(operator, intent, observation);
  };
  return f;
}
