import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openNative } from './native.mjs';
import { openRoom } from './room.mjs';
import { createGame } from '../../games/ship/game.mjs';
import { button, stations } from '../../games/ship/public/deck.mjs';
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

async function sponsoredRoom(t, { timeout = false, seatId = 'moth', random = 0.1, wrap = (native) => native } = {}) {
  const { meter, calls } = await fixture(
    t,
    (res, n, { body }) => {
      if (timeout) return;
      const prompt = body.messages[0].content;
      const mark = prompt.match(/Strike claim:([0-9])/);
      const content = mark?.[1] ?? prompt.match(/;([0-9])=skip/)?.[1] ?? '0';
      response(res, n, {
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }],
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
  const sponsorship = createSponsorship({
    name: 'Test allocation',
    seatId,
    meter,
    channel,
    runId: meter.sessionId,
    expiresAt: Date.now() + 15000,
    authorize: async (pair) => pair,
  });
  const { name: sponsorName, ...terms } = sponsorship.offer();
  const sponsor = sponsorship.claim({ ...terms, sponsorName, fallback: timeout ? 'local' : 'idle', consent: true });
  let now = 0;
  const clock = () => now;
  const game = createGame({ roster, clock, random: () => random });
  const effects = [];
  const room = openRoom({
    game,
    roster,
    sponsor,
    clock,
    controllers: wrap(openNative(nativePath)),
    onConfirmed: (effect) => effects.push(effect),
  });
  t.after(() => room.close());
  return { room, game, meter, calls, effects, time: (value) => (now = value) };
}

for (const mode of ['confirmed', 'interrupted', 'provider-timeout', 'late-vote']) {
  test(`controlled sponsorship through the game and native acknowledgment: ${mode}`, async (t) => {
    const interrupt = mode === 'interrupted';
    const timeout = mode === 'provider-timeout';
    const { room, meter, calls, effects, time } = await sponsoredRoom(t, { timeout });
    let now = 0;
    const advance = async (ms) => {
      while (now < ms) {
        now = time(now + 100);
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
      now = time(48800);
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
    assert.equal('ballotStatus' in summary.sponsor, false);
    assert.equal('receiptRef' in summary.sponsor, false);
    for (const { id } of roster.filter((seat) => seat.ai))
      assert.equal(await room.dispatch({ type: 'swap', seatId: id }), false);
    if (timeout) {
      assert.equal(calls.length, 1);
      assert.equal(ballot.controller, 'local');
      assert.equal(summary.sponsor.authorizedStroops, '0');
      assert.equal(summary.sponsor.stopped, true);
      assert.deepEqual(meter.evidence().operator.actions, []);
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
      assert.deepEqual(calls[0].body.messages, [
        { role: 'user', content: 'Emergency. Vote 1,2,3;4=skip. Strike claim:- (not proof). One digit; skip if unsure.' },
      ]);
      assert.equal(ballot.controller, 'external');
      const { operator } = meter.evidence();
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

for (const seatId of ['beacon', 'tess']) {
  test(`a real body ballot marks the public target only if legal for ${seatId}`, async (t) => {
    let selected;
    const { room, game, meter, calls, time } = await sponsoredRoom(t, {
      seatId,
      random: 0.99,
      wrap(native) {
        return {
          ...native,
          send(request) {
            if (request.op === 'external') {
              selected = request.choiceId;
              assert.equal('why' in request || request.choices.some((choice) => 'accused' in choice), false);
            }
            return native.send(request);
          },
        };
      },
    });
    time(CONFIG.introMs);
    assert.ok(game.move('moth', stations[0].x, stations[0].y));
    assert.ok(game.move('tess', 550, 390));
    time(CONFIG.introMs + CONFIG.killCooldown + 8000);
    assert.ok(game.act('tess', 'kill:pilot'));
    assert.ok(game.move('beacon', 575, 380));
    const reportAt = time(CONFIG.introMs + CONFIG.killCooldown + 16000);
    assert.ok(game.act('beacon', 'report:pilot'));
    assert.ok(game.act('beacon', 'chat:tess'));
    time(reportAt + CONFIG.talkMs);
    await room.tick();
    assert.equal(calls.length, 1);
    assert.equal(selected, seatId === 'beacon' ? 'vote:tess' : 'vote:skip');
    const mark = seatId === 'beacon' ? '[12]' : '-';
    assert.match(calls[0].body.messages[0].content, new RegExp(`^Body report\\. Vote 1,2;3=skip\\. Strike claim:${mark} \\(not proof\\)\\. One digit; skip if unsure\\.$`));
    assert.ok(game.view('pilot').roster.find(({ id }) => id === seatId).voted);
    assert.equal(meter.evidence().operator.actions.length, 1);
    assert.equal(meter.matchFinished(), false);
    await room.close();
    assert.equal(meter.matchFinished(), false, 'disconnect is not normal completion');
  });
}

for (const mode of ['wrong-choice', 'wrong-controller', 'stop-before-effect', 'stop-after-effect', 'lost-ack']) {
  test(`a native submission only counts after the authorized effect and ack: ${mode}`, async (t) => {
    const reached = Promise.withResolvers();
    const resume = Promise.withResolvers();
    let paidSubmission;
    let confirmed;
    const { room, game, meter, time } = await sponsoredRoom(t, {
      wrap(native) {
        return {
          ...native,
          async send(request) {
            if (request.op === 'external') {
              const answer = await native.send(request);
              paidSubmission = answer.submissionId;
              if (mode === 'wrong-choice') return { ...answer, choiceId: 'vote:pilot' };
              if (mode === 'wrong-controller') return { ...answer, controller: 'local' };
              if (mode === 'stop-before-effect') {
                reached.resolve();
                await resume.promise;
              }
              return answer;
            }
            if (request.op === 'ack' && request.submissionId === paidSubmission) {
              confirmed = request.confirmed;
              if (mode === 'stop-after-effect') {
                reached.resolve();
                await resume.promise;
              }
              const reply = await native.send(request);
              return mode === 'lost-ack' ? { ok: false } : reply;
            }
            return native.send(request);
          },
        };
      },
    });
    time(CONFIG.introMs);
    assert.ok(game.move('pilot', button.x, button.y));
    time(CONFIG.buttonDelay);
    assert.ok(game.act('pilot', 'button'));
    time(CONFIG.buttonDelay + CONFIG.talkMs);
    const ticking = room.tick();
    const counted = mode === 'stop-after-effect' || mode === 'lost-ack';
    const voted = () => game.view('pilot').roster.find(({ id }) => id === 'moth').voted;
    let closing;
    if (mode === 'stop-before-effect' || mode === 'stop-after-effect') {
      await Promise.race([reached.promise, ticking.then(() => assert.fail('did not reach the native boundary'))]);
      try {
        assert.equal(voted(), counted);
        assert.deepEqual(meter.evidence().operator.actions, []);
        assert.ok(await room.dispatch({ type: 'stop' }));
        if (mode === 'stop-after-effect') closing = room.close();
      } finally {
        resume.resolve();
      }
    }
    await ticking;
    await closing;
    assert.ok(paidSubmission);
    assert.equal(confirmed, counted);
    assert.equal(voted(), counted);
    assert.equal(meter.snapshot().authorizedStroops, '37');
    const { actions } = meter.evidence().operator;
    if (mode === 'stop-after-effect') assert.equal(actions[0].actionId, paidSubmission.replaceAll('-', ''));
    else assert.deepEqual(actions, []);
    if (mode !== 'lost-ack') assert.equal(room.view().sponsor.stopped, true);
  });
}

test('a dead designated seat never dispatches a hosted vote even when the others vote', async (t) => {
  const { room, game, meter, calls, effects, time } = await sponsoredRoom(t, { seatId: 'beacon', random: 0.99 });
  time(CONFIG.introMs);
  assert.ok(game.move('pilot', 620, 380));
  const meetingAt = time(CONFIG.introMs + CONFIG.killCooldown);
  assert.ok(game.act('tess', 'kill:beacon'));
  assert.ok(game.act('pilot', 'report:beacon'));
  time(meetingAt + CONFIG.talkMs);
  await room.tick();
  assert.equal(room.view().phase, 'vote');
  assert.deepEqual(effects.filter(({ kind }) => kind === 'vote').map(({ seatId }) => seatId).sort(), ['moth', 'tess']);
  assert.equal(meter.snapshot().authorizedStroops, '0');
  assert.equal(calls.length, 0);
  await room.close();
});

test('normal play records completion after Stop even if no hosted ballot was eligible', async (t) => {
  const { room, game, meter, calls, time } = await sponsoredRoom(t, { random: 0.99 });
  assert.ok(await room.dispatch({ type: 'stop' }));
  time(CONFIG.introMs);
  assert.ok(game.move('tess', 570, 400));
  const first = time(CONFIG.introMs + CONFIG.killCooldown);
  assert.ok(game.act('tess', 'kill:pilot'));
  assert.ok(game.move('tess', 570, 400));
  time(first + CONFIG.killCooldown);
  assert.ok(game.act('tess', 'kill:moth'));
  await room.tick();
  await room.tick();
  const ended = room.view();
  assert.deepEqual(ended.result, { winner: 'imp', reason: 'kills', impostors: ['tess'] });
  assert.equal(ended.sponsor.ballotStatus, 'unused');
  assert.equal(ended.sponsor.receiptRef, null);
  assert.equal(meter.matchFinished(), true);
  assert.equal(calls.length, 0);
});
