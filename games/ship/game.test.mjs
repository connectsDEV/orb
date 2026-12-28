import assert from 'node:assert/strict';
import test from 'node:test';
import { createGame } from './game.mjs';
import { CONFIG } from './upstream/rules.mjs';
import { button, stations } from './public/deck.mjs';

const roster = ['pilot', 'beacon', 'moth', 'tess'].map((id, i) => ({ id, name: id, color: '#000', ai: i > 0 }));

function match(random = 0.99) {
  let now = 100000;
  const game = createGame({ roster, random: () => random, clock: () => now });
  const advance = (ms) => {
    now += ms;
    game.tick();
  };
  const walk = (id, { x, y }) => {
    assert.equal(game.move(id, x, y), true);
    advance(8000);
    const view = game.view(id);
    assert.deepEqual([view.x, view.y], [x, y]);
  };
  return { ...game, advance, walk };
}

const ids = (state) => state.choices.map((c) => c.id);

function workAt(game, id, task) {
  assert.equal(game.act(id, `go:${task.id}`), true);
  game.advance(8000);
  const { x, y } = game.view(id);
  assert.deepEqual([x, y], [task.x, task.y]);
  assert.equal(game.act(id, `work:${task.id}`), true);
}

test('authorizes choices by the acting seat, role, phase and reach', () => {
  const game = match(0);
  assert.equal(game.view('pilot').role, 'imp');
  assert.equal(game.view('beacon').role, 'crew');
  assert.equal(game.view('unseated'), null);
  assert.equal(game.intent('pilot'), null);
  assert.equal(game.act('unseated', 'button'), false);
  assert.equal(game.move('pilot', button.x, button.y), false);
  assert.equal(game.say('pilot', 'Not during intro'), false);
  assert.equal(game.intent('beacon'), null);
  game.advance(CONFIG.introMs - 1);
  assert.equal(game.view('pilot').remainingMs, 1);
  game.advance(1);
  assert.equal(game.view('pilot').phase, 'play');
  assert.equal(game.view('pilot').cooldownMs, CONFIG.killCooldown);
  assert.equal(game.move('pilot', Infinity, 0), false);
  assert.equal(game.act('pilot', 'kill:moth'), false);
  assert.equal(game.act('pilot', 'vote:skip'), false);
  const task = game.view('beacon').tasks[0];
  assert.equal(game.act('beacon', `work:${task.id}`), false);
  const first = game.intent('beacon');
  assert.ok(first.ttlMs > 0 && Number.isInteger(first.ttlMs));
  assert.ok(ids(first).includes(`go:${task.id}`));
  assert.equal(game.act('beacon', `go:${task.id}`), true);
  assert.equal(game.intent('beacon'), null, 'the external runner does not receive new routes while walking');
  game.advance(250);
  const moved = game.view('beacon');
  assert.ok(Math.abs(Math.hypot(moved.x - 660, moved.y - 365) - CONFIG.speed / 4) < 1e-6);
  assert.ok(moved.visible.find((other) => other.id === 'beacon').moving);
  game.advance(8000);
  const next = game.intent('beacon');
  assert.ok(next.revision > first.revision);
  assert.ok(ids(next).includes(`work:${task.id}`));
  assert.equal(game.act('beacon', `work:${task.id}`), true);
  assert.equal(game.intent('beacon'), null);
});

test('constrains sight and navigation at walls, not just at the vision radius', () => {
  const game = match();
  game.advance(CONFIG.introMs);
  // A short diagonal between the north and west arms cuts through the sealed corner.
  game.walk('pilot', { x: 470, y: 250 });
  game.walk('beacon', { x: 350, y: 310 });
  const pilot = game.view('pilot');
  assert.ok(Math.hypot(pilot.x - 350, pilot.y - 310) < pilot.vision);
  assert.deepEqual(
    pilot.visible.map((other) => other.id),
    ['pilot'],
  );
  assert.ok(!ids(pilot).includes('follow:beacon'));
  assert.equal(game.move('pilot', 350, 310), true);
  game.advance(300);
  const step = game.view('pilot');
  assert.ok(step.y < 251 || step.x > 450, 'no corner cutting');
  game.advance(8000);
  assert.deepEqual([game.view('pilot').x, game.view('pilot').y], [350, 310]);
  assert.ok(game.view('pilot').visible.some((other) => other.id === 'beacon'));
  assert.equal(game.move('pilot', Number.MAX_VALUE, Number.MAX_VALUE), true);
  game.advance(8000);
  assert.equal(game.view('pilot').room, 'Reactor');
});

