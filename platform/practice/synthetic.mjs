// Host-side fixture only. As with the sponsor adapter itself, the capture and
// accounting tools stay in the trusted checkout, never in the consumer package.
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import { captureStep } from '../../tools/stellar/capture.mjs';
import { makeCaptureRpc } from '../../tools/stellar/fixtures/capture-rpc.mjs';
import { digest, openSponsorship } from '../sponsor/index.mjs';
import { offerSponsoredHandback } from '../sponsor/handoff.mjs';
import { reconcile } from '../sponsor/reconcile.mjs';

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
  const directory = join(process.platform === 'win32' ? parse(tmpdir()).root : tmpdir(), `bagle-practice-${randomUUID()}`);
  const operator = {};
  let adapter;
  async function close() {
    try { await adapter?.close(operator); } finally { rmSync(directory, { recursive: true, force: true }); }
  }
  try {
    adapter = openSponsorship({ directory, approval, approvedDigest: digest(approval) }, {
      roomHost, operator, sponsor: {}, verifyPlayer, seatClient, completeSynthetic,
      makeMessages: ({ publicState }) => [{ role: 'user', content: `Beacon position ${publicState.position}: push or hold` }],
      choose: text => text === 'hold' || text === 'push' ? text : null,
      authorizeFixture: async intent => intent,
    });
    adapter.credit(operator, captures['deposit-a'], captures['deposit-b']);
    for (const kind of ['release', 'open']) {
      adapter.prepare(operator, kind);
      adapter.observe(operator, kind, captures[kind]);
    }
    return { adapter, operator, offerSponsoredHandback, close,
      settle() {
        adapter.prepare(operator, 'close');
        adapter.observe(operator, 'close', captures.close);
        adapter.observe(operator, 'refund', captures.refund);
        const report = adapter.read(operator);
        const { charges, game } = reconcile(report, adapter.readEffects(operator));
        return { source: report.source, game, authorizedStroops: charges.authorizedStroops, refundedStroops: charges.refundStroops,
          providerInvoicesVerified: charges.providerInvoicesVerified,
          authorizations: report.increments.filter(row => row.status === 'acknowledged').length,
          attempts: report.attempts.map(row => ({ generation: row.generation, revision: row.revision, late: row.lateResult,
            status: row.effectStatus, submissionId: row.submissionId, syntheticUsage: row.usage, tariffStroops: row.tariffStroops })) };
      },
    };
  } catch (error) { await close(); throw error; }
}
