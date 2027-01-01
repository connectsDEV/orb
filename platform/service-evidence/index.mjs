import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { RoomError } from '../room/client.mjs';
import { openRegistry, reviewed } from '../metering/core.mjs';
import { exact, insist, opaque, tariff, TARIFF } from '../metering/pricing.mjs';
import { positive, validUsd, validatePricing } from '../sponsor/accounting.mjs';
import { fingerprint, project, reportId, SERVICE_VERSION, refusals } from './projection.mjs';

export { SERVICE_VERSION };

// Install the checkout-only delivery journal in the allocation transaction.
// Earlier v2 databases constrained disposition to the original refusal set.
function prepare(sql, exec) {
  const previous = sql("SELECT sql FROM sqlite_schema WHERE type='table' AND name='meter_delivery_v2'").get();
  if (previous?.sql.includes("'pending_effect'")) return;
  if (previous) exec('ALTER TABLE meter_delivery_v2 RENAME TO meter_delivery_previous');
  exec(`CREATE TABLE meter_delivery_v2 (
    step_id TEXT PRIMARY KEY REFERENCES meter_step_v1(step_id),
    action_key TEXT NOT NULL UNIQUE,
    disposition TEXT CHECK(disposition IN ('claimed','late','${refusals.join("','")}'))
  ) STRICT;`);
  if (previous) exec(`INSERT INTO meter_delivery_v2 SELECT step_id, action_key, disposition FROM meter_delivery_previous;
    DROP TABLE meter_delivery_previous;`);
}

function bindResult(sql, step, observed, report, result, actionKey) {
  insist(result && observed.evidenceId === reportId(step.stepId, observed.providerId, observed.usage, report.reportedChargesUsd, result),
    'Missing service result binding.');
  observed.result = result;
  if (result.choiceDigest) sql('INSERT INTO meter_delivery_v2 (step_id, action_key) VALUES(?,?)').run(step.stepId, actionKey);
}

const serviceAdapter = { version: SERVICE_VERSION, validate: validateService, prepare, bindResult, bind: bindService };
export const openServiceRegistry = path => openRegistry(path, serviceAdapter);
export const reviewService = approval => reviewed(approval, serviceAdapter);

function validateService({ service, decisions, catalogRatesUsd, capStroops }) {
  insist(exact(service, ['mode', 'seatId', 'generation', 'servedModel', 'services']) &&
    ['synthetic-not-mpp', 'local-sdk-wasm'].includes(service.mode) && opaque(service.seatId) && positive(service.generation) &&
    opaque(service.servedModel) && (service.mode !== 'local-sdk-wasm' || capStroops === '100'), 'Invalid local service terms.');
  validatePricing({ ...catalogRatesUsd, other: null }, service.services);
  for (const { decisionId, chunks } of decisions) {
    const revision = Number(decisionId.slice(service.seatId.length + 1));
    insist(positive(revision) && decisionId === `${service.seatId}:${revision}` && liability(chunks) <= BigInt(capStroops),
      'Decision must identify one reviewed seat and room revision within the cap.');
  }
}

const liability = chunks => chunks.reduce((sum, c) => sum + tariff(c.maximumPromptTokens, c.maximumOutputTokens), 0n);
const revisionOf = decisionId => Number(decisionId.slice(decisionId.lastIndexOf(':') + 1));