test('completes genuine four-task assignments and starts a fresh match without carryover', () => {
  const game = match();
  game.advance(CONFIG.introMs);
  const fake = game.view('tess').tasks[0];
  workAt(game, 'tess', fake);
  game.advance(CONFIG.taskMs);
  assert.equal(game.view('tess').tasks.find((t) => t.id === fake.id).done, true);
  assert.deepEqual(game.view('pilot').progress, { done: 0, total: 3 * CONFIG.tasksEach });

  const task = game.view('pilot').tasks[0];
  workAt(game, 'pilot', task);
  game.advance(CONFIG.taskMs / 2);
  assert.equal(game.view('pilot').hold, 0.5);
  assert.equal(game.move('pilot', task.x, task.y), true, 'a new aim interrupts holding');
  game.advance(CONFIG.taskMs);
  assert.equal(game.view('pilot').hold, 0);
  assert.equal(game.view('pilot').progress.done, 0);

  let done = 0;
  for (const id of ['pilot', 'beacon', 'moth']) {
    const assigned = game.view(id).tasks;
    assert.equal(new Set(assigned.map((t) => t.id)).size, CONFIG.tasksEach);
    for (const assignedTask of assigned) {
      workAt(game, id, assignedTask);
      game.advance(CONFIG.taskMs - 1);
      assert.equal(game.view(id).progress.done, done);
      game.advance(1);
      assert.equal(game.view(id).progress.done, ++done);
      assert.equal(game.act(id, `work:${assignedTask.id}`), false);
    }
  }
  assert.deepEqual(game.view('pilot').result, { winner: 'crew', reason: 'tasks', impostors: ['tess'] });
  assert.equal(game.move('pilot', button.x, button.y), false);
  assert.equal(game.intent('tess'), null);
  game.advance(CONFIG.overMs + 1);
  assert.equal(game.view('pilot').phase, 'over');

  const rematch = match(0);
  assert.equal(rematch.view('pilot').phase, 'intro');
  assert.equal(rematch.view('pilot').role, 'imp');
  assert.equal(rematch.view('pilot').round, 0);
  assert.equal(rematch.view('pilot').progress.done, 0);
  assert.equal(rematch.view('pilot').result, null);
});

