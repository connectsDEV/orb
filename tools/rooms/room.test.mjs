import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openNative } from './native.mjs';
import { openRoom } from './room.mjs';
import { createGame } from '../../games/ship/game.mjs';
import { button } from '../../games/ship/public/deck.mjs';
import { loadPreset } from '../../games/ship/preset.mjs';
import { nativePath } from '../../games/ship/server.mjs';
import { CONFIG } from '../../games/ship/upstream/rules.mjs';
import { createSponsorship } from './sponsored.mjs';
import { fixture, response } from '../sponsor/fixture.mjs';

const { roster } = loadPreset(nativePath);

test('three independent seat leases drive a native task victory; replacement casts a vote on the unchanged ship', async (t) => {
  let now = 0;
  const clock = () => now,
    observed = [];
  // Fixed deal for the test: the pilot is the impostor. Every task must be done by an agent.
  const game = createGame({ roster, clock, random: () => 0.1 });
  const room = openRoom({
    roster,
    game,
    clock,
    controllers: openNative(nativePath),
    onConfirmed: (effect) => observed.push(effect),
  });
  t.after(() => room.close());
  async function until(ms) {
    while (now < ms) {
      now += 100;
      await room.tick();
    }
  }
  const act = (type, entry) =>
    room.dispatch({ type, phase: room.view().phase, round: room.view().round, ...entry });
  await until(4100);
  assert.equal(room.view().role, 'imp');
  assert.equal(room.inspect().filter((a) => a.effects > 0).length, 3);
  assert.equal(await act('move', button), true);
  const original = room.inspect().find((x) => x.seatId === 'beacon');
  assert.equal(await act('swap', { seatId: 'beacon' }), true);
  assert.equal(await act('swap', { seatId: 'pilot' }), false);
  await until(12100);
  assert.equal(await act('action', { id: 'button' }), true);
  assert.equal(room.view().phase, 'discuss');
  assert.equal(await act('action', { id: 'vote:moth' }), false);
  await until(24100);
  assert.equal(await act('action', { id: 'vote:skip' }), true);
  await until(24800);
  assert.equal(room.view().phase, 'eject');
  const vote = observed.find((e) => e.seatId === 'beacon' && e.kind === 'vote');
  assert.equal(vote.controller, 'rules');
  assert.ok(vote.generation > original.generation);
  assert.equal('summary' in room.view(), false);
  await until(160000);
  const result = room.view();
  assert.equal(result.result?.reason, 'tasks');
  assert.equal(result.progress.done, 12);
  assert.equal(result.summary.humanActions, 2);
  assert.equal(new Set(observed.map((e) => e.submissionId)).size, observed.length);
  assert.equal(
    result.summary.agents.every((p) => p.effects > 0),
    true,
  );
  assert.equal(await act('swap', { seatId: 'beacon' }), false);
});

test('closing a room while a proposal is in flight cancels its effect', async () => {
  let time = 0;
  const clock = () => time;
  const game = createGame({ roster, clock, random: () => 0.93 });
  const controller = openNative(nativePath);
  const room = openRoom({ game, controllers: controller, roster, clock });
  time = 4000;
  const pending = room.tick();
  room.close();
  await pending;
  assert.ok(room.inspect().every((seat) => seat.effects === 0));
  assert.equal(await room.dispatch({ type: 'action', phase: 'play', round: 0, id: 'button' }), false);
});

