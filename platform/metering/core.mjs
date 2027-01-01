import { createHash, randomUUID } from 'node:crypto';
import { amount, exact, insist, measurement, opaque, tariff, validCatalog } from './pricing.mjs';
import { openStore } from './registry.mjs';

export { TARIFF } from './pricing.mjs';
export const METERING_VERSION = 'bagle/service-metering/v1';
const SOURCE = 'synthetic-offline';
const ROLES = ['owner', 'creator', 'sponsor', 'player', 'operator', 'provider', 'signer', 'observer', 'auditor'];
const SCOPE = ['projectId', 'buildId', 'roomId', 'epoch', 'allocationId', 'fundingId',
  'sponsorId', 'playerId', 'providerId', 'recipientId', 'returnRecipientId'];
const REQUEST = ['grantId', 'decisionId', 'generation', 'chunkId', 'sequence', 'previousAuthorizationId'];
const time = value => Number.isSafeInteger(value) && value > 0;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const matches = (actual, expected) => exact(actual, Object.keys(expected)) &&
  Object.entries(expected).every(([key, value]) => actual[key] === value);
const hexId = value => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);

export function meteringApprovalDigest(registryId, approval) {
  insist(opaque(registryId), 'A pinned metering registry ID is required.');
  return digest([METERING_VERSION, registryId, approval]);
}

export function reviewed(approval, service) {
  insist(exact(approval, ['version', 'source', 'network', 'asset', ...SCOPE, 'capStroops', 'expiresAt', 'catalogRatesUsd', 'decisions', 'grants',
    ...(service ? ['service'] : [])]) &&
    approval.version === (service?.version ?? METERING_VERSION) && approval.source === SOURCE && approval.network === 'bagle-metering-offline' &&
    approval.asset === 'test-stroop' && SCOPE.every(field => opaque(approval[field])) &&
    new Set([approval.sponsorId, approval.playerId, approval.providerId, approval.recipientId, approval.returnRecipientId]).size === 5 &&
    amount(approval.capStroops) && approval.capStroops !== '0' && time(approval.expiresAt) && validCatalog(approval.catalogRatesUsd) &&
    Array.isArray(approval.decisions) && approval.decisions.length > 0 && Array.isArray(approval.grants) && approval.grants.length > 0,
  'Invalid offline metering approval.');
  const cap = BigInt(approval.capStroops);
  const decisions = new Map(), generations = new Set();
  for (const decision of approval.decisions) {
    insist(exact(decision, ['decisionId', 'generation', 'chunks']) && opaque(decision.decisionId) && !decisions.has(decision.decisionId) &&
      opaque(decision.generation) && !generations.has(decision.generation) && Array.isArray(decision.chunks) && decision.chunks.length > 0,
    'Invalid or duplicate reviewed decision or generation.');
    decisions.set(decision.decisionId, decision);
    generations.add(decision.generation);
    const chunks = new Set();
    for (const chunk of decision.chunks) {
      insist(exact(chunk, ['chunkId', 'maximumPromptTokens', 'maximumOutputTokens']) && opaque(chunk.chunkId) && !chunks.has(chunk.chunkId) &&
        amount(chunk.maximumPromptTokens) && amount(chunk.maximumOutputTokens), 'Invalid or duplicate reviewed chunk.');
      const bound = tariff(chunk.maximumPromptTokens, chunk.maximumOutputTokens);
      insist(bound > 0n && bound <= cap, 'Reviewed chunk is outside the allocation cap.');
      chunks.add(chunk.chunkId);
    }
  }
  const grants = new Map();
  for (const grant of approval.grants) {
    insist(exact(grant, ['grantId', 'decisionId', 'expiresAt']) && opaque(grant.grantId) && !grants.has(grant.grantId) &&
      decisions.has(grant.decisionId) && time(grant.expiresAt) && grant.expiresAt <= approval.expiresAt, 'Invalid or duplicate reviewed grant.');
    grants.set(grant.grantId, grant);
  }
  service?.validate(approval);
  return { cap, decisions, grants };
}