test('filters hidden deaths, direct witnesses, ghost actions, and meeting intent', () => {
  const game = match();
  game.advance(CONFIG.introMs);
  game.walk('moth', stations[0]);
  game.walk('tess', { x: 550, y: 390 });
  assert.equal(game.act('beacon', 'kill:pilot'), false);
  assert.equal(game.act('tess', 'kill:moth'), false);
  game.advance(CONFIG.killCooldown);
  assert.equal(game.act('tess', 'kill:pilot'), true);
  const unseen = game.view('moth');
  assert.equal(unseen.roster.find((r) => r.id === 'pilot').dead, false);
  assert.deepEqual(unseen.bodies, []);
  assert.ok(!ids(unseen).some((c) => c.startsWith('kill:') || c === 'report:pilot' || c === 'follow:tess'));
  assert.ok(!game.intent('moth').facts.includes('witness:tess'));
  assert.ok(game.intent('beacon').facts.includes('witness:tess'));
  assert.equal(game.view('pilot').dead, true);
  assert.equal(game.view('pilot').visible.find((other) => other.id === 'pilot').dead, true);
  assert.ok(!game.view('tess').visible.some((other) => other.id === 'pilot'));
  assert.equal(game.act('pilot', 'report:pilot'), false);
  assert.equal(game.act('pilot', 'button'), false);
  assert.equal(game.say('pilot', 'Forbidden ghost chat'), false);

  workAt(game, 'pilot', game.view('pilot').tasks[0]);
  game.advance(CONFIG.taskMs);
  assert.equal(game.view('pilot').progress.done, 1);
  game.walk('beacon', { x: 575, y: 380 });
  assert.equal(game.move('beacon', button.x, button.y), true);
  assert.deepEqual(ids(game.intent('beacon')), ['report:pilot']);
  assert.equal(game.act('beacon', 'report:pilot'), true);
  assert.equal(game.view('moth').roster.find((r) => r.id === 'pilot').dead, true);
  assert.deepEqual(game.view('moth').meeting, { by: 'beacon', why: 'body', body: 'pilot' });
  assert.equal(game.move('pilot', button.x, button.y), false);
  assert.equal(game.say('pilot', 'Still forbidden'), false);
  assert.equal(game.act('pilot', 'chat:tess'), false);
  assert.equal(game.act('beacon', 'vote:tess'), false);

  assert.equal(game.intent('beacon').choices[0].id, 'chat:tess');
  assert.equal(game.intent('moth').choices[0].id, 'chat:skip');
  assert.equal(game.publicBallot(1), null, 'there is no ballot during discussion');
  assert.equal(game.act('beacon', 'chat:tess'), true);
  assert.equal(game.act('moth', 'chat:tess'), true);
  assert.equal(game.intent('moth'), null);
  assert.equal(game.act('beacon', 'chat:tess'), false);
  const [{ text: accusation }, { text: question }] = game.view('pilot').chat;
  assert.match(accusation, /saw tess strike/);
  assert.match(question, /tess, which rooms/);
  const discussion = game.intent('tess');
  assert.ok(discussion.chat.some((line) => line.includes(accusation)));
  assert.ok(discussion.facts.every((fact) => !fact.includes(accusation)));

  game.advance(CONFIG.talkMs);
  assert.equal(game.view('beacon').phase, 'vote');
  assert.deepEqual(game.publicBallot(1), { why: 'body', accusedId: 'tess' });
  assert.equal(game.publicBallot(0), null);
  assert.equal(game.publicBallot(2), null);
  assert.equal(game.intent('beacon').choices[0].id, 'vote:tess');
  assert.ok(!ids(game.intent('tess')).includes('vote:tess'), 'the accused cannot be its own ballot option');
  assert.equal(game.intent('pilot'), null);
  assert.equal(game.intent('moth').choices[0].id, 'vote:skip');
  assert.equal(game.act('pilot', 'vote:tess'), false);
  assert.equal(game.act('beacon', 'vote:tess'), true);
  assert.equal(game.view('tess').roster.find((r) => r.id === 'beacon').voted, true);
  assert.equal(game.act('beacon', 'vote:moth'), false);
  assert.equal(game.act('moth', 'vote:tess'), true);
  assert.equal(game.act('tess', 'vote:skip'), true);
  assert.deepEqual(game.view('pilot').ejection, { id: 'tess', impostor: true, tie: false });
  assert.equal(game.publicBallot(1), null);
  game.advance(CONFIG.ejectMs);
  assert.deepEqual(game.view('pilot').result, { winner: 'crew', reason: 'caught', impostors: ['tess'] });
});

test('expires voting, preserves tied rounds and enforces emergency and kill cooldowns', () => {
  const game = match();
  game.advance(CONFIG.introMs);
  assert.equal(game.move('pilot', button.x, button.y), true);
  game.advance(1000);
  assert.equal(game.act('pilot', 'button'), false);
  game.advance(CONFIG.buttonDelay - CONFIG.introMs - 1000);
  assert.equal(game.act('pilot', 'button'), true);
  assert.equal(game.view('pilot').round, 1);
  assert.equal(game.act('beacon', 'chat:skip'), true);
  const [report] = game.view('pilot').chat;
  assert.equal(report.id, 'beacon');
  assert.match(report.text, /Atrium/);
  assert.equal(game.act('beacon', 'chat:skip'), false);
  assert.equal(game.say('pilot', 'I saw tess strike a crewmate in Atrium.'), true);
  game.advance(CONFIG.talkMs);
  assert.deepEqual(game.publicBallot(1), { why: 'button', accusedId: null });
  assert.equal(game.act('pilot', 'vote:beacon'), true);
  assert.equal(game.act('tess', 'vote:beacon'), true);
  assert.equal(game.act('beacon', 'vote:pilot'), true);
  assert.equal(game.act('moth', 'vote:pilot'), true);
  assert.deepEqual(game.view('pilot').ejection, { id: '', impostor: false, tie: true });
  game.advance(CONFIG.ejectMs + CONFIG.introMs);
  assert.equal(game.view('tess').phase, 'play');
  assert.equal(game.view('tess').cooldownMs, CONFIG.killCooldown);
  game.walk('beacon', button);
  game.advance(CONFIG.buttonDelay);
  assert.equal(game.act('pilot', 'button'), false);
  assert.equal(game.act('beacon', 'button'), true);
  game.advance(CONFIG.talkMs + CONFIG.voteMs - 1);
  assert.equal(game.view('beacon').phase, 'vote');
  assert.equal(game.act('moth', 'vote:skip'), true);
  game.advance(1);
  assert.deepEqual(game.view('pilot').ejection, { id: '', impostor: false, tie: false });
  game.advance(CONFIG.ejectMs + CONFIG.introMs);
  assert.equal(game.view('pilot').phase, 'play');
  assert.equal(game.view('pilot').round, 2);
  assert.equal(game.view('pilot').result, null);
});