// Constructed only by the trusted operator at registry.openService. The room client
// is the joined participant's own session, not a principal from a request body.
function bindService({ meter, approval, actors, allowed, sql, current, inspect, transact, snapshot, boundStep, decisions, grants, ports }) {
  const { service, projectId, buildId, roomId, allocationId, playerId, providerId } = approval;
  const { seatId, generation, servedModel, mode } = service;
  const scope = { projectId, buildId, roomId };
  const { host, client } = ports;
  const joined = () => insist(client.memberId === playerId && isDeepStrictEqual(client.scope, scope), 'Wrong service session.');
  joined();
  const channel = ports.connect(meter);
  insist((mode === 'local-sdk-wasm') === !!channel, 'Wrong local channel mode.');
  const delivery = id => sql('SELECT disposition,action_key FROM meter_delivery_v2 WHERE step_id=?').get(id);
  const consents = () => sql('SELECT id,sponsor,player FROM meter_grant_v1 WHERE allocation=? ORDER BY id').all(allocationId)
    .map(row => ({ grantId: row.id, sponsor: !!row.sponsor, player: !!row.player }));

  function offer(actor, grantId) {
    allowed(actor, 'sponsor', 'player', 'operator');
    const grant = grants.get(grantId);
    insist(grant, 'Unknown service grant.');
    const { decisionId, expiresAt } = grant;
    const { chunks, generation: requestGeneration } = decisions.get(decisionId);
    return inspect((status, now) => ({ ...scope, seatId, generation, decisionId, requestGeneration, grantId,
      route: allocationId, providerId, servedModel, activity: 'choose-room-intent', tariff: TARIFF, expiresAt,
      maximumLiabilityStroops: String(liability(chunks)), capStroops: approval.capStroops,
      consent: consents().find(row => row.grantId === grantId) ?? { grantId, sponsor: false, player: false },
      stopped: !!status.stopped, expired: now >= expiresAt, funded: !!status.funded, canStop: true, freePlay: true, mode }));
  }

  async function issue(actor, request) {
    allowed(actor, 'operator');
    joined();
    const { result } = await client.request('snapshot', {}, scope);
    insist(result.authority?.seatId === seatId && result.authority.generation === generation && result.choices.length &&
      request.decisionId === `${seatId}:${result.revision}`, 'Stale service decision.');
    return meter.dispatchStep(actor, meter.reserve(actor, request));
  }

  function observe(actor, step, report) {
    allowed(actor, 'provider');
    const final = decisions.get(step.decisionId)?.chunks.length === step.sequence;
    insist(exact(report, ['stepId', 'providerId', 'servedModel', 'mode', 'usage', 'reportedChargesUsd', 'gatewayEstimateUsd', 'choice']) &&
      report.servedModel === servedModel && validUsd(report.gatewayEstimateUsd) &&
      (final ? opaque(report.choice) : report.choice === null), 'Invalid service report binding.');
    const { mode, providerId, stepId, usage, reportedChargesUsd, gatewayEstimateUsd, choice } = report;
    // Keep the one-time room key private. A public hash of just step and
    // choice would disclose the answer for a small action space.
    const key = final ? randomUUID() : null;
    const result = { servedModel, gatewayEstimateUsd, choiceDigest: final ? fingerprint([stepId, key, choice]) : null };
    const evidenceId = reportId(stepId, providerId, usage, reportedChargesUsd, result);
    return meter.observe(actor, step, { mode, providerId, stepId, usage, reportedChargesUsd, evidenceId }, result, key);
  }

  function effect(step, dispatch) {
    const { stepId, decisionId } = step;
    const revision = revisionOf(decisionId);
    const disposition = dispatch?.disposition ?? null;
    const observed = dispatch && host.evidenceByKey(scope, { memberId: playerId, seatId, generation, key: dispatch.action_key });
    if (observed) {
      insist(disposition === 'claimed' && isDeepStrictEqual(observed, { ...scope, memberId: playerId, seatId, generation,
        revision, submissionId: observed.submissionId, status: observed.status }), 'Substituted room event.');
    }
    return { ...scope, seatId, generation, revision, stepId, disposition,
      submissionId: observed?.submissionId ?? null, outcome: observed?.status ?? null };
  }

  async function reconcileEffect(actor, step) {
    allowed(actor, 'operator');
    const row = boundStep(step);
    const dispatch = delivery(row.step_id);
    insist(dispatch?.disposition === 'claimed', 'No outstanding room delivery.');
    const prior = effect(step, dispatch);
    if (prior.outcome === 'proposed') await host.reconcile(scope, prior.submissionId);
    const { outcome } = effect(step, dispatch);
    return outcome === 'applied' ? 'accepted' : outcome === 'rejected' ? 'rejected' : 'unknown';
  }

  async function deliver(actor, step, choice) {
    allowed(actor, 'operator');
    joined();
    const { stepId, decisionId } = step;
    // A client also holding the seat must not be able to pre-submit another
    // choice against a public measurement or authorization identifier.
    const key = current((status, now) => {
      const row = boundStep(step);
      const dispatch = delivery(stepId);
      insist(dispatch && opaque(choice) && JSON.parse(row.measurement)?.result.choiceDigest === fingerprint([stepId, dispatch.action_key, choice]),
        'Missing or substituted service result.');
      insist(!dispatch.disposition, 'Service result already claimed.');
      const late = status.stopped || now >= row.expires_at;
      insist(late || row.phase === 'authorized', 'Unconfirmed service authorization.');
      // Persist before the room handoff. Even a lost transport reply cannot release a second action.
      sql('UPDATE meter_delivery_v2 SET disposition=? WHERE step_id=?').run(late ? 'late' : 'claimed', stepId);
      return late ? null : dispatch.action_key;
    });
    if (key === null) return 'late';
    try {
      await client.request('action', { seatId, generation, revision: revisionOf(decisionId), key, choice }, scope);
    } catch (error) {
      if (!(error instanceof RoomError)) throw error;
      if (refusals.includes(error.code) && !effect(step, delivery(stepId)).submissionId) {
        transact(() => sql('UPDATE meter_delivery_v2 SET disposition=? WHERE step_id=?').run(error.code, stepId));
        return 'rejected';
      }
      // A transport failure is not a rejection. Recover by journal key only.
    }
    return reconcileEffect(actor, step);
  }

  function observations(book) {
    const { sponsorId, playerId, recipientId, returnRecipientId, ...terms } = approval;
    const roles = Object.fromEntries(Object.entries({ sponsorId, playerId, recipientId, returnRecipientId })
      .map(([name, value]) => [name, fingerprint([book.approvalDigest, value])]));
    const effects = book.steps.filter(step => step.measurement?.result.choiceDigest)
      .map(step => effect(step, delivery(step.stepId)));
    return structuredClone({ schema: SERVICE_VERSION, terms, roles, consents: consents(), book,
      channel: channel?.evidence(actors.auditor, book) ?? null, effects });
  }
  function read(actor) {
    allowed(actor, 'operator', 'sponsor');
    return project(snapshot(actor, observations), actor === actors.sponsor ? 'sponsor' : 'operator');
  }
  function exportEvidence(actor) {
    allowed(actor, 'operator');
    const source = snapshot(actor, observations);
    return { report: project(source, 'operator'), observations: source };
  }
  return Object.freeze({ offer, consent: meter.consent, stop: meter.stop, issue, observe, deliver, reconcileEffect, read, exportEvidence });
}