for (const mode of ['confirmed', 'interrupted', 'provider-timeout', 'late-vote']) {
  test(`controlled sponsorship through the game and native acknowledgment: ${mode}`, async (t) => {
    const interrupt = mode === 'interrupted';
    const timeout = mode === 'provider-timeout';
    const { meter, calls } = await fixture(
      t,
      (res, n) => {
        if (timeout) return;
        response(res, n, {
          choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '1' } }],
        });
      },
      { capStroops: '300', otari: { maximumPromptTokens: 190, timeoutMs: timeout ? 120 : 2000 } },
    );
    // The external signer and chain are not exercised here. Hand the real meter its
    // matching acknowledgment at that boundary; no keys, credentials or network funds.
    const channel = {
      status: () => ({
        phase: 'active',
        releaseId: meter.sessionId,
        capStroops: '300',
        authorizedStroops: meter.snapshot().authorizedStroops,
      }),
      request: (current) => current.beginAuthorization(),
      accept(current, pair) {
        assert.equal(current.acknowledgeAuthorization(pair), 'acknowledged');
        return this.status();
      },
    };
    const offer = createSponsorship({
      name: 'Test allocation',
      seatId: 'moth',
      meter,
      channel,
      runId: meter.sessionId,
      expiresAt: Date.now() + 15000,
      authorize: async (pair) => pair,
    });
    const sponsor = offer.claim({ fallback: timeout ? 'local' : 'idle', consent: true });
    let now = 0;
    const clock = () => now;
    const game = createGame({ roster, clock, random: () => 0.1 });
    const effects = [];
    const room = openRoom({
      game,
      roster,
      sponsor,
      clock,
      controllers: openNative(nativePath),
      onConfirmed: (effect) => effects.push(effect),
    });
    t.after(() => room.close());
    const advance = async (ms) => {
      while (now < ms) {
        now += 100;
        await room.tick();
      }
    };
    await advance(4000);
    assert.ok(await room.dispatch({ type: 'move', ...button, phase: 'play', round: 0 }));
    await advance(12100);
    assert.ok(await room.dispatch({ type: 'action', id: 'button', phase: 'play', round: 0 }));
    assert.ok(await room.dispatch({ type: 'say', text: 'do not disclose this line', phase: 'discuss', round: 1 }));
    if (interrupt) assert.ok(await room.dispatch({ type: 'stop' }));
    if (mode === 'late-vote') {
      // Miss the first eligible vote tick, leaving too little time for an external action.
      now = 48800;
      await room.tick();
    } else await advance(25500);
    const ballot = effects.find((e) => e.seatId === 'moth' && e.kind === 'vote');
    const summary = room.view();
    assert.equal(summary.phase, 'vote');
    assert.ok(summary.runtime.every((r) => r.controller === 'local'));
    assert.equal(JSON.stringify(summary.sponsor).includes('moth'), false);
    assert.equal(summary.sponsor.paidStroops, null);
    assert.ok(summary.roster.filter((s) => s.ai).every((s) => !('voted' in s)));
    assert.equal(summary.sponsor.providerUsd, null);
    if (timeout) {
      assert.equal(calls.length, 1);
      assert.equal(ballot.controller, 'local');
      assert.equal(summary.sponsor.authorizedStroops, '0');
      assert.equal(summary.sponsor.stopped, true);
      assert.deepEqual(sponsor.evidence().operator.actions, []);
      assert.ok(await room.dispatch({ type: 'action', phase: 'vote', round: 1, id: 'vote:skip' }));
      await advance(now + CONFIG.ejectMs + CONFIG.introMs + 100);
      assert.equal(room.view().phase, 'play');
      assert.equal(calls.length, 1);
    } else if (interrupt || mode === 'late-vote') {
      assert.equal(ballot, undefined);
      assert.equal(summary.sponsor.authorizedStroops, '0');
      assert.equal(calls.length, 0);
      assert.ok(await room.dispatch({ type: 'action', phase: 'vote', round: 1, id: 'vote:skip' }));
      await advance(49500);
      assert.equal(room.view().phase, 'eject');
    } else {
      assert.equal(calls.length, 1);
      assert.doesNotMatch(JSON.stringify(calls[0].body), /disclose|pilot|moth|witness|beacon|tess/i);
      assert.equal(ballot.controller, 'external');
      const { operator } = sponsor.evidence();
      assert.equal(operator.actions[0].actionId, ballot.submissionId.replaceAll('-', ''));
      assert.equal(operator.actions[0].receiptId, operator.receipts[0].receiptId);
      assert.equal(operator.actions[0].decisionId, operator.attempts[0].decisionId);
      assert.equal(summary.sponsor.authorizedStroops, '37');
      assert.ok(await room.dispatch({ type: 'stop' }));
      assert.equal(room.view().sponsor.authorizedStroops, '37');
      assert.equal(room.view().sponsor.stopped, true);
    }
  });
}