test('a silent witness and a question do not qualify for a public ballot', () => {
  const game = match();
  game.advance(CONFIG.introMs);
  game.walk('moth', stations[0]);
  game.walk('tess', { x: 550, y: 390 });
  game.advance(CONFIG.killCooldown);
  assert.equal(game.act('tess', 'kill:pilot'), true);
  game.walk('beacon', { x: 575, y: 380 });
  assert.equal(game.act('beacon', 'report:pilot'), true);
  assert.equal(game.intent('beacon').choices[0].id, 'chat:tess');
  assert.equal(game.act('moth', 'chat:tess'), true);
  game.advance(CONFIG.talkMs);
  assert.equal(game.act('beacon', 'chat:tess'), false, 'a rejected statement never contributes a claim');
  assert.deepEqual(game.publicBallot(1), { why: 'body', accusedId: null });
});

test('an accepted claim survives the chat display limit but not a tied meeting or rematch', () => {
  const game = match();
  game.advance(CONFIG.introMs);
  game.walk('moth', stations[0]);
  game.walk('tess', { x: 550, y: 390 });
  game.advance(CONFIG.killCooldown);
  assert.equal(game.act('tess', 'kill:pilot'), true);
  game.walk('beacon', { x: 575, y: 380 });
  assert.equal(game.act('beacon', 'report:pilot'), true);
  assert.equal(game.act('beacon', 'chat:tess'), true);
  for (let i = 0; i < CONFIG.chatLines; i++) assert.equal(game.say('moth', `Where were you? ${i}`), true);
  assert.ok(game.view('beacon').chat.every(({ text }) => !text.includes('strike')));
  game.advance(CONFIG.talkMs);
  assert.deepEqual(game.publicBallot(1), { why: 'body', accusedId: 'tess' });
  assert.equal(game.act('beacon', 'vote:tess'), true);
  assert.equal(game.act('moth', 'vote:beacon'), true);
  assert.equal(game.act('tess', 'vote:skip'), true);
  assert.equal(game.view('beacon').ejection.tie, true);
  game.advance(CONFIG.ejectMs + CONFIG.introMs);
  game.walk('beacon', button);
  game.advance(CONFIG.buttonDelay);
  assert.equal(game.act('beacon', 'button'), true);
  game.advance(CONFIG.talkMs);
  assert.equal(game.publicBallot(1), null);
  assert.deepEqual(game.publicBallot(2), { why: 'button', accusedId: null });
  const rematch = match();
  rematch.advance(CONFIG.introMs);
  rematch.walk('pilot', button);
  rematch.advance(CONFIG.buttonDelay);
  assert.equal(rematch.act('pilot', 'button'), true);
  rematch.advance(CONFIG.talkMs);
  assert.deepEqual(rematch.publicBallot(1), { why: 'button', accusedId: null });
});

test('interrupts an en-route impostor with legal strikes and ends at native parity', () => {
  const game = match();
  game.advance(CONFIG.introMs);
  game.walk('tess', { x: 570, y: 400 });
  game.advance(CONFIG.killCooldown - 8000);
  assert.equal(game.act('tess', `go:${game.view('tess').tasks[0].id}`), true);
  const busy = game.intent('tess');
  assert.ok(ids(busy).includes('kill:pilot'));
  assert.ok(ids(busy).every((id) => id.startsWith('kill:') || id.startsWith('report:')));
  assert.equal(game.act('tess', 'kill:pilot'), true);
  assert.equal(game.act('tess', 'kill:moth'), false);
  game.walk('tess', { x: 570, y: 400 });
  game.advance(CONFIG.killCooldown - 8000 - 1);
  assert.equal(game.act('tess', 'kill:moth'), false);
  game.advance(1);
  assert.equal(game.act('tess', 'kill:moth'), true);
  assert.deepEqual(game.view('beacon').result, { winner: 'imp', reason: 'kills', impostors: ['tess'] });
});
