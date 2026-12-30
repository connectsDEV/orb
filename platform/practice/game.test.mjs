import assert from 'node:assert/strict';
import test from 'node:test';
import { runGamePractice } from '@bagle/practice/game';
import { listenLobby } from '../lobby/server.mjs';
import { createRoomClient } from '../room/client.mjs';
import { createRoomHost, listenLoopback } from '../room/node.mjs';
import { controls } from './controls.mjs';
import { binding, practiceLastLight, rehearsal } from './last-light.mjs';

const approve = grant => grant.id;
const run = options => practiceLastLight({ consent: approve, ...options });

const stoppedBoard = { lights: 1, active: 'Moon', winner: null };
const timeoutBoard = { lights: 3, active: 'Moon', winner: null };

test('Last Light confirms a pinned choice, one paired move and a human move after Stop in one lobby', async t => {
  const grants = [];
  const result = await run({ consent(grant) { grants.push(grant); return approve(grant); } });
  t.diagnostic(JSON.stringify(result));
  assert.equal(result.gameId, 'last-light');
  assert.deepEqual(result.initial, { lights: 7, active: 'Sun', winner: null });
  assert.deepEqual(result.effects.map(({ controller, status, board }) => [controller, status, board.lights]), [
    [rehearsal.policyRef, 'applied', 5], ['player-mcp', 'applied', 3], ['human', 'applied', 1],
  ]);
  assert.deepEqual(result.final, stoppedBoard);
  assert.deepEqual(result.lobbyStart, { roomId: result.roomId, memberId: result.lobbyEnd.memberId, seatId: 'Sun' });
  assert.deepEqual(result.lobbyEnd, result.lobbyStart);
  assert.deepEqual(result.refused, {
    illegal: 'illegal_choice', formerHolder: 'forbidden', wrongSeat: 'revoked', latePolicy: 'revoked',
    delegatedHuman: 'forbidden', lateAgent: 'revoked', staleRevision: 'stale',
  });
  assert.equal(new Set(result.effects.map(row => row.submissionId)).size, 3);
  assert.deepEqual(grants.map(grant => [grant.controller, grant.roomId, grant.seatId]), [
    [rehearsal.policyRef, result.roomId, 'Sun'], ['player-mcp', result.roomId, 'Sun'],
  ]);
  assert.notEqual(grants[0].id, grants[1].id);
  assert.equal(grants[1].generation, result.handoffs[1].generation);
  assert.deepEqual(result.handoffs.map(row => [row.from, row.to]), [
    ['human', rehearsal.policyRef], [rehearsal.policyRef, 'human'], ['human', 'player-mcp'], ['player-mcp', 'human'],
  ]);
  assert.ok(result.handoffs.every((row, i, rows) => i === 0 || row.generation > rows[i - 1].generation));
  assert.deepEqual(result.cost, { paidRequests: 0, authorizedStroops: '0', chargedStroops: '0' });
});

test('a game can resolve controller labels at seat claim without replacing lobby display names', async () => {
  const labels = new Map(binding.seats.map(seat => [seat.id, new Set()]));
  let roomId, timeline;
  async function inspectedLobby(options) {
    const lobby = await listenLobby(options);
    return { ...lobby, async close() {
      try { timeline = lobby.inspectRoom(roomId).timeline(); }
      finally { await lobby.close(); }
    } };
  }
  const definition = {
    ...binding.definition,
    exchange(context) {
      roomId = context.scope.roomId;
      const exchange = binding.definition.exchange(context);
      return request => {
        if (request.op === 'membership' && request.data.change === 'claim') {
          const { authority, memberId } = request.data;
          labels.get(authority.seatId).add(context.memberLabel(memberId));
        }
        return exchange(request);
      };
    },
  };
  const result = await runGamePractice({ ...controls, listenLobby: inspectedLobby, createRoomClient, createRoomHost, listenLoopback },
    { ...binding, definition }, { ...rehearsal, consent: approve });
  const refusals = timeline.filter(row => row.source === 'lobby');
  assert.equal(refusals.find(row => row.reason === 'forbidden').generation, null);
  assert.equal(refusals.find(row => row.reason === 'stale').generation, result.handoffs.at(-1).generation);
  assert.deepEqual(labels.get('Sun'), new Set(['Player', rehearsal.policyRef, 'player-mcp']));
  assert.deepEqual(labels.get('Moon'), new Set(['Bot Moon']));
});

test('an expired paired lease has no effect and the same human can take the open decision', async t => {
  const result = await run({ handback: 'timeout' });
  t.diagnostic(JSON.stringify(result));
  assert.equal(result.refused.lateAgent, 'expired');
  assert.deepEqual(result.effects.map(row => [row.controller, row.board.lights]), [[rehearsal.policyRef, 5], ['human', 3]]);
  assert.deepEqual(result.final, timeoutBoard);
  assert.deepEqual(result.lobbyEnd, result.lobbyStart);
  assert.ok(result.handoffs[3].generation > result.handoffs[2].generation);
  assert.deepEqual(result.cost, { paidRequests: 0, authorizedStroops: '0', chargedStroops: '0' });
});

test('a trusted local pin and fresh explicit consent are both required', async () => {
  await assert.rejects(run({ policyRef: 'last-light/take-two@latest' }), /Unsupported policy reference/);
  await assert.rejects(run({ consent: undefined }), { code: 'consent_required' });
  await assert.rejects(run({ consent: () => null }), { code: 'consent_required', message: /last-light\/take-two/ });
  let first;
  await assert.rejects(run({ consent(grant) { return first ??= grant.id; } }), { code: 'consent_required', message: /player-mcp/ });
});
