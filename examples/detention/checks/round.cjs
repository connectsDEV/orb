const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const game = vm.createContext({});
for (const file of ['plan.js', 'walk.js', 'chores.js', 'workshop.js',
  'art.js', 'lab.js', 'greenhouse.js', 'library.js', 'music.js', 'bell.js']) {
  const filename = path.resolve(__dirname, '../school', file);
  vm.runInContext(fs.readFileSync(filename, 'utf8'), game, { filename });
}
const { Bell, Campus, Walk, Workshop } = game;
const step = 0.025;
const still = { x: 0, y: 0 };
const open = (seed = 11, side = 'class', seconds = 0) => Bell.open({ seed, side, seconds });
const pupil = (view, id = Campus.you) => view.actors.find((actor) => actor.id === id);
const project = (view, id) => view.stations.find((station) => station.id === id);
const action = (view, type, station) => view.actions.find((entry) =>
  entry.type === type && (station === undefined || entry.station === station),
);

function act(round, typeOrAction, fields) {
  let input = typeOrAction;
  if (typeof typeOrAction === 'string') {
    input = { type: typeOrAction };
    if (['speak', 'point', 'continue'].includes(typeOrAction)) {
      const view = round.view();
      input.hearing = view.meeting?.id;
      if (typeOrAction === 'continue') input.phase = view.phase;
    }
    Object.assign(input, fields);
  }
  assert.ok(input, 'missing public action');
  assert.equal(round.act(input), '', `could not ${input.type}`);
  return round.view();
}

function take(round, type, station) {
  const offered = action(round.view(), type, station);
  assert.ok(offered, `${type} not offered${station ? ` at ${station}` : ''}`);
  return act(round, offered);
}

function advance(round, reached, seconds = 12) {
  let view = round.view();
  for (let frame = 0; frame < Math.ceil(seconds / step) && !reached(view); frame++) {
    assert.ok(view.phase === 'roam' || view.phase === 'job', `active play interrupted by ${view.phase}`);
    round.tick(step, still);
    view = round.view();
  }
  assert.ok(reached(view), `condition not reached after ${view.elapsed.toFixed(3)}s of active play (${view.phase})`);
  return view;
}

function waitUntil(round, time) {
  return advance(round, ({ elapsed }) => elapsed >= time, time - round.view().elapsed + step);
}

function walkTo(round, x, y) {
  act(round, 'go', { x, y });
  const view = advance(round, ({ route }) => !route.length);
  const player = pupil(view);
  assert.ok(Math.hypot(player.x - x, player.y - y) < 0.001, `did not reach (${x}, ${y})`);
  return view;
}

function nextControl(board) {
  if (board.finishing) {
    assert.ok(board.controls.includes(board.target), 'finishing control must be visible');
    return board.target;
  }
  let control;
  switch (board.kind) {
    case 'paint': {
      const extra = board.selected.find((pigment) => !board.recipe.includes(pigment));
      const missing = board.recipe.find((pigment) => !board.selected.includes(pigment));
      control = extra || missing ? `pigment-${extra || missing}` : 'mix';
      break;
    }
    case 'science':
      control = `flask-${board.levels.findIndex((level, i) => level !== board.targets[i]) + 1}`;
      break;
    case 'plants':
      control = `pot-${board.pots.indexOf('dry') + 1}`;
      break;
    case 'books': {
      const wrong = board.order.findIndex((book, i) => book !== i + 1);
      const other = board.order.indexOf(wrong + 1);
      const chosen = board.selected;
      control = `book-${(chosen === wrong ? other : wrong) + 1}`;
      break;
    }
    case 'music':
      control = `chime-${board.pattern[board.step]}`;
      break;
    default:
      assert.fail(`unrecognized public puzzle: ${board.kind}`);
  }
  assert.ok(board.controls.includes(control), `${control} not offered by ${board.kind}`);
  return control;
}

function solve(job, input) {
  let current = job;
  for (let presses = 0; current?.stage === 'prepare'; presses++) {
    assert.ok(presses < 24, `too many puzzle inputs at ${job.station}`);
    current = input({ type: 'press', job: current.id, control: nextControl(current.board) });
  }
  return current;
}

function startWork(round, station) {
  const view = take(round, 'work', station);
  assert.equal(view.phase, 'job');
  assert.equal(view.job.station, station);
  return view;
}

function prepare(round, station) {
  const job = round.view().job ?? startWork(round, station).job;
  solve(job, (input) => act(round, input).job);
  return advance(round, ({ job }) => job?.stage === 'choose');
}

function choose(round, choice) {
  const { job } = round.view();
  const offered = job?.choices?.find((entry) => entry.choice === choice);
  assert.ok(offered, `${choice} not offered at ${job?.station}`);
  const view = act(round, offered);
  assert.equal(view.job?.stage, 'handling');
  return view;
}

function waitForJob(round) {
  const id = round.view().job?.id;
  assert.notEqual(id, undefined, 'no job to wait for');
  return advance(round, ({ job }) => job?.id !== id);
}

function completeWork(round, station) {
  prepare(round, station);
  choose(round, 'help');
  return waitForJob(round);
}

module.exports = {
  Bell, Campus, Walk, Workshop, open, pupil, project, action, act, take, advance,
  waitUntil, walkTo, nextControl, solve, startWork, prepare, choose, waitForJob,
  completeWork, step, still,
};
