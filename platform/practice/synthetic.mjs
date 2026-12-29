// Host-side fixture only. As with the sponsor adapter itself, the capture and
// accounting tools stay in the trusted checkout, never in the consumer package.
import { rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import { captureStep } from '../../tools/stellar/capture.mjs';
import { makeCaptureRpc } from '../../tools/stellar/fixtures/capture-rpc.mjs';
import { digest, openSponsorship } from '../sponsor/index.mjs';
import { offerSponsoredHandback } from '../sponsor/handoff.mjs';
import { reconcile } from '../sponsor/reconcile.mjs';

export function practiceDirectory(roomId) {
  return join(process.platform === 'win32' ? parse(tmpdir()).root : tmpdir(), `bagle-practice-${digest(roomId)}`);
}

export async function openSynthetic({ scope, roomHost, verifyPlayer, seatClient, completeSynthetic }) {
  const { config, hashes, requestFor } = makeCaptureRpc({ settlement: 'separate' });
  const { pins, routes, allowedSources, depositStroops } = config;
  const captures = {}, stages = {};
  for (const [kind, hash] of Object.entries(hashes)) {
    captures[kind] = await captureStep(requestFor(kind), pins, kind, hash);
    stages[kind] = digest(captures[kind]);
  }
  const provider = 'synthetic-practice';
  const approval = { source: 'synthetic-offline', scope, funding: { pins, routes, allowedSources, depositStroops }, stages,
    expiresAt: Date.now() + 120_000, activity: 'choose-beacon-intent',
    otari: { port: 1, provider, servedModel: 'practice-v1', model: `${provider}:practice-v1`,
      maximumPromptTokens: 40, maximumOutputTokens: 3, framingTokens: 3, timeoutMs: 120_000 },
    catalog: { input: '0.000001', cacheRead: '0.0000005', cacheWrite: '0.000002', output: '0.000009', other: null },
    services: { agentService: { quantity: '1', rate: '0.15' }, bagleFee: { quantity: '1', rate: '0.01' },
      bundledCompute: null, conversion: null } };
  const directory = practiceDirectory(scope.roomId);
  const approvedDigest = digest(approval);
  const operator = {};
  let adapter, active = false, settled = false;
  function retain(name, value) {
    try { writeFileSync(join(directory, name), JSON.stringify(value), { flag: 'wx', mode: 0o600, flush: true }); }
    catch { throw new Error('Could not preserve private practice recovery inputs.'); }
  }
  async function close() {
    try {
      // The room is ephemeral: retain its observations before the host goes away.
      if (active) retain('evidence.json', { report: adapter.read(operator), effects: adapter.readEffects(operator) });
    } finally { await adapter?.close(operator); }
    if (settled) rmSync(directory, { recursive: true, force: true });
  }
  try {
    adapter = openSponsorship({ directory, approval, approvedDigest }, {
      roomHost, operator, sponsor: {}, verifyPlayer, seatClient, completeSynthetic,
      makeMessages: ({ publicState }) => [{ role: 'user', content: `Beacon position ${publicState.position}: push or hold` }],
      choose: text => text === 'hold' || text === 'push' ? text : null,
      authorizeFixture: async intent => intent,
    });
    retain('recovery.json', { approval, approvedDigest, captures });
    adapter.credit(operator, captures['deposit-a'], captures['deposit-b']);
    for (const kind of ['release', 'open']) {
      adapter.prepare(operator, kind);
      adapter.observe(operator, kind, captures[kind]);
    }
    active = true;
    return { adapter, operator, offerSponsoredHandback, close,
      settle() {
        adapter.prepare(operator, 'close');
        adapter.observe(operator, 'close', captures.close);
        adapter.observe(operator, 'refund', captures.refund);
        const report = adapter.read(operator);
        const { charges, game } = reconcile(report, adapter.readEffects(operator));
        settled = charges.phase === 'reconciled';
        return { source: report.source, game, authorizedStroops: charges.authorizedStroops, refundedStroops: charges.refundStroops,
          providerInvoicesVerified: charges.providerInvoicesVerified,
          authorizations: report.increments.filter(row => row.status === 'acknowledged').length,
          attempts: report.attempts.map(row => ({ generation: row.generation, revision: row.revision, late: row.lateResult,
            status: row.effectStatus, submissionId: row.submissionId, syntheticUsage: row.usage, tariffStroops: row.tariffStroops })) };
      },
    };
  } catch (error) { await close(); throw error; }
}