export function openRegistry(path, service) {
  const store = openStore(path);
  const registry = { id: store.id, close: store.close };
  if (service) {
    registry.openService = (review, principals, clock, ports) => openAllocation(store, review, principals, clock, service, ports);
  } else {
    registry.openAllocation = (review, principals, clock) => openAllocation(store, review, principals, clock);
  }
  return Object.freeze(registry);
}

function openAllocation({ id, sql, exec, transact, read }, { approval: terms, approvedDigest }, principals, clock, service, ports) {
  const approval = JSON.parse(JSON.stringify(terms));
  insist(meteringApprovalDigest(id, approval) === approvedDigest, 'Exact registry-bound metering approval required.');
  const { cap, decisions, grants } = reviewed(approval, service);
  insist(exact(principals, ROLES) && ROLES.every(role => object(principals[role])) &&
    new Set(Object.values(principals)).size === ROLES.length && typeof clock === 'function',
  'Separated metering principals and a trusted clock are required.');
  const actors = { ...principals };
  const { allocationId, fundingId, providerId, expiresAt, catalogRatesUsd } = approval;
  const state = () => sql('SELECT * FROM meter_allocation_v1 WHERE id = ?').get(allocationId);
  transact(() => {
    service?.prepare(sql, exec);
    sql('INSERT OR IGNORE INTO meter_allocation_v1 (id, approval, funding_id) VALUES (?, ?, ?)').run(allocationId, approvedDigest, fundingId);
    insist(state()?.approval === approvedDigest, 'Allocation or funding already belongs to another approval.');
  });

  function allowed(actor, ...roles) {
    insist(roles.some(role => actors[role] === actor), 'Metering role required.');
  }

  function readClock(status) {
    const now = clock();
    insist(time(now) && now >= status.at, 'Metering clock reset or invalid time.');
    return now;
  }

  function inspect(run) {
    return read(() => {
      const status = state();
      return run(status, readClock(status));
    });
  }

  function advanceClock(status) {
    const now = readClock(status);
    if (now !== status.at) {
      sql('UPDATE meter_allocation_v1 SET at = ? WHERE id = ?').run(now, allocationId);
      sql(`UPDATE meter_step_v1 SET phase = 'void' WHERE allocation = ? AND expires_at <= ? AND phase IN ('reserved', 'measured')`)
        .run(allocationId, now);
      sql('DELETE FROM meter_continuation_v1 WHERE allocation = ? AND expires_at <= ?').run(allocationId, now);
    }
    return now;
  }

  function current(run) {
    let denial;
    const result = transact(() => {
      const status = state();
      const now = advanceClock(status);
      // A refused action must not erase the observed expiry or allow a later clock rewind.
      exec('SAVEPOINT meter_action');
      try {
        const value = run(status, now);
        exec('RELEASE meter_action');
        return value;
      } catch (error) {
        exec('ROLLBACK TO meter_action; RELEASE meter_action');
        denial = error;
      }
    });
    if (denial) throw denial;
    return result;
  }

  const checkActive = (status, now, expiration = expiresAt) => {
    insist(!status.stopped, 'Metering has stopped.');
    insist(now < expiration, 'Metering authority expired.');
  };
  const unresolved = () => sql(`SELECT phase FROM meter_step_v1 WHERE allocation = ? AND
    phase IN ('issued', 'measured', 'authorization-unknown') LIMIT 1`).get(allocationId)?.phase;
  const releaseContinuation = decision => sql('DELETE FROM meter_continuation_v1 WHERE allocation = ? AND decision = ?')
    .run(allocationId, decision);
  const held = () => {
    let sum = 0n;
    for (const row of sql(`SELECT amount FROM meter_step_v1 WHERE allocation = ? AND
      phase IN ('reserved', 'issued', 'measured', 'authorization-unknown')
      UNION ALL SELECT amount FROM meter_continuation_v1 WHERE allocation = ?`).iterate(allocationId, allocationId)) {
      sum += BigInt(row.amount);
    }
    return sum;
  };
  const stepBySequence = (decision, sequence) => sql(`SELECT * FROM meter_step_v1 WHERE allocation = ? AND decision = ? AND sequence = ?`)
    .get(allocationId, decision, sequence);

  function boundStep(value) {
    const row = hexId(value?.stepId) && sql('SELECT * FROM meter_step_v1 WHERE allocation = ? AND step_id = ?').get(allocationId, value.stepId);
    insist(row && matches(value, JSON.parse(row.step)), 'Step binding is missing or substituted.');
    return row;
  }

  function evidence(value) {
    insist(opaque(value) && sql('INSERT OR IGNORE INTO meter_evidence_v1 VALUES (?)').run(value).changes === 1,
      'Evidence ID is missing or reused.');
  }

  function recorded(kind, subject) {
    return sql(`SELECT id, binding, consumed FROM meter_observation_v1 WHERE allocation = ? AND kind = ? AND subject = ?`)
      .get(allocationId, kind, subject);
  }

  function record(evidenceId, kind, subject, binding) {
    const previous = recorded(kind, subject);
    if (previous) {
      insist(!previous.consumed && previous.id === evidenceId && previous.binding === binding,
        'A different independent observation was already recorded or the evidence was consumed.');
      return;
    }
    evidence(evidenceId);
    sql(`INSERT INTO meter_observation_v1 (id, allocation, kind, subject, binding) VALUES (?, ?, ?, ?, ?)`)
      .run(evidenceId, allocationId, kind, subject, binding);
  }

  function consume(evidenceId, kind, subject, binding) {
    insist(opaque(evidenceId) && sql(`UPDATE meter_observation_v1 SET consumed = 1
      WHERE id = ? AND allocation = ? AND kind = ? AND subject = ? AND binding = ? AND consumed = 0`)
      .run(evidenceId, allocationId, kind, subject, binding).changes === 1, 'Matching independent observation required; evidence cannot be reused.');
  }

  function fund(actor) {
    allowed(actor, 'sponsor');
    current((status, now) => {
      checkActive(status, now);
      insist(!status.funded, 'Allocation is already funded.');
      sql('UPDATE meter_allocation_v1 SET funded = 1 WHERE id = ?').run(allocationId);
    });
  }

  function consent(actor, grantId) {
    allowed(actor, 'sponsor', 'player');
    const grant = grants.get(grantId);
    insist(grant, 'Unknown reviewed metering grant.');
    const role = actor === actors.sponsor ? 'sponsor' : 'player';
    current((status, now) => {
      checkActive(status, now, grant.expiresAt);
      sql('INSERT OR IGNORE INTO meter_grant_v1 (allocation, id) VALUES (?, ?)').run(allocationId, grantId);
      insist(sql(`UPDATE meter_grant_v1 SET ${role} = 1 WHERE allocation = ? AND id = ? AND ${role} = 0`)
        .run(allocationId, grantId).changes === 1, 'Consent already recorded.');
    });
  }

  function reserve(actor, request) {
    allowed(actor, 'operator');
    insist(exact(request, REQUEST) && time(request.sequence), 'Exact reviewed chunk request required.');
    const { grantId, decisionId, generation, chunkId, sequence, previousAuthorizationId } = request;
    const grant = grants.get(grantId), decision = decisions.get(decisionId), chunk = decision?.chunks[sequence - 1];
    insist(grant?.decisionId === decisionId && decision?.generation === generation && chunk?.chunkId === chunkId && chunk,
      'Substituted grant, decision, generation, chunk or sequence.');
    return current((status, now) => {
      checkActive(status, now, grant.expiresAt);
      insist(status.funded, 'Synthetic funding is required.');
      const consented = sql('SELECT sponsor, player FROM meter_grant_v1 WHERE allocation = ? AND id = ?').get(allocationId, grantId);
      insist(consented?.sponsor && consented.player, 'Separate sponsor and player consent is required.');
      if (sequence === 1) {
        insist(previousAuthorizationId === null, 'An initial chunk cannot reference a continuation.');
      } else {
        const prior = stepBySequence(decisionId, sequence - 1);
        insist(prior?.phase === 'authorized' && prior.grant_id === grantId && prior.step_id === previousAuthorizationId,
          'A continuation requires the preceding authorization in the same decision, generation and grant.');
      }
      // Omit grant, generation, allocation and destination from the obligation identity to prevent aliases from reusing it.
      const claim = JSON.stringify([approval.projectId, approval.buildId, approval.roomId, approval.epoch, decisionId, sequence]);
      insist(!sql('SELECT 1 FROM meter_step_v1 WHERE claim = ?').get(claim), 'Chunk obligation already claimed.');
      if (service) insist(!unresolved(), 'An unresolved step or authorization fences service dispatch.');
      const reservation = tariff(chunk.maximumPromptTokens, chunk.maximumOutputTokens);
      const continuation = sequence > 1 && sql(`SELECT amount FROM meter_continuation_v1 WHERE allocation = ? AND decision = ? AND grant_id = ?`)
        .get(allocationId, decisionId, grantId);
      if (continuation) {
        // Transfer only this chunk's bound. Any later chunks stay held until their own reserve.
        const remainder = BigInt(continuation.amount) - reservation;
        if (remainder === 0n) releaseContinuation(decisionId);
        else sql('UPDATE meter_continuation_v1 SET amount = ? WHERE allocation = ? AND decision = ?')
          .run(String(remainder), allocationId, decisionId);
      } else {
        insist(BigInt(status.authorized) + held() + reservation <= cap, 'Chunk reservation exceeds the allocation cap.');
      }
      const step = { approvalDigest: approvedDigest, allocationId, stepId: randomUUID().replaceAll('-', ''), grantId, decisionId,
        generation, chunkId, sequence, previousAuthorizationId, maximumPromptTokens: chunk.maximumPromptTokens,
        maximumOutputTokens: chunk.maximumOutputTokens };
      sql(`INSERT INTO meter_step_v1 (allocation, decision, sequence, grant_id, expires_at, claim, step_id, step, amount)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(allocationId, decisionId, sequence, grantId, grant.expiresAt, claim, step.stepId,
        JSON.stringify(step), String(reservation));
      return step;
    });
  }

  function dispatchStep(actor, step) {
    allowed(actor, 'operator');
    return current((status, now) => {
      const row = boundStep(step);
      checkActive(status, now, row.expires_at);
      insist(row.phase === 'reserved', 'Step is not reserved or was already dispatched.');
      insist(!unresolved(), 'An unresolved step or authorization fences service dispatch.');
      // A lost reply leaves an issued step, never permission to release the same service again.
      sql("UPDATE meter_step_v1 SET phase = 'issued' WHERE step_id = ?").run(row.step_id);
      return JSON.parse(row.step);
    });
  }

  function holdContinuation(actor, issuedInitialStep) {
    allowed(actor, 'operator');
    return current((status, now) => {
      const row = boundStep(issuedInitialStep);
      checkActive(status, now, row.expires_at);
      insist(row.sequence === 1 && row.phase === 'issued', 'A still-issued initial step is required to hold continuation.');
      insist(!recorded('discard', row.step_id), 'The independent discard observation already fenced this issued step.');
      const { chunks } = decisions.get(row.decision);
      insist(chunks.length > 1, 'No reviewed continuation to hold.');
      let remaining = 0n;
      for (let index = 1; index < chunks.length; index++) {
        const { maximumPromptTokens, maximumOutputTokens } = chunks[index];
        remaining += tariff(maximumPromptTokens, maximumOutputTokens);
      }
      const amount = String(remaining);
      insist(sql(`INSERT OR IGNORE INTO meter_continuation_v1 (allocation, decision, grant_id, expires_at, amount)
        VALUES (?, ?, ?, ?, ?)`).run(allocationId, row.decision, row.grant_id, row.expires_at, amount).changes === 1,
      'Continuation is already held.');
      insist(BigInt(status.authorized) + held() <= cap, 'Continuation reservation exceeds the allocation cap.');
      return amount;
    });
  }

  function observe(actor, step, report, result, actionKey) {
    allowed(actor, 'provider');
    return current((status, now) => {
      const row = boundStep(step);
      checkActive(status, now, row.expires_at);
      insist(row.phase === 'issued', 'Only a still-issued step accepts one provider observation.');
      insist(!recorded('discard', row.step_id), 'The independent discard observation already fenced this issued step.');
      const observed = measurement(JSON.parse(row.step), providerId, catalogRatesUsd, report);
      evidence(observed.evidenceId);
      service?.bindResult(sql, step, observed, report, result, actionKey);
      sql("UPDATE meter_step_v1 SET phase = 'measured', amount = ?, measurement = ? WHERE step_id = ?")
        .run(observed.tariffStroops, JSON.stringify(observed), row.step_id);
      return observed;
    });
  }

  function issuedStep(step) {
    const row = boundStep(step);
    insist(row.phase === 'issued', 'Only an unresolved issued step can be discarded independently.');
    return row;
  }

  function recordDiscard(actor, step, evidenceId) {
    allowed(actor, 'observer');
    transact(() => {
      const { step_id: stepId } = issuedStep(step);
      record(evidenceId, 'discard', stepId, 'fenced');
    });
  }

  function discardStep(actor, step, evidenceId) {
    allowed(actor, 'operator');
    current(() => {
      const { step_id: stepId, decision } = issuedStep(step);
      consume(evidenceId, 'discard', stepId, 'fenced');
      sql("UPDATE meter_step_v1 SET phase = 'discarded', discard_evidence = ? WHERE step_id = ?").run(evidenceId, stepId);
      releaseContinuation(decision);
    });
  }

  function beginAuthorization(actor, step) {
    allowed(actor, 'signer');
    return current((status, now) => {
      const row = boundStep(step);
      checkActive(status, now, row.expires_at);
      insist(unresolved() !== 'authorization-unknown', 'An unresolved authorization fences further handoffs.');
      insist(row.phase === 'measured', 'A new verified measurement is required for an authorization handoff.');
      const cumulative = BigInt(status.authorized) + BigInt(row.amount);
      insist(cumulative <= cap, 'Cumulative authorization exceeds the allocation cap.');
      const observed = JSON.parse(row.measurement);
      const intent = { ...JSON.parse(row.step), authorizationId: row.step_id, authorizationSequence: status.handoffs + 1,
        measurementId: observed.evidenceId, incrementStroops: row.amount, previousCumulativeStroops: status.authorized,
        cumulativeStroops: String(cumulative) };
      // This is public challenge input, not a signature. A lost reply is an unknown, not permission to resend.
      sql('UPDATE meter_allocation_v1 SET handoffs = ? WHERE id = ?').run(intent.authorizationSequence, allocationId);
      sql("UPDATE meter_step_v1 SET phase = 'authorization-unknown', intent = ? WHERE step_id = ?")
        .run(JSON.stringify(intent), row.step_id);
      return intent;
    });
  }

  function pendingIntent(intent) {
    const row = hexId(intent?.stepId) && sql(`SELECT intent, phase, expires_at, authorization_checked FROM meter_step_v1
      WHERE allocation = ? AND step_id = ?`).get(allocationId, intent.stepId);
    const pending = row?.intent && JSON.parse(row.intent);
    insist(pending && matches(intent, pending), 'Authorization binding mismatch.');
    insist(row.phase === 'authorization-unknown', 'Only an unknown authorization is pending.');
    return { row, pending };
  }

  function checkAuthorization(actor, intent) {
    allowed(actor, 'signer');
    current((status, now) => {
      const { row, pending } = pendingIntent(intent);
      checkActive(status, now, row.expires_at);
      insist(!row.authorization_checked && !recorded('authorization', pending.authorizationId),
        'Authorization sign gate already used or independently observed.');
      // Consume the pre-sign gate before handing control back to the synchronous signer.
      sql('UPDATE meter_step_v1 SET authorization_checked = 1 WHERE step_id = ?').run(pending.stepId);
    });
  }

  function pendingAuthorization(intent, result) {
    const { row, pending } = pendingIntent(intent);
    insist(exact(result, ['authorizationId', 'result', 'evidenceId']) &&
      result.authorizationId === pending.authorizationId && ['confirmed', 'absent'].includes(result.result), 'Authorization outcome mismatch.');
    insist(result.result === 'absent' || row.authorization_checked, 'A confirmed authorization requires the final sign gate.');
    return pending;
  }

  function recordAuthorization(actor, intent, result) {
    allowed(actor, 'observer');
    transact(() => {
      const pending = pendingAuthorization(intent, result);
      record(result.evidenceId, 'authorization', pending.authorizationId, result.result);
    });
  }

  function reconcileAuthorization(actor, intent, result) {
    allowed(actor, 'operator');
    current(() => {
      const pending = pendingAuthorization(intent, result);
      consume(result.evidenceId, 'authorization', pending.authorizationId, result.result);
      const confirmed = result.result === 'confirmed';
      sql('UPDATE meter_step_v1 SET phase = ?, authorization_evidence = ? WHERE step_id = ?')
        .run(confirmed ? 'authorized' : 'absent', result.evidenceId, pending.stepId);
      if (confirmed) {
        sql('UPDATE meter_allocation_v1 SET authorized = ?, last_authorization = ? WHERE id = ?')
          .run(pending.cumulativeStroops, pending.authorizationId, allocationId);
      } else {
        releaseContinuation(pending.decisionId);
      }
    });
  }

  function stop(actor) {
    allowed(actor, 'owner', 'creator', 'sponsor', 'player', 'operator');
    transact(() => {
      sql('UPDATE meter_allocation_v1 SET stopped = 1 WHERE id = ?').run(allocationId);
      sql("UPDATE meter_step_v1 SET phase = 'void' WHERE allocation = ? AND phase IN ('reserved', 'measured')").run(allocationId);
      sql('DELETE FROM meter_continuation_v1 WHERE allocation = ?').run(allocationId);
    });
  }

  function closeBinding(observation) {
    const status = state();
    insist(status.paid === null, 'Allocation is already closed.');
    insist(status.funded && status.stopped && !unresolved(), 'Close requires stopped funded service with no unresolved exposure.');
    insist(matches(observation, { approvalDigest: approvedDigest, allocationId, recipientId: approval.recipientId,
      finalAuthorizationId: status.last_authorization, paidStroops: status.authorized, evidenceId: observation?.evidenceId }),
    'Synthetic close does not match the highest authorization and pinned recipient.');
    return JSON.stringify([status.authorized, status.last_authorization]);
  }

  function recordClose(actor, observation) {
    allowed(actor, 'observer');
    transact(() => record(observation?.evidenceId, 'close', allocationId, closeBinding(observation)));
  }

  function reconcileClose(actor, observation) {
    allowed(actor, 'operator');
    transact(() => {
      consume(observation?.evidenceId, 'close', allocationId, closeBinding(observation));
      sql('UPDATE meter_allocation_v1 SET paid = ?, close_evidence = ? WHERE id = ?')
        .run(observation.paidStroops, observation.evidenceId, allocationId);
    });
  }

  function returnBinding(observation) {
    const status = state();
    insist(status.returned === null, 'Unused allocation already returned.');
    insist(status.paid !== null, 'Independent close observation required before reconciling unused return.');
    const remainder = String(cap - BigInt(status.paid));
    insist(matches(observation, { approvalDigest: approvedDigest, allocationId, recipientId: approval.returnRecipientId,
      closeEvidenceId: status.close_evidence, returnedStroops: remainder, evidenceId: observation?.evidenceId }),
    'Synthetic return does not match the confirmed close, unused amount or return recipient.');
    return JSON.stringify([remainder, status.close_evidence]);
  }

  function recordReturn(actor, observation) {
    allowed(actor, 'observer');
    transact(() => record(observation?.evidenceId, 'return', allocationId, returnBinding(observation)));
  }

  function reconcileReturn(actor, observation) {
    allowed(actor, 'operator');
    transact(() => {
      consume(observation?.evidenceId, 'return', allocationId, returnBinding(observation));
      sql('UPDATE meter_allocation_v1 SET returned = ?, return_evidence = ? WHERE id = ?')
        .run(observation.returnedStroops, observation.evidenceId, allocationId);
    });
  }

  function snapshot(actor, includeService) {
    allowed(actor, 'operator', 'owner', 'creator', 'sponsor', 'auditor');
    return read(() => {
      const status = state();
      let measured = 0n;
      const steps = [];
      for (const row of sql(`SELECT step, phase, measurement, intent, authorization_evidence, discard_evidence
        FROM meter_step_v1 WHERE allocation = ? ORDER BY decision, sequence`).iterate(allocationId)) {
        const observed = JSON.parse(row.measurement);
        if (observed) measured += BigInt(observed.tariffStroops);
        steps.push({ ...JSON.parse(row.step), phase: row.phase, measurement: observed, authorization: JSON.parse(row.intent),
          authorizationEvidenceId: row.authorization_evidence, discardEvidenceId: row.discard_evidence });
      }
      const book = { source: SOURCE, evidenceMode: 'synthetic-not-mpp', approvalDigest: approvedDigest, allocationId, fundingId,
        capStroops: approval.capStroops, fundedStroops: status.funded ? approval.capStroops : '0', stopped: !!status.stopped,
        heldStroops: String(held()), measuredStroops: String(measured), authorizedStroops: status.authorized,
        lastAuthorizationId: status.last_authorization, signedStroops: null, paidStroops: status.paid, returnedStroops: status.returned,
        closeEvidenceId: status.close_evidence, returnEvidenceId: status.return_evidence, steps };
      // A cut represents the last applied book time, not a new expiry decision.
      const holds = sql(`SELECT c.decision AS decisionId, c.grant_id AS grantId, c.expires_at AS expiresAt,
        s.step_id AS afterStepId, s.sequence + 1 AS nextSequence, c.amount AS heldStroops
        FROM meter_continuation_v1 c JOIN meter_step_v1 s ON s.allocation = c.allocation AND s.decision = c.decision
          AND s.sequence = (SELECT MAX(sequence) FROM meter_step_v1 WHERE allocation = c.allocation AND decision = c.decision)
        WHERE c.allocation = ? AND c.amount <> '0' ORDER BY c.decision`).all(allocationId);
      if (holds.length) book.continuations = { asOf: status.at, holds: holds.map(row => ({ ...row })) };
      return includeService ? includeService(book) : book;
    });
  }

  function checkChannelRoles({ signer, operator, observer, auditor }) {
    allowed(signer, 'signer');
    allowed(operator, 'operator');
    allowed(observer, 'observer');
    allowed(auditor, 'auditor');
  }

  const meter = Object.freeze({ checkChannelRoles, fund, consent, reserve, dispatchStep, holdContinuation, observe, beginAuthorization, checkAuthorization,
    recordDiscard, discardStep,
    recordAuthorization, reconcileAuthorization, recordClose, reconcileClose, recordReturn, reconcileReturn, stop,
    snapshot: actor => snapshot(actor) });
  return service ? service.bind({ meter, approval, actors, allowed, sql, current, inspect, transact, snapshot, boundStep, decisions, grants, ports }) : meter;
}
